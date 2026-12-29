import { isPaidSchool, paidExtraError } from './bursary-access.service';
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { BursaryLedgerService } from './bursary-ledger.service';
import { FinanceAuditService } from './finance-audit.service';
import { FinancialClearanceService } from './financial-clearance.service';
import { InvoicesService } from './invoices.service';
import { CreateFeeItemDto, UpdateBursarySettingsDto, UpdateFeeItemDto } from './dto/bursary.dto';
import { CHANNEL_LABEL } from './bursary-payments.service';
import { D, dec, money, sectionsRun } from './bursary.util';

const DAY = 86_400_000;

/** Sensible starter catalogue so a new bursar is not facing an empty screen. */
const STARTER_ITEMS: Array<Pick<CreateFeeItemDto, 'name' | 'kind' | 'frequency' | 'clearanceRelevant'>> = [
  { name: 'Tuition', kind: 'MANDATORY', frequency: 'PER_TERM', clearanceRelevant: true },
  { name: 'Development levy', kind: 'MANDATORY', frequency: 'PER_SESSION', clearanceRelevant: true },
  { name: 'PTA levy', kind: 'MANDATORY', frequency: 'PER_TERM', clearanceRelevant: true },
  { name: 'Books & materials', kind: 'MANDATORY', frequency: 'PER_TERM', clearanceRelevant: false },
  { name: 'Uniform', kind: 'OPTIONAL', frequency: 'ONE_OFF', clearanceRelevant: false },
  { name: 'School bus', kind: 'OPTIONAL', frequency: 'PER_TERM', clearanceRelevant: false },
  { name: 'Excursion', kind: 'OPTIONAL', frequency: 'ONE_OFF', clearanceRelevant: false },
  { name: 'Exam registration', kind: 'MANDATORY', frequency: 'ONE_OFF', clearanceRelevant: true },
];

@Injectable()
export class BursaryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: BursaryLedgerService,
    private readonly audit: FinanceAuditService,
    private readonly clearance: FinancialClearanceService,
    private readonly invoices: InvoicesService,
  ) {}

  // ------------------------------------------------------------------ overview

  async overview(schoolId: string) {
    const now = new Date();
    const since = new Date(now.getTime() - 29 * DAY);
    since.setHours(0, 0, 0, 0);

    const [billedAgg, overdueAgg, collectedAgg, recent, pendingProofs, pendingAdjustments, daily, openInvoices, structures] =
      await Promise.all([
        this.prisma.invoice.aggregate({
          where: { schoolId, status: { not: 'VOID' } },
          _sum: { totalAmount: true, adjustmentsTotal: true, amountPaid: true, balance: true },
          _count: { _all: true },
        }),
        this.prisma.invoice.aggregate({
          where: { schoolId, status: { in: ['ISSUED', 'PARTIALLY_PAID'] }, dueDate: { lt: now } },
          _sum: { balance: true },
          _count: { _all: true },
        }),
        this.prisma.payment.aggregate({
          where: { schoolId, status: { in: ['CONFIRMED', 'SETTLED'] }, paidAt: { gte: since } },
          _sum: { amount: true },
          _count: { _all: true },
        }),
        this.prisma.payment.findMany({
          where: { schoolId, status: { in: ['CONFIRMED', 'SETTLED'] } },
          orderBy: { paidAt: 'desc' },
          take: 6,
          include: {
            student: { select: { id: true, firstName: true, lastName: true, profileImage: true } },
            receipt: { select: { id: true, number: true } },
          },
        }),
        this.prisma.payment.count({ where: { schoolId, status: 'PENDING' } }),
        this.prisma.invoiceAdjustment.count({ where: { schoolId, status: 'PENDING' } }),
        this.prisma.payment.findMany({
          where: { schoolId, status: { in: ['CONFIRMED', 'SETTLED'] }, paidAt: { gte: since } },
          select: { paidAt: true, amount: true },
        }),
        this.prisma.invoice.findMany({
          where: { schoolId, status: { in: ['ISSUED', 'PARTIALLY_PAID'] } },
          select: { studentId: true, balance: true, dueDate: true },
        }),
        this.prisma.feeStructure.count({ where: { schoolId } }),
      ]);

    // 30-day collection series
    const series: Array<{ date: string; amount: number }> = [];
    const buckets = new Map<string, Prisma.Decimal>();
    // Days as Lagos counts them, ending today, so a payment taken this morning shows
    const lagosDay = (t: number) => new Date(t + 3_600_000).toISOString().slice(0, 10);
    for (const p of daily) {
      const key = lagosDay(p.paidAt.getTime());
      buckets.set(key, (buckets.get(key) ?? new D(0)).plus(dec(p.amount)));
    }
    for (let i = 29; i >= 0; i--) {
      const d = lagosDay(now.getTime() - i * DAY);
      series.push({ date: d, amount: money(buckets.get(d) ?? 0) });
    }

    // Debtors and ageing (by days past due)
    const debtorMap = new Map<string, Prisma.Decimal>();
    const ageing = { current: new D(0), d30: new D(0), d60: new D(0), d90: new D(0), d90plus: new D(0) };
    for (const inv of openInvoices) {
      debtorMap.set(inv.studentId, (debtorMap.get(inv.studentId) ?? new D(0)).plus(dec(inv.balance)));
      const late = Math.floor((now.getTime() - inv.dueDate.getTime()) / DAY);
      const bal = dec(inv.balance);
      if (late <= 0) ageing.current = ageing.current.plus(bal);
      else if (late <= 30) ageing.d30 = ageing.d30.plus(bal);
      else if (late <= 60) ageing.d60 = ageing.d60.plus(bal);
      else if (late <= 90) ageing.d90 = ageing.d90.plus(bal);
      else ageing.d90plus = ageing.d90plus.plus(bal);
    }
    const topIds = [...debtorMap.entries()].sort((a, b) => b[1].comparedTo(a[1])).slice(0, 6);
    const [topStudents, classes] = await Promise.all([
      this.prisma.student.findMany({
        where: { id: { in: topIds.map(([id]) => id) } },
        select: { id: true, firstName: true, lastName: true, profileImage: true },
      }),
      this.invoices.classNames(schoolId, topIds.map(([id]) => id)),
    ]);

    // Collection by class
    const byClassRaw = await this.prisma.invoice.findMany({
      where: { schoolId, status: { not: 'VOID' } },
      select: { studentId: true, totalAmount: true, adjustmentsTotal: true, amountPaid: true },
    });
    const levels = await this.invoices.levelNames(schoolId, byClassRaw.map((r) => r.studentId));
    const classAgg = new Map<string, { billed: Prisma.Decimal; paid: Prisma.Decimal }>();
    for (const r of byClassRaw) {
      const name = levels.get(r.studentId) ?? 'Unassigned';
      const g = classAgg.get(name) ?? { billed: new D(0), paid: new D(0) };
      g.billed = g.billed.plus(dec(r.totalAmount)).plus(dec(r.adjustmentsTotal));
      g.paid = g.paid.plus(dec(r.amountPaid));
      classAgg.set(name, g);
    }

    const billed = dec(billedAgg._sum.totalAmount).plus(dec(billedAgg._sum.adjustmentsTotal));
    const paid = dec(billedAgg._sum.amountPaid);
    return {
      hasStructures: structures > 0,
      totals: {
        billed: money(billed),
        collected: money(paid),
        outstanding: money(billedAgg._sum.balance),
        overdue: money(overdueAgg._sum.balance),
        overdueInvoices: overdueAgg._count._all,
        invoices: billedAgg._count._all,
        collectionRate: billed.greaterThan(0) ? Number(paid.dividedBy(billed).times(100).toFixed(1)) : 0,
        collected30d: money(collectedAgg._sum.amount),
        payments30d: collectedAgg._count._all,
        debtors: debtorMap.size,
      },
      queues: { pendingProofs, pendingAdjustments },
      series,
      ageing: {
        current: money(ageing.current),
        d1_30: money(ageing.d30),
        d31_60: money(ageing.d60),
        d61_90: money(ageing.d90),
        d90plus: money(ageing.d90plus),
      },
      byClass: [...classAgg.entries()]
        .map(([name, g]) => ({
          name,
          billed: money(g.billed),
          paid: money(g.paid),
          rate: g.billed.greaterThan(0) ? Number(g.paid.dividedBy(g.billed).times(100).toFixed(1)) : 0,
        }))
        .sort((a, b) => b.billed - a.billed)
        .slice(0, 12),
      topDebtors: topIds.map(([id, bal]) => {
        const s = topStudents.find((x) => x.id === id);
        return {
          studentId: id,
          name: s ? `${s.firstName} ${s.lastName}`.trim() : 'Student',
          profileImage: s?.profileImage ?? null,
          className: classes.get(id) ?? null,
          balance: money(bal),
        };
      }),
      recentPayments: recent.map((p) => ({
        id: p.id,
        amount: money(p.amount),
        channel: p.channel,
        channelLabel: CHANNEL_LABEL[p.channel],
        paidAt: p.paidAt,
        receipt: p.receipt,
        student: {
          id: p.student.id,
          name: `${p.student.firstName} ${p.student.lastName}`.trim(),
          profileImage: p.student.profileImage,
        },
      })),
    };
  }

  // ------------------------------------------------------------------ fee items

  async listFeeItems(schoolId: string) {
    const items = await this.prisma.feeCategory.findMany({
      where: { schoolId, systemKey: null },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      include: { _count: { select: { structureLines: true } } },
    });
    return items.map((i) => ({
      id: i.id,
      name: i.name,
      description: i.description,
      kind: i.kind,
      frequency: i.frequency,
      clearanceRelevant: i.clearanceRelevant,
      glCode: i.glCode,
      isActive: i.isActive,
      usedIn: i._count.structureLines,
    }));
  }

  async createFeeItem(schoolId: string, userId: string, dto: CreateFeeItemDto) {
    try {
      const item = await this.prisma.feeCategory.create({
        data: {
          schoolId,
          name: dto.name.trim(),
          description: dto.description?.trim() || null,
          kind: dto.kind ?? 'MANDATORY',
          frequency: dto.frequency ?? 'PER_TERM',
          clearanceRelevant: dto.clearanceRelevant ?? dto.kind !== 'OPTIONAL',
          glCode: dto.glCode?.trim() || null,
        },
      });
      await this.audit.log({ schoolId, actorUserId: userId, action: 'FEE_ITEM_CREATED', entityType: 'FeeCategory', entityId: item.id });
      return item;
    } catch (err) {
      if ((err as Prisma.PrismaClientKnownRequestError)?.code === 'P2002') {
        throw new ConflictException(`A fee item called "${dto.name}" already exists.`);
      }
      throw err;
    }
  }

  async updateFeeItem(schoolId: string, userId: string, id: string, dto: UpdateFeeItemDto) {
    const existing = await this.prisma.feeCategory.findFirst({ where: { id, schoolId, systemKey: null } });
    if (!existing) throw new NotFoundException('Fee item not found');
    try {
      const item = await this.prisma.feeCategory.update({
        where: { id },
        data: {
          ...dto,
          name: dto.name?.trim(),
          description: dto.description === undefined ? undefined : dto.description.trim() || null,
        },
      });
      await this.audit.log({
        schoolId,
        actorUserId: userId,
        action: 'FEE_ITEM_UPDATED',
        entityType: 'FeeCategory',
        entityId: id,
        before: existing,
        after: item,
      });
      return item;
    } catch (err) {
      if ((err as Prisma.PrismaClientKnownRequestError)?.code === 'P2002') {
        throw new ConflictException('Another fee item already uses that name.');
      }
      throw err;
    }
  }

  async seedStarterItems(schoolId: string, userId: string) {
    const existing = await this.prisma.feeCategory.findMany({ where: { schoolId }, select: { name: true } });
    const have = new Set(existing.map((e) => e.name.toLowerCase()));
    const toCreate = STARTER_ITEMS.filter((i) => !have.has(i.name.toLowerCase()));
    if (toCreate.length) {
      await this.prisma.feeCategory.createMany({ data: toCreate.map((i) => ({ ...i, schoolId })), skipDuplicates: true });
      await this.audit.log({
        schoolId,
        actorUserId: userId,
        action: 'FEE_ITEMS_SEEDED',
        entityType: 'FeeCategory',
        entityId: schoolId,
        after: { count: toCreate.length },
      });
    }
    return this.listFeeItems(schoolId);
  }

  // ------------------------------------------------------------------ options for builders & pickers

  async options(schoolId: string) {
    const [sessions, levels, faculties, school] = await Promise.all([
      this.prisma.academicSession.findMany({
        where: { schoolId },
        orderBy: { startDate: 'desc' },
        take: 6,
        select: {
          id: true,
          name: true,
          status: true,
          schoolType: true,
          terms: { orderBy: { number: 'asc' }, select: { id: true, name: true, number: true, status: true, startDate: true, endDate: true } },
        },
      }),
      this.prisma.classLevel.findMany({
        where: { schoolId, isActive: true },
        orderBy: [{ type: 'asc' }, { level: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          type: true,
          facultyId: true,
          classArms: { where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true } },
        },
      }),
      this.prisma.faculty.findMany({ where: { schoolId }, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { hasPrimary: true, hasSecondary: true, hasTertiary: true } }),
    ]);
    // Only offer classes in sections the school runs: a section switched off (or never set up)
    // must not show up as something a fee plan can bill.
    const runs = sectionsRun(school);
    return { sessions, levels: runs ? levels.filter((l) => runs.has(l.type)) : levels, faculties, schoolTypes: school };
  }

  async searchStudents(schoolId: string, q: string) {
    const term = (q || '').trim();
    if (term.length < 2) return [];
    const students = await this.prisma.student.findMany({
      where: {
        enrollments: { some: { schoolId, isActive: true } },
        OR: [
          { firstName: { contains: term, mode: 'insensitive' } },
          { lastName: { contains: term, mode: 'insensitive' } },
          { publicId: { contains: term, mode: 'insensitive' } },
        ],
      },
      take: 12,
      select: { id: true, firstName: true, lastName: true, publicId: true, profileImage: true },
    });
    const classes = await this.invoices.classNames(schoolId, students.map((s) => s.id));
    const balances = await Promise.all(students.map((s) => this.ledger.balance(schoolId, s.id)));
    return students.map((s, i) => ({
      id: s.id,
      name: `${s.firstName} ${s.lastName}`.trim(),
      publicId: s.publicId,
      profileImage: s.profileImage,
      className: classes.get(s.id) ?? null,
      balance: money(balances[i]),
    }));
  }

  // ------------------------------------------------------------------ settings

  async getSettings(schoolId: string) {
    const policy = await this.prisma.financePolicy.upsert({
      where: { schoolId },
      create: { schoolId },
      update: {},
    });
    const [account, confirmers] = await Promise.all([
      this.prisma.schoolPaymentAccount.findUnique({ where: { schoolId } }),
      // People who can confirm payments (principal tier, or Bursary write/admin): the two-person check needs two
      this.prisma.schoolAdmin.count({
        where: {
          schoolId,
          OR: [
            { accessTier: 'PRINCIPAL' },
            { permissions: { some: { permission: { resource: 'BURSARY', type: { in: ['WRITE', 'ADMIN'] } } } } },
          ],
        },
      }),
    ]);
    return {
      feeVisibleToStudents: policy.feeVisibleToStudents,
      transferClearanceMode: policy.transferClearanceMode,
      platformFeeBearer: policy.platformFeeBearer,
      receiptFooter: policy.receiptFooter,
      paymentMethods: policy.paymentMethods,
      remindersEnabled: policy.remindersEnabled,
      emailFeeNotices: policy.emailFeeNotices,
      emailGuardians: policy.emailGuardians,
      proofTwoPersonCheck: policy.proofTwoPersonCheck,
      proofTwoPersonMinAmount: policy.proofTwoPersonMinAmount == null ? null : money(policy.proofTwoPersonMinAmount),
      confirmers,
      onlinePayments: {
        status: account?.status ?? 'NOT_SET_UP',
        bankName: account?.bankName ?? null,
        accountLast4: account?.accountLast4 ?? null,
      },
    };
  }

  async updateSettings(schoolId: string, userId: string, dto: UpdateBursarySettingsDto) {
    if (dto.proofTwoPersonCheck && !(await isPaidSchool(this.prisma, schoolId))) throw paidExtraError('The two-person proof check');
    const before = await this.prisma.financePolicy.upsert({ where: { schoolId }, create: { schoolId }, update: {} });
    const after = await this.prisma.financePolicy.update({ where: { schoolId }, data: dto });
    await this.audit.log({
      schoolId,
      actorUserId: userId,
      action: 'SETTINGS_UPDATED',
      entityType: 'FinancePolicy',
      entityId: after.id,
      before,
      after,
    });
    return this.getSettings(schoolId);
  }

  // ------------------------------------------------------------------ student-facing

  async studentIdForUser(userId: string): Promise<string> {
    const student = await this.prisma.student.findUnique({ where: { userId }, select: { id: true } });
    if (!student) throw new NotFoundException('Student profile not found');
    return student.id;
  }

  async myFees(schoolId: string, studentId: string) {
    // Students always see their own fees: it isn't a school setting (decided 2026-12-08).
    const [policy, invoices, payments, clearance, balance] = await Promise.all([
      this.prisma.financePolicy.findUnique({ where: { schoolId }, select: { paymentMethods: true } }),
      this.prisma.invoice.findMany({
        where: { schoolId, studentId, status: { not: 'VOID' } },
        orderBy: [{ dueDate: 'desc' }],
        include: {
          lines: { orderBy: { sortOrder: 'asc' } },
          adjustments: { where: { status: 'APPROVED' } },
        },
      }),
      this.prisma.payment.findMany({
        where: {
          schoolId,
          studentId,
          status: { in: ['PENDING', 'CONFIRMED', 'SETTLED', 'REJECTED'] },
          // An online checkout that never went through isn't a payment the family made.
          NOT: { collectedBy: 'SCHOOLBUD', status: { in: ['PENDING', 'REJECTED'] } },
        },
        orderBy: { paidAt: 'desc' },
        include: { receipt: { select: { id: true, number: true, voidedAt: true, issuedAt: true } } },
      }),
      this.clearance.getStatus(studentId, schoolId),
      this.ledger.balance(schoolId, studentId),
    ]);

    const open = invoices.filter((i) => i.status === 'ISSUED' || i.status === 'PARTIALLY_PAID');
    const nextDue = open.slice().sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime())[0];
    const totalBilled = invoices.reduce((acc, i) => acc.plus(dec(i.totalAmount)).plus(dec(i.adjustmentsTotal)), new D(0));
    const totalPaid = invoices.reduce((acc, i) => acc.plus(dec(i.amountPaid)), new D(0));

    return {
      visible: true as const,
      balance: money(balance),
      totalBilled: money(totalBilled),
      totalPaid: money(totalPaid),
      clearance,
      nextDue: nextDue ? { invoiceId: nextDue.id, dueDate: nextDue.dueDate, amount: money(nextDue.balance) } : null,
      onlinePaymentsEnabled: false, // phase 2 (Paystack split) — see ADR-025
      paymentMethods: policy?.paymentMethods ?? [],
      invoices: invoices.map((i) => ({
        id: i.id,
        number: i.number,
        title: i.title,
        status: i.status,
        dueDate: i.dueDate,
        issuedAt: i.issuedAt,
        overdue: (i.status === 'ISSUED' || i.status === 'PARTIALLY_PAID') && i.dueDate.getTime() < Date.now(),
        total: money(dec(i.totalAmount).plus(dec(i.adjustmentsTotal))),
        amountPaid: money(i.amountPaid),
        balance: money(i.balance),
        lines: i.lines.map((l) => ({
          id: l.id,
          description: l.description,
          amount: money(l.amount),
          amountPaid: money(l.amountPaid),
          isOptional: l.isOptional,
          accepted: l.accepted,
        })),
        adjustments: i.adjustments.map((a) => ({
          type: a.type,
          label: this.invoices.adjustmentLabel(a.type),
          amount: money(a.amount),
          reason: a.reason,
        })),
      })),
      payments: payments.map((p) => ({
        id: p.id,
        amount: money(p.amount),
        channel: p.channel,
        channelLabel: CHANNEL_LABEL[p.channel],
        status: p.status,
        paidAt: p.paidAt,
        reference: p.providerRef,
        rejectionReason: p.rejectionReason,
        receipt: p.receipt && !p.receipt.voidedAt ? { id: p.receipt.id, number: p.receipt.number, issuedAt: p.receipt.issuedAt } : null,
      })),
    };
  }

  /** Students always see their own fees; kept as a hook for callers. */
  async assertFeesVisible(_schoolId: string) {
    return;
  }
}
