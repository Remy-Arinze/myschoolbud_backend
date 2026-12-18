import { isPaidSchool } from './bursary-access.service';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { FinanceAuditService } from './finance-audit.service';
import { BursaryNotifierService, DEFAULT_REMINDER_RULES } from './bursary-notifier.service';
import { PreviewReminderDto, UpsertFeeReminderDto } from './dto/bursary.dto';

/** The school's reminder schedule: when reminders go out, for which fees, in whose words. */
@Injectable()
export class FeeRemindersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: FinanceAuditService,
    private readonly notifier: BursaryNotifierService,
  ) {}

  async list(schoolId: string) {
    await this.ensureSeeded(schoolId);
    const [saved, policy, school, paid] = await Promise.all([
      this.prisma.feeReminder.findMany({
        where: { schoolId },
        orderBy: [{ offsetDays: 'asc' }, { createdAt: 'asc' }],
        include: { pocket: { select: { id: true, name: true } } },
      }),
      this.prisma.financePolicy.upsert({ where: { schoolId }, create: { schoolId }, update: {} }),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
      isPaidSchool(this.prisma, schoolId),
    ]);
    // Free schools get the standard reminders (custom rules are a paid extra): show what really goes out.
    const rules = paid
      ? saved
      : DEFAULT_REMINDER_RULES.map((r) => ({ ...r, pocket: null, isActive: true }));
    return {
      /** false on Free: these are the standard reminders and can't be changed */
      editable: paid,
      enabled: policy.remindersEnabled,
      emailFeeNotices: policy.emailFeeNotices,
      emailGuardians: policy.emailGuardians,
      feeVisibleToStudents: policy.feeVisibleToStudents,
      rules: rules.map((r) => ({
        id: r.id,
        pocket: r.pocket,
        offsetDays: r.offsetDays,
        repeatEveryDays: r.repeatEveryDays,
        repeatUntilDays: r.repeatUntilDays,
        message: r.message,
        isActive: r.isActive,
        preview: this.notifier.previewText(school?.name ?? 'Your school', r),
      })),
    };
  }

  async create(schoolId: string, userId: string, dto: UpsertFeeReminderDto) {
    await this.ensureSeeded(schoolId);
    const data = await this.clean(schoolId, dto);
    const r = await this.prisma.feeReminder.create({ data: { ...data, schoolId, createdById: userId } as any });
    await this.audit.log({ schoolId, actorUserId: userId, action: 'REMINDER_CREATED', entityType: 'FeeReminder', entityId: r.id, after: r });
    return this.list(schoolId);
  }

  async update(schoolId: string, userId: string, id: string, dto: Partial<UpsertFeeReminderDto>) {
    const before = await this.prisma.feeReminder.findFirst({ where: { id, schoolId } });
    if (!before) throw new NotFoundException('Reminder not found');
    const data = await this.clean(schoolId, { ...before, ...dto } as UpsertFeeReminderDto);
    const after = await this.prisma.feeReminder.update({ where: { id }, data: data as any });
    await this.audit.log({ schoolId, actorUserId: userId, action: 'REMINDER_UPDATED', entityType: 'FeeReminder', entityId: id, before, after });
    return this.list(schoolId);
  }

  async remove(schoolId: string, userId: string, id: string) {
    const before = await this.prisma.feeReminder.findFirst({ where: { id, schoolId } });
    if (!before) throw new NotFoundException('Reminder not found');
    await this.prisma.feeReminder.delete({ where: { id } });
    await this.audit.log({ schoolId, actorUserId: userId, action: 'REMINDER_DELETED', entityType: 'FeeReminder', entityId: id, before });
    return this.list(schoolId);
  }

  preview(schoolId: string, userId: string, dto: PreviewReminderDto) {
    return this.notifier.previewReminder(schoolId, userId, { offsetDays: dto.offsetDays, message: dto.message?.trim() || null });
  }

  /** Turn the built-in defaults into real rows the first time a school opens its reminders. */
  private async ensureSeeded(schoolId: string) {
    const any = await this.prisma.feeReminder.count({ where: { schoolId } });
    if (any) return;
    await this.prisma.feeReminder.createMany({
      data: DEFAULT_REMINDER_RULES.map((r) => ({
        schoolId,
        offsetDays: r.offsetDays,
        repeatEveryDays: r.repeatEveryDays,
        repeatUntilDays: r.repeatUntilDays,
      })),
    });
  }

  private async clean(schoolId: string, dto: UpsertFeeReminderDto) {
    const pocketId = dto.pocketId || null;
    if (pocketId) {
      const ok = await this.prisma.feePocket.count({ where: { id: pocketId, schoolId } });
      if (!ok) throw new BadRequestException('That fee plan was not found.');
    }
    const repeats = !!dto.repeatEveryDays && dto.offsetDays > 0;
    if (dto.repeatEveryDays && dto.offsetDays <= 0) throw new BadRequestException('Only reminders after the due date can repeat.');
    if (repeats && (dto.repeatUntilDays ?? 0) <= dto.offsetDays) {
      throw new BadRequestException('Stop repeating after the first reminder, not before it.');
    }
    return {
      pocketId,
      offsetDays: dto.offsetDays,
      repeatEveryDays: repeats ? dto.repeatEveryDays : null,
      repeatUntilDays: repeats ? dto.repeatUntilDays : null,
      message: dto.message?.trim() || null,
      ...(dto.isActive === undefined ? {} : { isActive: dto.isActive }),
    };
  }
}
