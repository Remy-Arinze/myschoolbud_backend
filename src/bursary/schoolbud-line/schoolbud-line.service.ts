import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, SubscriptionTier } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { PlanPricingService } from '../../subscriptions/pricing/plan-pricing.service';
import { buildBillingPeriods, BillingPeriod, SectionType } from '../../payments/term-billing/term-periods';
import { countDelayMs } from '../../payments/term-billing/term-billing.config';
import { FinanceAuditService } from '../finance-audit.service';

export const SCHOOLBUD_LINE_KEY = 'SCHOOLBUD_LINE';
export const SCHOOLBUD_LINE_DEFAULT_LABEL = 'ICT & school portal';
/** Raised after an online payment pays Schoolbud through the line: term billing takes it off the bill. */
export const SCHOOLBUD_LINE_CREDIT_EVENT = 'schoolbud-line.credit';

/** What a bill run adds to each student's bill, worked out once per run. */
export interface LineForRun {
  categoryId: string;
  label: string;
  periodKey: string;
  amount: number;
  share: number;
  /** Students who already have the line this term (on any plan) */
  alreadyHave: Set<string>;
}

/**
 * The Schoolbud line: a school can let families pay its Schoolbud cost inside one fee plan.
 * The line sits on the bill like any fee, is paid first from each payment, and what families
 * pay online goes to Schoolbud in the same Paystack split as the processing fee; the school's
 * term bill then subtracts it.
 */
@Injectable()
export class SchoolbudLineService {
  private readonly logger = new Logger(SchoolbudLineService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PlanPricingService,
    private readonly audit: FinanceAuditService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Whether Schoolbud's share travels in the Paystack split. Off in production until Paystack has
   * confirmed it in writing (SCHOOLBUD_LINE_SPLIT=true); when off, the school keeps what families
   * pay for the line and its term bill stays as it is.
   */
  splitLive(): boolean {
    const v = this.config.get<string>('SCHOOLBUD_LINE_SPLIT');
    if (v != null && v !== '') return v === 'true';
    return this.config.get<string>('NODE_ENV') !== 'production';
  }

  /** The plan the line is priced on: the tier the school will be billed at next, if it pays per student. */
  private async billedTier(schoolId: string): Promise<SubscriptionTier | null> {
    const sub = await this.prisma.subscription.findUnique({ where: { schoolId }, select: { tier: true, pendingTier: true } });
    const tier = sub?.pendingTier ?? sub?.tier ?? null;
    return tier && tier !== 'FREE' ? tier : null;
  }

  /**
   * Schoolbud's rate per student for one term (×1.5 for a semester), after volume bands and
   * rounded up to the whole naira. Null on Free or a plan not sold per student.
   */
  async ourRate(schoolId: string, multiplier = 1): Promise<number | null> {
    const tier = await this.billedTier(schoolId);
    if (!tier) return null;
    const students = await this.pricing.countBillableStudents(schoolId);
    const q = await this.pricing.quoteForSchool(schoolId, tier, Math.max(1, students)).catch(() => null);
    if (!q || q.pricingModel !== 'PER_STUDENT_TERM' || !(q.pricePerStudent > 0)) return null;
    const perStudent = q.quote.students > 0 ? q.quote.subtotal / q.quote.students : q.pricePerStudent;
    return Math.ceil(perStudent * multiplier);
  }

  // ── Settings ───────────────────────────────────────────────────────────────

  async settings(schoolId: string) {
    const [policy, category, pockets, rate] = await Promise.all([
      this.prisma.financePolicy.findUnique({
        where: { schoolId },
        select: { schoolbudLineOn: true, schoolbudLinePocketId: true, schoolbudLineAmount: true },
      }),
      this.prisma.feeCategory.findUnique({ where: { schoolId_systemKey: { schoolId, systemKey: SCHOOLBUD_LINE_KEY } }, select: { name: true } }),
      this.prisma.feePocket.findMany({
        where: { schoolId, status: 'ACTIVE', recurrence: 'PER_TERM' },
        select: { id: true, name: true, setup: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.ourRate(schoolId),
    ]);
    // Always exactly Schoolbud's price per student: no markup, no discount (decided 2026-12-17).
    const amount = rate;
    const suggested = policy?.schoolbudLinePocketId ?? (await this.widestPocket(schoolId, pockets.map((p) => p.id)));
    return {
      on: !!policy?.schoolbudLineOn,
      label: category?.name ?? SCHOOLBUD_LINE_DEFAULT_LABEL,
      pocketId: policy?.schoolbudLinePocketId ?? null,
      suggestedPocketId: suggested,
      pockets: pockets.map((p) => ({ id: p.id, name: p.name })),
      ourRate: rate,
      /** What families see on the bill per term (= our price) */
      amount,
      available: rate != null,
      splitLive: this.splitLive(),
    };
  }

  /** The per-term plan whose last bill run reached the most students. */
  private async widestPocket(schoolId: string, pocketIds: string[]): Promise<string | null> {
    if (!pocketIds.length) return null;
    const rows = await this.prisma.invoice.groupBy({
      by: ['structureId'],
      where: { schoolId, status: { not: 'VOID' }, structure: { pocketId: { in: pocketIds } } },
      _count: { _all: true },
    });
    if (!rows.length) return pocketIds[0];
    const structures = await this.prisma.feeStructure.findMany({
      where: { id: { in: rows.map((r) => r.structureId!).filter(Boolean) } },
      select: { id: true, pocketId: true },
    });
    const pocketOf = new Map(structures.map((s) => [s.id, s.pocketId]));
    const best = new Map<string, number>();
    for (const r of rows) {
      const p = pocketOf.get(r.structureId!);
      if (p) best.set(p, Math.max(best.get(p) ?? 0, r._count._all));
    }
    return [...best].sort((a, b) => b[1] - a[1])[0]?.[0] ?? pocketIds[0];
  }

  async update(schoolId: string, userId: string, dto: { on?: boolean; label?: string; pocketId?: string | null }) {
    const before = await this.prisma.financePolicy.upsert({ where: { schoolId }, create: { schoolId }, update: {} });
    const on = dto.on ?? before.schoolbudLineOn;
    const pocketId = dto.pocketId !== undefined ? dto.pocketId : before.schoolbudLinePocketId;

    if (on) {
      if ((await this.ourRate(schoolId)) == null) {
        throw new BadRequestException('Choose a Core or Pro plan first: the Schoolbud line passes on what that plan costs per student.');
      }
      if (!pocketId) throw new BadRequestException('Pick the fee plan that carries the Schoolbud line.');
      const pocket = await this.prisma.feePocket.findFirst({ where: { id: pocketId, schoolId }, select: { recurrence: true, status: true } });
      if (!pocket) throw new NotFoundException('Fee plan not found');
      if (pocket.recurrence !== 'PER_TERM') throw new BadRequestException('The Schoolbud line goes on a plan billed every term.');
    }

    const label = dto.label?.trim();
    if (label !== undefined && (label.length < 2 || label.length > 60)) throw new BadRequestException('Give the line a name of 2 to 60 characters.');
    await this.ensureCategory(schoolId, label);

    const after = await this.prisma.financePolicy.update({
      where: { schoolId },
      data: {
        schoolbudLineOn: on,
        schoolbudLinePocketId: pocketId ?? null,
        schoolbudLineAmount: null,
      },
    });
    await this.audit.log({
      schoolId,
      actorUserId: userId,
      action: 'SCHOOLBUD_LINE_UPDATED',
      entityType: 'FinancePolicy',
      entityId: after.id,
      before: { on: before.schoolbudLineOn, pocketId: before.schoolbudLinePocketId },
      after: { on: after.schoolbudLineOn, pocketId: after.schoolbudLinePocketId, label },
    });
    return this.settings(schoolId);
  }

  /** The school's Schoolbud fee item: made on first use, renamed when the label changes. */
  private async ensureCategory(schoolId: string, label?: string) {
    const existing = await this.prisma.feeCategory.findUnique({ where: { schoolId_systemKey: { schoolId, systemKey: SCHOOLBUD_LINE_KEY } } });
    const name = label ?? existing?.name ?? SCHOOLBUD_LINE_DEFAULT_LABEL;
    const clash = await this.prisma.feeCategory.findFirst({
      where: { schoolId, name: { equals: name, mode: 'insensitive' }, NOT: existing ? { id: existing.id } : undefined },
      select: { id: true },
    });
    if (clash) throw new BadRequestException(`You already have a fee called “${name}”. Give the Schoolbud line another name.`);
    if (existing) {
      if (existing.name !== name || !existing.isActive) {
        return this.prisma.feeCategory.update({ where: { id: existing.id }, data: { name, isActive: true } });
      }
      return existing;
    }
    return this.prisma.feeCategory.create({
      data: {
        schoolId,
        name,
        description: 'Schoolbud, passed on per student per term. Paid online, it comes off the school’s Schoolbud bill.',
        kind: 'MANDATORY',
        frequency: 'PER_TERM',
        clearanceRelevant: false,
        systemKey: SCHOOLBUD_LINE_KEY,
      },
    });
  }

  // ── Billing ────────────────────────────────────────────────────────────────

  /** The Schoolbud billing term a fee-plan term run belongs to. */
  async periodForTerm(schoolId: string, termId: string): Promise<BillingPeriod | null> {
    const terms = await this.prisma.term.findMany({
      where: { academicSession: { schoolId } },
      select: { id: true, number: true, name: true, startDate: true, endDate: true, status: true, academicSession: { select: { name: true, schoolType: true } } },
    });
    const periods = buildBillingPeriods(
      terms.map((t) => ({
        termId: t.id,
        number: t.number,
        name: t.name,
        startDate: t.startDate,
        endDate: t.endDate,
        status: t.status,
        sessionName: t.academicSession.name,
        schoolType: (t.academicSession.schoolType as SectionType) ?? null,
      })),
      countDelayMs(),
    );
    return periods.find((p) => p.terms.some((t) => t.termId === termId)) ?? null;
  }

  /**
   * What a fee-plan bill run adds: null unless the line is on, this run is the chosen plan's
   * term run, and the school's plan has a per-student price.
   */
  async lineForRun(
    schoolId: string,
    run: { pocketId: string | null; termId: string | null },
    studentIds: string[],
  ): Promise<LineForRun | null> {
    if (!run.pocketId || !run.termId) return null;
    const policy = await this.prisma.financePolicy.findUnique({
      where: { schoolId },
      select: { schoolbudLineOn: true, schoolbudLinePocketId: true },
    });
    if (!policy?.schoolbudLineOn || policy.schoolbudLinePocketId !== run.pocketId) return null;
    const period = await this.periodForTerm(schoolId, run.termId);
    if (!period) return null;
    const rate = await this.ourRate(schoolId, period.multiplier);
    if (rate == null) return null;
    const category = await this.ensureCategory(schoolId);
    const have = studentIds.length
      ? await this.prisma.schoolbudLineCharge.findMany({
          where: { schoolId, periodKey: period.periodKey, studentId: { in: studentIds } },
          select: { studentId: true },
        })
      : [];
    return {
      categoryId: category.id,
      label: category.name,
      periodKey: period.periodKey,
      amount: rate,
      share: rate,
      alreadyHave: new Set(have.map((h) => h.studentId)),
    };
  }

  /**
   * Schoolbud lines whose student joined after the school's term bill counted (a late joiner):
   * the school wasn't billed for them, so what their family pays is Schoolbud's for that student
   * and doesn't come off the bill. No bill yet for the term: everyone is counted when it comes.
   */
  async lateLines(schoolId: string, studentId: string, lineIds: string[]): Promise<Set<string>> {
    if (!lineIds.length) return new Set();
    const charges = await this.prisma.schoolbudLineCharge.findMany({ where: { invoiceLineId: { in: lineIds } }, select: { invoiceLineId: true, periodKey: true } });
    if (!charges.length) return new Set();
    const [bills, first] = await Promise.all([
      this.prisma.schoolTermBill.findMany({
        where: { schoolId, kind: 'TERM', status: { not: 'VOID' }, periodKey: { in: [...new Set(charges.map((c) => c.periodKey))] } },
        select: { periodKey: true, countDay: true },
      }),
      this.prisma.enrollment.aggregate({ where: { schoolId, studentId }, _min: { createdAt: true } }),
    ]);
    const joined = first._min.createdAt;
    if (!joined) return new Set();
    const countedOn = new Map(bills.map((b) => [b.periodKey, b.countDay]));
    return new Set(charges.filter((c) => countedOn.has(c.periodKey) && joined > countedOn.get(c.periodKey)!).map((c) => c.invoiceLineId));
  }

  /** A voided bill gives its line back, so the student can be billed it on a new bill this term. */
  async releaseForInvoice(tx: Prisma.TransactionClient, invoiceId: string) {
    const lines = await tx.invoiceLine.findMany({ where: { invoiceId, isSchoolbudLine: true }, select: { id: true } });
    if (lines.length) await tx.schoolbudLineCharge.deleteMany({ where: { invoiceLineId: { in: lines.map((l) => l.id) } } });
  }
}
