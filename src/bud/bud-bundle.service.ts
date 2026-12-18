import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { BudPlan, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { buildBillingPeriods, BillingPeriod, runningPeriod, SectionType } from '../payments/term-billing/term-periods';
import { countDelayMs } from '../payments/term-billing/term-billing.config';

export const BUD_LINE_KEY = 'BUD_LINE';
export const BUD_LINE_DEFAULT_LABEL = 'Bud study companion';
export type BudBundleMode = 'OFF' | 'SCHOOL' | 'FEES';
const MODES: BudBundleMode[] = ['OFF', 'SCHOOL', 'FEES'];

/** What a fee-plan bill run adds for Bud, worked out once per run. */
export interface BudLineForRun {
  categoryId: string;
  label: string;
  periodKey: string;
  amount: number;
  /** When the term ends: Bud bought on this line runs until then */
  until: Date;
  alreadyHave: Set<string>;
}

/** What Bud adds to one term bill. */
export interface BudOnBill {
  amount: number;
  /** SCHOOL mode: students × rate for the term */
  school: { students: number; rate: number; amount: number } | null;
  /** FEES mode: Bud lines the school collected itself (bank, cash), passed on at our rate */
  collected: { lines: number; amount: number; ids: string[] } | null;
}

type Db = PrismaService | Prisma.TransactionClient;
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Bud for a whole school (pricing plan phase 6). The school chooses one way to pay:
 * - SCHOOL: every student gets Bud; the school's term bill carries students × the Bud rate.
 * - FEES: a Bud line goes on one per-term fee plan; a student's Bud switches on once their line
 *   is paid. Paid online, the line reaches Schoolbud in the Paystack split; paid to the school
 *   (bank, cash), it goes on the school's next term bill.
 * Either way the school needs a plan billed per student per term, since the term bill is where
 * Bud is charged. Students at other schools keep the individual Bud plans.
 */
@Injectable()
export class BudBundleService {
  private readonly logger = new Logger(BudBundleService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ── Price ──────────────────────────────────────────────────────────────────

  /** The school's Bud bundle plan: its own custom one, or the standard one. */
  async plan(schoolId: string, db: Db = this.prisma): Promise<BudPlan | null> {
    const custom = await db.budPlan.findFirst({ where: { forSchools: true, isActive: true, customSchoolId: schoolId }, orderBy: { updatedAt: 'desc' } });
    return custom ?? db.budPlan.findFirst({ where: { forSchools: true, isActive: true, customSchoolId: null }, orderBy: { createdAt: 'asc' } });
  }

  /** Per student for one term (×1.5 for a semester), rounded up to the whole naira. */
  async rate(schoolId: string, multiplier = 1, db: Db = this.prisma): Promise<number | null> {
    const p = await this.plan(schoolId, db);
    if (!p || !(p.priceKobo > 0)) return null;
    return Math.ceil((p.priceKobo / 100) * multiplier);
  }

  /** Bud is charged on the term bill, so the school must be on a paid plan billed per term. */
  async canBuy(schoolId: string): Promise<boolean> {
    const sub = await this.prisma.subscription.findUnique({ where: { schoolId }, select: { tier: true, billingModel: true, pendingTier: true } });
    if (!sub) return false;
    if (sub.tier !== 'FREE' && sub.billingModel === 'PER_STUDENT_TERM') return true;
    // A Free school that has chosen Core or Pro and is paying its first bill
    return !!sub.pendingTier && sub.pendingTier !== 'FREE';
  }

  // ── Settings ───────────────────────────────────────────────────────────────

  async settings(schoolId: string) {
    const [policy, category, pockets, rate, canBuy, students, active] = await Promise.all([
      this.prisma.financePolicy.findUnique({ where: { schoolId }, select: { budBundleMode: true, budLinePocketId: true } }),
      this.prisma.feeCategory.findUnique({ where: { schoolId_systemKey: { schoolId, systemKey: BUD_LINE_KEY } }, select: { name: true } }),
      this.prisma.feePocket.findMany({ where: { schoolId, status: 'ACTIVE', recurrence: 'PER_TERM' }, select: { id: true, name: true }, orderBy: { createdAt: 'asc' } }),
      this.rate(schoolId),
      this.canBuy(schoolId),
      this.prisma.enrollment.findMany({ where: { schoolId, isActive: true, billingLocked: false }, select: { studentId: true }, distinct: ['studentId'] }),
      this.prisma.budSubscription.count({ where: { schoolId, status: 'ACTIVE', endDate: { gt: new Date() }, plan: { forSchools: true } } }),
    ]);
    const individual = await this.prisma.budPlan.findFirst({ where: { slug: 'bud-termly', isActive: true }, select: { priceKobo: true } });
    return {
      mode: (policy?.budBundleMode as BudBundleMode) ?? 'OFF',
      pocketId: policy?.budLinePocketId ?? null,
      label: category?.name ?? BUD_LINE_DEFAULT_LABEL,
      pockets,
      rate,
      /** One student's own termly plan, for comparison */
      individualRate: individual ? individual.priceKobo / 100 : null,
      students: students.length,
      studentsWithBud: active,
      canBuy,
    };
  }

  async update(schoolId: string, userId: string, dto: { mode?: string; pocketId?: string | null; label?: string }) {
    const before = await this.prisma.financePolicy.upsert({ where: { schoolId }, create: { schoolId }, update: {} });
    const mode = (dto.mode ?? before.budBundleMode) as BudBundleMode;
    if (!MODES.includes(mode)) throw new BadRequestException('Choose off, the school pays, or families pay in fees.');
    const pocketId = dto.pocketId !== undefined ? dto.pocketId : before.budLinePocketId;

    if (mode !== 'OFF') {
      if (!(await this.canBuy(schoolId))) {
        throw new BadRequestException('Bud for the whole school comes with a Core or Pro plan billed per term. Choose one in Plan & billing first.');
      }
      if ((await this.rate(schoolId)) == null) throw new BadRequestException('Bud for schools isn’t priced for your country yet.');
    }
    if (mode === 'FEES') {
      if (!pocketId) throw new BadRequestException('Pick the fee plan that carries the Bud line.');
      const pocket = await this.prisma.feePocket.findFirst({ where: { id: pocketId, schoolId }, select: { recurrence: true } });
      if (!pocket) throw new NotFoundException('Fee plan not found');
      if (pocket.recurrence !== 'PER_TERM') throw new BadRequestException('The Bud line goes on a plan billed every term.');
    }
    const label = dto.label?.trim();
    if (label !== undefined && (label.length < 2 || label.length > 60)) throw new BadRequestException('Give the line a name of 2 to 60 characters.');
    if (mode === 'FEES' || label !== undefined) await this.ensureCategory(schoolId, label);

    await this.prisma.financePolicy.update({ where: { schoolId }, data: { budBundleMode: mode, budLinePocketId: pocketId ?? null } });
    await this.prisma.financeAuditLog
      .create({
        data: {
          schoolId,
          actorUserId: userId,
          action: 'BUD_BUNDLE_UPDATED',
          entityType: 'FinancePolicy',
          entityId: before.id,
          before: { mode: before.budBundleMode, pocketId: before.budLinePocketId } as Prisma.InputJsonValue,
          after: { mode, pocketId, label } as Prisma.InputJsonValue,
        },
      })
      .catch(() => undefined);

    if (before.budBundleMode === 'SCHOOL' && mode !== 'SCHOOL') await this.endSchoolWide(schoolId);
    if (mode === 'SCHOOL') await this.syncSchool(schoolId);
    return this.settings(schoolId);
  }

  /** The school's Bud fee item: made on first use, renamed when the label changes. */
  async ensureCategory(schoolId: string, label?: string) {
    const existing = await this.prisma.feeCategory.findUnique({ where: { schoolId_systemKey: { schoolId, systemKey: BUD_LINE_KEY } } });
    const name = label ?? existing?.name ?? BUD_LINE_DEFAULT_LABEL;
    const clash = await this.prisma.feeCategory.findFirst({
      where: { schoolId, name: { equals: name, mode: 'insensitive' }, NOT: existing ? { id: existing.id } : undefined },
      select: { id: true },
    });
    if (clash) throw new BadRequestException(`You already have a fee called “${name}”. Give the Bud line another name.`);
    if (existing) {
      if (existing.name !== name || !existing.isActive) return this.prisma.feeCategory.update({ where: { id: existing.id }, data: { name, isActive: true } });
      return existing;
    }
    return this.prisma.feeCategory.create({
      data: {
        schoolId,
        name,
        description: 'Bud, the study companion, per student per term. Paying it switches Bud on for the student.',
        kind: 'MANDATORY',
        frequency: 'PER_TERM',
        clearanceRelevant: false,
        systemKey: BUD_LINE_KEY,
      },
    });
  }

  // ── Terms ──────────────────────────────────────────────────────────────────

  async periods(schoolId: string): Promise<BillingPeriod[]> {
    const terms = await this.prisma.term.findMany({
      where: { academicSession: { schoolId } },
      select: { id: true, number: true, name: true, startDate: true, endDate: true, status: true, academicSession: { select: { name: true, schoolType: true } } },
    });
    return buildBillingPeriods(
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
  }

  // ── Switching Bud on and off ───────────────────────────────────────────────

  /**
   * Bud on for these students until `until`. A student's own paid plan that runs longer is left
   * alone; a new term starts a fresh allowance of AI credits.
   */
  async activate(db: Db, schoolId: string, studentIds: string[], until: Date): Promise<number> {
    if (!studentIds.length) return 0;
    const plan = await this.plan(schoolId, db);
    if (!plan) return 0;
    const [students, subs] = await Promise.all([
      db.student.findMany({ where: { id: { in: studentIds } }, select: { id: true, userId: true } }),
      db.budSubscription.findMany({ where: { studentId: { in: studentIds } }, include: { plan: { select: { forSchools: true } } } }),
    ]);
    const subOf = new Map(subs.map((s) => [s.studentId, s]));
    const now = new Date();
    let n = 0;
    for (const st of students) {
      const sub = subOf.get(st.id);
      const live = sub && (sub.status === 'ACTIVE' || sub.status === 'TRIAL') && (!sub.endDate || sub.endDate > now);
      if (live && !sub!.plan.forSchools && sub!.status === 'ACTIVE' && (!sub!.endDate || sub!.endDate >= until)) continue;
      if (live && sub!.plan.forSchools && sub!.planId === plan.id && sub!.endDate && sub!.endDate.getTime() === until.getTime()) continue;
      const sameTerm = live && sub!.plan.forSchools && sub!.endDate && sub!.endDate.getTime() === until.getTime();
      const data = {
        userId: st.userId,
        schoolId,
        planId: plan.id,
        status: 'ACTIVE' as const,
        endDate: until,
        aiCredits: plan.aiCredits,
        ...(sameTerm ? {} : { aiCreditsUsed: 0, startDate: now }),
        isRecurring: false,
      };
      await db.budSubscription.upsert({ where: { studentId: st.id }, create: { studentId: st.id, ...data }, update: data });
      n++;
    }
    return n;
  }

  /** SCHOOL mode: every active student has Bud until the running term ends (new joiners too). */
  async syncSchool(schoolId: string, now = new Date()): Promise<number> {
    const policy = await this.prisma.financePolicy.findUnique({ where: { schoolId }, select: { budBundleMode: true } });
    if (policy?.budBundleMode !== 'SCHOOL') return 0;
    const sub = await this.prisma.subscription.findUnique({ where: { schoolId }, select: { isActive: true, billingPhase: true } });
    // A school locked for an unpaid bill loses school-wide Bud with everything else.
    if (!sub?.isActive || sub.billingPhase === 'ADMIN_ACTION_REQUIRED') return 0;
    const running = runningPeriod(await this.periods(schoolId), now);
    if (!running) return 0;
    const rows = await this.prisma.enrollment.findMany({ where: { schoolId, isActive: true, billingLocked: false }, select: { studentId: true }, distinct: ['studentId'] });
    return this.activate(this.prisma, schoolId, rows.map((r) => r.studentId), running.end);
  }

  /**
   * Leaving SCHOOL mode: Bud the school was billed for stays until the term ends; Bud it wasn't
   * billed for yet (before count day) ends now. Lines families paid are never touched.
   */
  async endSchoolWide(schoolId: string, now = new Date()) {
    const running = runningPeriod(await this.periods(schoolId), now);
    if (running) {
      const billed = await this.prisma.schoolTermBill.findFirst({
        where: { schoolId, periodKey: running.periodKey, kind: 'TERM', status: { not: 'VOID' }, budAmount: { gt: 0 } },
        select: { id: true },
      });
      if (billed) return;
    }
    const paidLines = await this.prisma.budLineCharge.findMany({ where: { schoolId, paidAt: { not: null }, periodKey: running?.periodKey ?? '' }, select: { studentId: true } });
    await this.prisma.budSubscription.updateMany({
      where: { schoolId, endDate: { gt: now }, plan: { forSchools: true }, studentId: { notIn: paidLines.map((p) => p.studentId) } },
      data: { endDate: now, status: 'EXPIRED' },
    });
  }

  /** Students who left the school lose school Bud; called from the daily run. */
  async endLeavers(schoolId: string, now = new Date()) {
    await this.prisma.budSubscription.updateMany({
      where: {
        schoolId,
        endDate: { gt: now },
        plan: { forSchools: true },
        student: { enrollments: { none: { schoolId, isActive: true } } },
      },
      data: { endDate: now, status: 'EXPIRED' },
    });
  }

  // ── The term bill ──────────────────────────────────────────────────────────

  /**
   * What Bud adds to a term bill: SCHOOL mode bills the counted students at the Bud rate (part
   * terms pro rata, like the plan); FEES mode bills the lines the school collected itself and
   * hasn't passed on yet.
   */
  async forBill(schoolId: string, period: Pick<BillingPeriod, 'multiplier'>, students: number, fraction = 1): Promise<BudOnBill | null> {
    const policy = await this.prisma.financePolicy.findUnique({ where: { schoolId }, select: { budBundleMode: true } });
    let school: BudOnBill['school'] = null;
    if (policy?.budBundleMode === 'SCHOOL' && students > 0) {
      const rate = await this.rate(schoolId, period.multiplier);
      if (rate) school = { students, rate, amount: round2(rate * students * fraction) };
    }
    const owed = await this.prisma.budLineCharge.findMany({
      where: { schoolId, paidAt: { not: null }, owed: { gt: 0 }, billId: null },
      select: { id: true, owed: true },
    });
    const collected = owed.length ? { lines: owed.length, amount: round2(owed.reduce((s, o) => s + Number(o.owed), 0)), ids: owed.map((o) => o.id) } : null;
    const amount = round2((school?.amount ?? 0) + (collected?.amount ?? 0));
    return amount > 0 ? { amount, school, collected } : null;
  }

  /** The collected lines a bill charged; a voided or waived bill hands them back. */
  async markCollectedBilled(ids: string[], billId: string) {
    if (ids.length) await this.prisma.budLineCharge.updateMany({ where: { id: { in: ids }, billId: null }, data: { billId } });
  }

  async releaseCollected(billId: string) {
    await this.prisma.budLineCharge.updateMany({ where: { billId }, data: { billId: null } });
  }

  // ── The fee-plan line ──────────────────────────────────────────────────────

  /** What a fee-plan bill run adds: null unless FEES mode is on for this plan's term run. */
  async lineForRun(schoolId: string, pocketId: string | null, period: BillingPeriod | null, studentIds: string[]): Promise<BudLineForRun | null> {
    if (!pocketId || !period) return null;
    const policy = await this.prisma.financePolicy.findUnique({ where: { schoolId }, select: { budBundleMode: true, budLinePocketId: true } });
    if (policy?.budBundleMode !== 'FEES' || policy.budLinePocketId !== pocketId) return null;
    if (!(await this.canBuy(schoolId))) return null;
    const rate = await this.rate(schoolId, period.multiplier);
    if (rate == null) return null;
    const category = await this.ensureCategory(schoolId);
    const have = studentIds.length
      ? await this.prisma.budLineCharge.findMany({ where: { schoolId, periodKey: period.periodKey, studentId: { in: studentIds } }, select: { studentId: true } })
      : [];
    return { categoryId: category.id, label: category.name, periodKey: period.periodKey, amount: rate, until: period.end, alreadyHave: new Set(have.map((h) => h.studentId)) };
  }

  /**
   * After a payment is allocated: Bud lines it reached record what came online, and a line now
   * fully paid switches Bud on for the student and notes what the school collected itself.
   */
  async onAllocated(
    tx: Prisma.TransactionClient,
    schoolId: string,
    studentId: string,
    budTakes: Array<{ lineId: string; kobo: number }>,
    onlineKobo: number,
  ) {
    if (!budTakes.length) return;
    const charges = await tx.budLineCharge.findMany({ where: { invoiceLineId: { in: budTakes.map((t) => t.lineId) } } });
    if (!charges.length) return;
    const lines = await tx.invoiceLine.findMany({ where: { id: { in: charges.map((c) => c.invoiceLineId) } }, select: { id: true, amount: true, amountPaid: true } });
    const lineOf = new Map(lines.map((l) => [l.id, l]));
    const periods = await this.periods(schoolId);
    let online = onlineKobo;
    const now = new Date();
    for (const c of charges) {
      const take = budTakes.filter((t) => t.lineId === c.invoiceLineId).reduce((s, t) => s + t.kobo, 0);
      const viaSplit = Math.min(online, take);
      online -= viaSplit;
      const paidOnline = round2(Number(c.paidOnline) + viaSplit / 100);
      const line = lineOf.get(c.invoiceLineId);
      const full = !!line && Number(line.amountPaid) + 0.001 >= Number(line.amount);
      const settle = full && !c.paidAt;
      await tx.budLineCharge.update({
        where: { id: c.id },
        data: { paidOnline, ...(settle ? { paidAt: now, owed: Math.max(0, round2(Number(c.amount) - paidOnline)) } : {}) },
      });
      if (settle) {
        const period = periods.find((p) => p.periodKey === c.periodKey);
        const until = period?.end ?? new Date(now.getTime() + 120 * 86_400_000);
        if (until > now) await this.activate(tx, schoolId, [studentId], until);
      }
    }
  }

  /** A voided bill gives its Bud line back, so a new bill this term can carry it. Paid lines stay. */
  async releaseForInvoice(tx: Prisma.TransactionClient, invoiceId: string) {
    const lines = await tx.invoiceLine.findMany({ where: { invoiceId, isBudLine: true }, select: { id: true } });
    if (lines.length) await tx.budLineCharge.deleteMany({ where: { invoiceLineId: { in: lines.map((l) => l.id) }, paidAt: null } });
  }

  // ── Daily ──────────────────────────────────────────────────────────────────

  async runDaily(now = new Date()) {
    const schools = await this.prisma.financePolicy.findMany({ where: { budBundleMode: 'SCHOOL' }, select: { schoolId: true } });
    let on = 0;
    for (const s of schools) {
      try {
        on += await this.syncSchool(s.schoolId, now);
        await this.endLeavers(s.schoolId, now);
      } catch (e) {
        this.logger.error(`Bud school sync failed for ${s.schoolId}: ${(e as Error).message}`);
      }
    }
    return on;
  }
}
