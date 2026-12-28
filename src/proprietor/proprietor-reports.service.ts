import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { NotificationInboxService } from '../notification/notification-inbox.service';
import { EmailService } from '../email/email.service';
import { FinanceInsightsService } from '../bursary/finance-insights.service';
import { hasPrincipalAccess } from '../schools/dto/permission.dto';
import { ProprietorService } from './proprietor.service';

const DAY = 86_400_000;
const MAX_FILE_MB = 5;
const MAX_FILES = 5;
const FILE_MIMES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

/** Reports the school writes, and what each short form asks */
export const WRITTEN = {
  PRINCIPAL_TERM: ['highlights', 'problems', 'staff', 'plans'],
  INCIDENT: ['what', 'done'],
  REQUESTED: ['answer'],
} as const;
type WrittenKind = keyof typeof WRITTEN;

export const KIND_LABEL: Record<string, string> = {
  WEEKLY: 'Weekly summary',
  FEES: 'Fee collection',
  RESULTS: 'Results summary',
  TERM_NUMBERS: 'Term in numbers',
  PRINCIPAL_TERM: 'Principal’s term report',
  INCIDENT: 'Incident',
  REQUESTED: 'Report you asked for',
};

type Upload = Express.Multer.File;
const naira = (n: number) => `₦${Math.round(n).toLocaleString('en-NG')}`;
const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * The Reports inbox and spend requests (design step 6). Schoolbud writes most reports from data the
 * school already keeps; the principal writes three short forms; spends wait for the proprietor unless
 * they switched approval off. All of it needs Pro or higher, like the rest of the proprietor view.
 */
@Injectable()
export class ProprietorReportsService {
  private readonly logger = new Logger(ProprietorReportsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly view: ProprietorService,
    private readonly insights: FinanceInsightsService,
    private readonly notices: NotificationInboxService,
    private readonly email: EmailService,
  ) {}

  // ================================================================== who

  /** The school's confirmed proprietor, their choices, and whether the plan includes reports */
  private async ownerOf(schoolId: string) {
    const [own, school] = await Promise.all([
      this.prisma.schoolOwnership.findFirst({
        where: { schoolId, status: 'ACTIVE' },
        select: { userId: true, spendApproval: true, termReportOn: true, termReportDueDays: true, firstName: true, user: { select: { email: true, accountStatus: true } } },
      }),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { id: true, name: true, subscription: { select: { tier: true, billingPhase: true } } } }),
    ]);
    if (!school) throw new NotFoundException('School not found');
    const tier = school.subscription?.tier ?? 'FREE';
    const open = ['PRO', 'PRO_PLUS', 'CUSTOM'].includes(tier) && school.subscription?.billingPhase !== 'ADMIN_ACTION_REQUIRED';
    return { own: own?.userId ? own : null, school, open };
  }

  /** A proprietor looking at one of their schools: confirmed, and the plan includes the view */
  private async proprietorOf(schoolId: string, userId: string) {
    const o = await this.ownerOf(schoolId);
    if (!o.own || o.own.userId !== userId) throw new ForbiddenException('Only the school’s confirmed proprietor can see this.');
    if (!o.open) throw new ForbiddenException('Reports and spend approvals come with Pro.');
    return o;
  }

  /** Someone at the school: principal-level writes reports; principal or bursary writers ask to spend */
  private async seat(schoolId: string, userId: string) {
    const admin = await this.prisma.schoolAdmin.findFirst({
      where: { schoolId, userId },
      select: { id: true, accessTier: true, firstName: true, lastName: true },
    });
    if (!admin) throw new ForbiddenException('Only the school’s staff can see this.');
    const principal = hasPrincipalAccess(admin as never);
    const bursar =
      principal ||
      (await this.prisma.staffPermission.count({ where: { adminId: admin.id, permission: { resource: 'BURSARY', type: { in: ['WRITE', 'ADMIN'] } } } })) > 0;
    return { ...admin, principal, bursar, name: `${admin.firstName} ${admin.lastName}`.trim() };
  }

  private async leaders(schoolId: string) {
    const admins = await this.prisma.schoolAdmin.findMany({ where: { schoolId, accessTier: 'PRINCIPAL' }, select: { userId: true } });
    return [...new Set(admins.map((a) => a.userId).filter(Boolean))] as string[];
  }

  // ================================================================== proprietor side

  /** Every report and request across the proprietor's Pro schools, newest first */
  async inbox(userId: string, schoolId?: string) {
    const schools = (await this.view.schools(userId)).filter((s) => s.viewOpen && (!schoolId || s.id === schoolId));
    const ids = schools.map((s) => s.id);
    const name = new Map(schools.map((s) => [s.id, s.name]));
    if (!ids.length) return { schools, reports: [], spends: [], due: [] };
    const [reports, spends, due] = await Promise.all([
      this.prisma.proprietorReport.findMany({
        where: { schoolId: { in: ids }, status: 'SENT' },
        orderBy: { sentAt: 'desc' },
        take: 200,
        select: { id: true, schoolId: true, kind: true, title: true, termLabel: true, sentAt: true, readAt: true, _count: { select: { files: true } } },
      }),
      this.prisma.spendRequest.findMany({
        where: { schoolId: { in: ids }, status: { not: 'WITHDRAWN' } },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { id: true, schoolId: true, title: true, amount: true, status: true, createdAt: true, decidedAt: true, readAt: true },
      }),
      this.prisma.proprietorReport.findMany({
        where: { schoolId: { in: ids }, status: 'DUE' },
        orderBy: { dueOn: 'asc' },
        select: { id: true, schoolId: true, kind: true, title: true, termLabel: true, dueOn: true, createdAt: true },
      }),
    ]);
    const now = Date.now();
    return {
      schools,
      reports: reports.map(({ _count, ...r }) => ({ ...r, school: name.get(r.schoolId)!, label: KIND_LABEL[r.kind] ?? r.kind, files: _count.files })),
      spends: spends.map((s) => ({ ...s, amount: Number(s.amount), school: name.get(s.schoolId)! })),
      due: due.map((d) => ({ ...d, school: name.get(d.schoolId)!, label: KIND_LABEL[d.kind] ?? d.kind, overdue: !!d.dueOn && d.dueOn.getTime() < now })),
    };
  }

  /** One report; opening it marks it read, which the school sees */
  async report(userId: string, id: string) {
    const r = await this.prisma.proprietorReport.findUnique({
      where: { id },
      include: { files: { select: { id: true, fileName: true, mimeType: true, size: true } }, school: { select: { name: true } } },
    });
    if (!r) throw new NotFoundException('Report not found');
    await this.proprietorOf(r.schoolId, userId);
    if (r.status === 'SENT' && !r.readAt) await this.prisma.proprietorReport.update({ where: { id }, data: { readAt: new Date() } });
    const writer = r.writtenById ? await this.prisma.user.findUnique({ where: { id: r.writtenById }, select: { firstName: true, lastName: true } }) : null;
    return { ...r, label: KIND_LABEL[r.kind] ?? r.kind, writtenBy: writer ? `${writer.firstName} ${writer.lastName}`.trim() : null, readAt: r.readAt ?? new Date() };
  }

  async spend(userId: string, id: string) {
    const s = await this.prisma.spendRequest.findUnique({
      where: { id },
      include: { files: { select: { id: true, fileName: true, mimeType: true, size: true } }, school: { select: { name: true } } },
    });
    if (!s) throw new NotFoundException('Request not found');
    await this.proprietorOf(s.schoolId, userId);
    if (!s.readAt) await this.prisma.spendRequest.update({ where: { id }, data: { readAt: new Date() } });
    const by = await this.prisma.user.findUnique({ where: { id: s.requestedById }, select: { firstName: true, lastName: true } });
    return { ...s, amount: Number(s.amount), requestedBy: by ? `${by.firstName} ${by.lastName}`.trim() : null, readAt: s.readAt ?? new Date() };
  }

  async decide(userId: string, id: string, approve: boolean, note?: string) {
    const s = await this.prisma.spendRequest.findUnique({ where: { id }, include: { school: { select: { name: true } } } });
    if (!s) throw new NotFoundException('Request not found');
    await this.proprietorOf(s.schoolId, userId);
    if (s.status !== 'PENDING') throw new BadRequestException('This request was answered already.');
    const text = clean(note, 1000);
    if (!approve && !text) throw new BadRequestException('Say why, so the school knows what to do next.');
    await this.prisma.spendRequest.update({
      where: { id },
      data: { status: approve ? 'APPROVED' : 'DECLINED', decidedById: userId, decidedAt: new Date(), note: text || null, readAt: s.readAt ?? new Date() },
    });
    const to = [...new Set([s.requestedById, ...(await this.leaders(s.schoolId))])];
    await this.notices
      .createAndFanOut(
        to.map((u) => ({
          userId: u,
          schoolId: s.schoolId,
          type: 'PROPRIETOR',
          title: approve ? 'Spend approved' : 'Spend declined',
          subtitle: s.title,
          body: `The proprietor ${approve ? 'approved' : 'declined'} ${s.title} (${naira(Number(s.amount))})${text ? `: “${text}”` : '.'}`,
          link: '/dashboard/school/proprietor',
        })),
      )
      .catch((e) => this.logger.warn(`Spend decision notice failed: ${e}`));
    return this.spend(userId, id);
  }

  /** Ask the school for a report that is missing: it shows as a task for the principal */
  async ask(userId: string, schoolId: string, dto: { title?: string; note?: string; dueOn?: string }) {
    const o = await this.proprietorOf(schoolId, userId);
    const title = clean(dto.title, 140);
    if (title.length < 3) throw new BadRequestException('Say what report you need.');
    const dueOn = dto.dueOn ? new Date(dto.dueOn) : new Date(Date.now() + 7 * DAY);
    if (Number.isNaN(dueOn.getTime()) || dueOn.getTime() < Date.now() - DAY) throw new BadRequestException('Choose a date from today on.');
    const r = await this.prisma.proprietorReport.create({
      data: { schoolId, kind: 'REQUESTED', title, status: 'DUE', dueOn, askNote: clean(dto.note, 1000) || null, requestedById: userId },
    });
    await this.tellSchool(schoolId, 'The proprietor asked for a report', `${title}, by ${dueOn.toDateString().slice(4)}.${r.askNote ? ` “${r.askNote}”` : ''}`);
    return { id: r.id, school: o.school.name };
  }

  async settings(userId: string, schoolId: string) {
    const o = await this.proprietorOf(schoolId, userId);
    return { school: o.school.name, spendApproval: o.own!.spendApproval, termReportOn: o.own!.termReportOn, termReportDueDays: o.own!.termReportDueDays };
  }

  async saveSettings(userId: string, schoolId: string, dto: { spendApproval?: boolean; termReportOn?: boolean; termReportDueDays?: number }) {
    await this.proprietorOf(schoolId, userId);
    const days = dto.termReportDueDays === undefined ? undefined : Math.round(dto.termReportDueDays);
    if (days !== undefined && (days < 3 || days > 60)) throw new BadRequestException('Choose between 3 and 60 days after the term ends.');
    await this.prisma.schoolOwnership.updateMany({
      where: { schoolId, userId, status: 'ACTIVE' },
      data: { spendApproval: dto.spendApproval, termReportOn: dto.termReportOn, termReportDueDays: days },
    });
    return this.settings(userId, schoolId);
  }

  async file(userId: string, fileId: string) {
    const f = await this.prisma.proprietorFile.findUnique({
      where: { id: fileId },
      include: { report: { select: { schoolId: true } }, spend: { select: { schoolId: true } } },
    });
    const schoolId = f?.report?.schoolId ?? f?.spend?.schoolId;
    if (!f || !schoolId) throw new NotFoundException('File not found');
    const owner = await this.prisma.schoolOwnership.findFirst({ where: { schoolId, userId, status: 'ACTIVE' }, select: { id: true } });
    if (!owner) await this.seat(schoolId, userId).then((s) => {
      if (!s.principal && !(f.spend && s.bursar)) throw new ForbiddenException();
    });
    return f;
  }

  // ================================================================== school side

  /** The school's page: what the proprietor asked for, what went to them and whether they read it */
  async forSchool(schoolId: string, userId: string) {
    const [me, o] = await Promise.all([this.seat(schoolId, userId), this.ownerOf(schoolId)]);
    if (!o.own) return { proprietor: null, open: o.open, canWrite: me.principal, canSpend: me.bursar, due: [], sent: [], spends: [], spendApproval: true };
    const owner = await this.prisma.user.findUnique({ where: { id: o.own.userId! }, select: { firstName: true, lastName: true } });
    const [due, sent, spends] = await Promise.all([
      this.prisma.proprietorReport.findMany({ where: { schoolId, status: 'DUE' }, orderBy: { dueOn: 'asc' } }),
      this.prisma.proprietorReport.findMany({
        where: { schoolId, status: 'SENT', kind: { in: Object.keys(WRITTEN) } },
        orderBy: { sentAt: 'desc' },
        take: 30,
        select: { id: true, kind: true, title: true, termLabel: true, sentAt: true, readAt: true },
      }),
      this.prisma.spendRequest.findMany({ where: { schoolId }, orderBy: { createdAt: 'desc' }, take: 50, include: { files: { select: { id: true, fileName: true } } } }),
    ]);
    const now = Date.now();
    return {
      proprietor: owner ? `${owner.firstName} ${owner.lastName}`.trim() : 'Your proprietor',
      open: o.open,
      canWrite: me.principal,
      canSpend: me.bursar,
      spendApproval: o.own.spendApproval,
      due: due.map((d) => ({ id: d.id, kind: d.kind, label: KIND_LABEL[d.kind], title: d.title, termLabel: d.termLabel, dueOn: d.dueOn, askNote: d.askNote, overdue: !!d.dueOn && d.dueOn.getTime() < now, fields: WRITTEN[d.kind as WrittenKind] ?? [] })),
      sent: sent.map((s) => ({ ...s, label: KIND_LABEL[s.kind] })),
      spends: spends.map((s) => ({ id: s.id, title: s.title, amount: Number(s.amount), reason: s.reason, status: s.status, note: s.note, createdAt: s.createdAt, decidedAt: s.decidedAt, readAt: s.readAt, mine: s.requestedById === userId, files: s.files })),
    };
  }

  /** The principal sends a written report: a due one (term report, one the proprietor asked for) or an incident */
  async write(schoolId: string, userId: string, dto: { reportId?: string; kind?: string; title?: string; answers?: Record<string, unknown> }, files: Upload[] = []) {
    const me = await this.seat(schoolId, userId);
    if (!me.principal) throw new ForbiddenException('Only the principal sends reports to the proprietor.');
    const o = await this.ownerOf(schoolId);
    if (!o.own) throw new BadRequestException('This school has no confirmed proprietor yet.');
    if (!o.open) throw new ForbiddenException('Reports to the proprietor come with Pro.');
    const due = dto.reportId ? await this.prisma.proprietorReport.findFirst({ where: { id: dto.reportId, schoolId, status: 'DUE' } }) : null;
    if (dto.reportId && !due) throw new NotFoundException('That report was sent already.');
    const kind = (due?.kind ?? dto.kind) as WrittenKind;
    if (!WRITTEN[kind]) throw new BadRequestException('Unknown report.');
    if (!due && kind !== 'INCIDENT') throw new BadRequestException('Only incidents can be sent without being asked for.');
    const answers: Record<string, string> = {};
    for (const k of WRITTEN[kind]) answers[k] = clean(dto.answers?.[k], 4000);
    if (!Object.values(answers).some((v) => v.length >= 3)) throw new BadRequestException('Write something before sending.');
    const title = due?.title ?? (clean(dto.title, 140) || 'Incident');
    const checked = await this.checkFiles(files);

    const report = await this.prisma.$transaction(async (tx) => {
      const r = due
        ? await tx.proprietorReport.update({ where: { id: due.id }, data: { body: answers, status: 'SENT', sentAt: new Date(), writtenById: userId } })
        : await tx.proprietorReport.create({ data: { schoolId, kind, title, body: answers, status: 'SENT', sentAt: new Date(), writtenById: userId } });
      for (const f of checked) await tx.proprietorFile.create({ data: { ...f, reportId: r.id, uploadedById: userId } });
      return r;
    });
    await this.tellOwner(o, report.id, kind === 'INCIDENT' ? `Incident: ${title}` : `${KIND_LABEL[kind]} from ${o.school.name}`, kind === 'INCIDENT' ? answers.what : `${me.name} sent ${title}.`, kind === 'INCIDENT');
    return { id: report.id };
  }

  async askToSpend(schoolId: string, userId: string, dto: { title?: string; amount?: number | string; reason?: string }, files: Upload[] = []) {
    const me = await this.seat(schoolId, userId);
    if (!me.bursar) throw new ForbiddenException('Only the principal or someone who runs the bursary can ask to spend.');
    const o = await this.ownerOf(schoolId);
    if (!o.own) throw new BadRequestException('This school has no confirmed proprietor yet.');
    if (!o.open) throw new ForbiddenException('Spend approvals come with Pro.');
    const title = clean(dto.title, 140);
    const reason = clean(dto.reason, 2000);
    const amount = Number(dto.amount);
    if (title.length < 3) throw new BadRequestException('Say what the money is for.');
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e11) throw new BadRequestException('Enter the amount in naira.');
    if (reason.length < 3) throw new BadRequestException('Give the reason.');
    const checked = await this.checkFiles(files);
    const status = o.own.spendApproval ? 'PENDING' : 'NOTED';
    const s = await this.prisma.$transaction(async (tx) => {
      const r = await tx.spendRequest.create({ data: { schoolId, title, amount: new Prisma.Decimal(amount.toFixed(2)), reason, status, requestedById: userId } });
      for (const f of checked) await tx.proprietorFile.create({ data: { ...f, spendId: r.id, uploadedById: userId } });
      return r;
    });
    await this.tellOwner(
      o,
      null,
      status === 'PENDING' ? `${o.school.name} asks to spend ${naira(amount)}` : `${o.school.name} is spending ${naira(amount)}`,
      `${title}: ${reason.slice(0, 200)}`,
      status === 'PENDING',
      `/dashboard/proprietor/reports?spend=${s.id}`,
    );
    return { id: s.id, status };
  }

  async withdraw(schoolId: string, userId: string, id: string) {
    const me = await this.seat(schoolId, userId);
    const s = await this.prisma.spendRequest.findFirst({ where: { id, schoolId } });
    if (!s) throw new NotFoundException('Request not found');
    if (s.requestedById !== userId && !me.principal) throw new ForbiddenException('Only whoever asked, or the principal, can withdraw it.');
    if (s.status !== 'PENDING') throw new BadRequestException('Only a request still waiting can be withdrawn.');
    await this.prisma.spendRequest.update({ where: { id }, data: { status: 'WITHDRAWN' } });
    return { id, status: 'WITHDRAWN' };
  }

  private async checkFiles(files: Upload[]) {
    if (files.length > MAX_FILES) throw new BadRequestException(`Attach up to ${MAX_FILES} files.`);
    const { fileTypeFromBuffer } = await (eval('import("file-type")') as Promise<any>);
    const out: Array<{ fileName: string; mimeType: string; size: number; data: Buffer }> = [];
    for (const f of files) {
      if (f.size > MAX_FILE_MB * 1024 * 1024) throw new BadRequestException(`Files can be up to ${MAX_FILE_MB} MB.`);
      const detected = await fileTypeFromBuffer(f.buffer);
      if (!detected || !FILE_MIMES.includes(detected.mime)) throw new BadRequestException('Attach PDFs or photos (JPG, PNG or WebP).');
      out.push({ fileName: (f.originalname || 'file').replace(/[^\w.\- ()]/g, '_').slice(0, 120), mimeType: detected.mime, size: f.size, data: f.buffer });
    }
    return out;
  }

  // ================================================================== telling people

  private async tellOwner(
    o: Awaited<ReturnType<ProprietorReportsService['ownerOf']>>,
    reportId: string | null,
    title: string,
    body: string,
    urgent: boolean,
    link = `/dashboard/proprietor/reports/${reportId}`,
  ) {
    if (!o.own?.userId) return;
    try {
      await this.notices.createAndFanOut({ userId: o.own.userId, schoolId: null, type: 'PROPRIETOR_REPORT', title, subtitle: o.school.name, body: body.slice(0, 300), link });
      if (urgent && o.own.user?.email && o.own.user.accountStatus === 'ACTIVE') {
        await this.email.sendFeeNoticeEmail({
          schoolId: o.school.id,
          schoolName: o.school.name,
          to: o.own.user.email,
          subject: title,
          heading: title,
          greeting: `Hello ${o.own.firstName},`,
          message: body.slice(0, 1000),
          cta: { label: 'Open it', path: link },
          tone: 'info',
          label: `${o.school.name} · Proprietor`,
          fromPlatform: true,
        } as never);
      }
    } catch (e) {
      this.logger.warn(`Proprietor notice failed: ${(e as Error).message}`);
    }
  }

  private async tellSchool(schoolId: string, title: string, body: string) {
    const to = await this.leaders(schoolId);
    if (!to.length) return;
    await this.notices
      .createAndFanOut(to.map((u) => ({ userId: u, schoolId, type: 'PROPRIETOR', title, subtitle: 'From your proprietor', body, link: '/dashboard/school/proprietor' })))
      .catch((e) => this.logger.warn(`School notice failed: ${e}`));
  }

  // ================================================================== automatic reports

  /** Files a Schoolbud report once per school and period; later runs refresh the figures */
  private async file_(schoolId: string, kind: string, periodKey: string, title: string, termLabel: string | null, body: unknown) {
    const existing = await this.prisma.proprietorReport.findUnique({ where: { schoolId_kind_periodKey: { schoolId, kind, periodKey } }, select: { id: true } });
    const data = { title, termLabel, body: body as Prisma.InputJsonValue };
    if (existing) {
      await this.prisma.proprietorReport.update({ where: { id: existing.id }, data });
      return { id: existing.id, created: false };
    }
    const r = await this.prisma.proprietorReport.create({ data: { schoolId, kind, periodKey, status: 'SENT', sentAt: new Date(), ...data } });
    return { id: r.id, created: true };
  }

  /** Monday: the weekly summary (called by the Monday job with the figures it already has) */
  async weekly(schoolId: string, weekStart: string, figures: Record<string, unknown>) {
    const nice = new Date(`${weekStart}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    return this.file_(schoolId, 'WEEKLY', weekStart, `Week of ${nice}`, (figures.term as { label?: string } | null)?.label ?? null, figures);
  }

  /** Fee collection: monthly, and once more when a term ends */
  async fees(schoolId: string, periodKey: string, title: string) {
    const f = await this.insights.figures(schoolId);
    const cur = f.current;
    return this.file_(schoolId, 'FEES', periodKey, title, cur?.label ?? null, {
      term: cur ? { label: cur.label, billed: cur.billed, collected: cur.collected, rate: cur.billed ? cur.collected / cur.billed : null } : null,
      vsPrevious: cur?.vsPrevious ?? null,
      byLevel: f.classes.map((c) => ({ name: c.name, billed: c.billed, collected: c.collected, outstanding: Math.max(0, c.billed - c.collected), rate: c.rate })),
      owed: { total: f.owed.total, families: f.owed.students, aging: f.owed.aging },
    });
  }

  /** Results summary for the term, refreshed as more classes release */
  async results(schoolId: string, ownerId: string) {
    const a = await this.view.academicsData(schoolId, ownerId);
    const label = a.latest?.label;
    if (!label) return null;
    const out = a.release.filter((r) => r.status === 'RELEASED').length;
    return this.file_(schoolId, 'RESULTS', `results:${label}`, `Results, ${label}`, label, {
      classesOut: out,
      classes: a.release.length,
      reportCards: a.latest!.students,
      average: a.latest!.average,
      previous: a.latest!.previous,
      byLevel: a.latest!.byLevel,
      bySubject: a.latest!.bySubject,
      rises: a.latest!.rises,
      falls: a.latest!.falls,
    });
  }

  /** When a term closes: the term in numbers, the term's fee report, and the principal's report if it's on */
  async termClosed(schoolId: string, own: { userId: string | null; termReportOn: boolean; termReportDueDays: number }, term: { label: string; startDate: Date; endDate: Date }) {
    const key = `term:${term.label}`;
    const existing = await this.prisma.proprietorReport.findUnique({ where: { schoolId_kind_periodKey: { schoolId, kind: 'TERM_NUMBERS', periodKey: key } }, select: { id: true } });
    if (existing) return null;
    const [students, staff, attendance, staffIn, staffOut] = await Promise.all([
      this.view.studentsData(schoolId, own.userId ?? ''),
      this.view.staffData(schoolId, own.userId ?? ''),
      this.termAttendance(schoolId, term.startDate, term.endDate),
      this.prisma.teacher.count({ where: { schoolId, createdAt: { gte: term.startDate, lte: term.endDate } } }),
      Promise.resolve(null as number | null), // leavers aren't recorded with a date yet
    ]);
    const r = await this.file_(schoolId, 'TERM_NUMBERS', key, `${term.label} in numbers`, term.label, {
      students: students.total,
      byLevel: students.byLevel,
      flows: students.thisTerm,
      attendance,
      staff: { teachers: staff.teachers, admins: staff.admins, joined: staffIn, left: staffOut, studentsPerTeacher: staff.studentsPerTeacher },
    });
    await this.fees(schoolId, key, `Fees, end of ${term.label}`);
    if (own.termReportOn) {
      const dueOn = new Date(term.endDate.getTime() + own.termReportDueDays * DAY);
      const made = await this.prisma.proprietorReport.upsert({
        where: { schoolId_kind_periodKey: { schoolId, kind: 'PRINCIPAL_TERM', periodKey: key } },
        create: { schoolId, kind: 'PRINCIPAL_TERM', periodKey: key, termLabel: term.label, title: `Term report, ${term.label}`, status: 'DUE', dueOn },
        update: {},
      });
      if (made.status === 'DUE') await this.tellSchool(schoolId, 'Your term report is due', `The proprietor asks for your ${term.label} report by ${dueOn.toDateString().slice(4)}: highlights, problems, staff matters and plans for next term.`);
    }
    return r;
  }

  /** The term's register: present or late out of every mark */
  private async termAttendance(schoolId: string, from: Date, to: Date) {
    const rows = await this.prisma.attendance.groupBy({ by: ['status'], where: { date: { gte: from, lte: to }, enrollment: { schoolId } }, _count: { _all: true } });
    const total = rows.reduce((a, r) => a + r._count._all, 0);
    const present = rows.filter((r) => ['PRESENT', 'LATE'].includes(String(r.status))).reduce((a, r) => a + r._count._all, 0);
    return total ? { rate: present / total, marks: total } : null;
  }


  // ================================================================== daily

  /**
   * 18:00 Lagos every day: results summaries for classes released today, term-close reports for a
   * term that ended, and reminders for the principal's reports coming due or overdue.
   */
  @Cron('0 18 * * *', { timeZone: 'Africa/Lagos' })
  async daily() {
    try {
      await this.sweep();
    } catch (e) {
      this.logger.error(`Proprietor daily sweep failed: ${(e as Error).message}`);
    }
  }

  async sweep(opts: { schoolId?: string; now?: Date } = {}) {
    const now = opts.now ?? new Date();
    const owners = await this.prisma.schoolOwnership.findMany({
      where: { status: 'ACTIVE', userId: { not: null }, ...(opts.schoolId ? { schoolId: opts.schoolId } : {}), school: { isActive: true } },
      select: { schoolId: true, userId: true, termReportOn: true, termReportDueDays: true },
    });
    const out = { results: 0, terms: 0, reminders: 0 };
    for (const own of owners) {
      try {
        const [released, periods] = await Promise.all([
          this.prisma.classResult.count({ where: { schoolId: own.schoolId, status: 'RELEASED', releasedAt: { gte: new Date(now.getTime() - DAY), lte: now } } }),
          this.insights.periods(own.schoolId, now),
        ]);
        if (released) {
          const r = await this.results(own.schoolId, own.userId!);
          if (r) out.results++;
        }
        // A term that ended in the last week and hasn't had its close reports
        const ended = [...periods.terms].reverse().find((t) => t.endDate <= now && now.getTime() - t.endDate.getTime() < 7 * DAY);
        if (ended) {
          const r = await this.termClosed(own.schoolId, own, { label: `${ended.name} ${ended.sessionName}`, startDate: ended.startDate, endDate: ended.endDate });
          if (r) out.terms++;
        }
      } catch (e) {
        this.logger.warn(`Proprietor sweep ${own.schoolId}: ${(e as Error).message}`);
      }
    }
    out.reminders = await this.remind(now, opts.schoolId);
    return out;
  }

  /** Three days before a report is due, and once when it goes overdue */
  private async remind(now: Date, schoolId?: string) {
    const due = await this.prisma.proprietorReport.findMany({
      where: { status: 'DUE', dueOn: { lte: new Date(now.getTime() + 3 * DAY) }, ...(schoolId ? { schoolId } : {}) },
      select: { id: true, schoolId: true, title: true, dueOn: true, remindedAt: true },
    });
    let n = 0;
    for (const d of due) {
      const overdue = d.dueOn!.getTime() < now.getTime();
      const sent = d.remindedAt?.getTime() ?? 0;
      const needed = overdue ? sent < d.dueOn!.getTime() : !sent;
      if (!needed) continue;
      await this.tellSchool(d.schoolId, overdue ? 'A report for the proprietor is overdue' : 'A report for the proprietor is due soon', `${d.title}, due ${d.dueOn!.toDateString().slice(4)}.`);
      await this.prisma.proprietorReport.update({ where: { id: d.id }, data: { remindedAt: now } });
      n++;
    }
    return n;
  }
}
