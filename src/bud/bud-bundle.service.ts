import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { BudPlan, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { buildBillingPeriods, BillingPeriod, SectionType } from '../payments/term-billing/term-periods';
import { countDelayMs } from '../payments/term-billing/term-billing.config';

export const BUD_LINE_KEY = 'BUD_LINE';
export const BUD_LINE_DEFAULT_LABEL = 'Bud AI study plan';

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

/** What Bud adds to one term bill: Bud lines the school collected itself (bank, cash), passed on to Schoolbud. */
export interface BudOnBill {
  amount: number;
  collected: { lines: number; amount: number; ids: string[] } | null;
}

type Db = PrismaService | Prisma.TransactionClient;
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The Bud AI plan in school fees (pricing plan phases 6 and 6b). A per-term fee plan with
 * "Include Bud AI plan for students" on carries a Bud line on every bill; a student's Bud switches
 * on once their line is paid, until the term ends. All Bud money is Schoolbud's: paid online it
 * reaches us in the Paystack split; paid to the school (bank, cash), it goes on the school's next
 * term bill, so the school needs a plan billed per student per term. Students can always buy Bud
 * themselves instead.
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

  /** The fee-plan price and who has Bud through fees, for the fee plan screens and the Bud list. */
  async settings(schoolId: string) {
    const [rate, canBuy, pockets, active, individual] = await Promise.all([
      this.rate(schoolId),
      this.canBuy(schoolId),
      this.prisma.feePocket.findMany({ where: { schoolId, includesBud: true, status: 'ACTIVE' }, select: { id: true, name: true } }),
      this.prisma.budSubscription.count({ where: { schoolId, status: 'ACTIVE', endDate: { gt: new Date() }, plan: { forSchools: true } } }),
      this.prisma.budPlan.findFirst({ where: { slug: 'bud-termly', isActive: true }, select: { priceKobo: true } }),
    ]);
    return {
      rate,
      /** What a student pays alone for a term, for comparison */
      individualRate: individual ? individual.priceKobo / 100 : null,
      canBuy,
      feePlans: pockets,
      studentsWithBud: active,
    };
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
        description: 'The Bud AI study plan, per student per term. Paying it switches Bud on for the student.',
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

  /** What Bud adds to a term bill: the Bud lines the school collected itself and hasn't passed on yet. */
  async forBill(schoolId: string): Promise<BudOnBill | null> {
    const free = await this.unbilledWhere(schoolId);
    const owed = await this.prisma.budLineCharge.findMany({
      where: { schoolId, paidAt: { not: null }, owed: { gt: 0 }, ...free },
      select: { id: true, owed: true },
    });
    if (!owed.length) return null;
    const amount = round2(owed.reduce((s, o) => s + Number(o.owed), 0));
    return amount > 0 ? { amount, collected: { lines: owed.length, amount, ids: owed.map((o) => o.id) } } : null;
  }

  /** The collected lines a bill charged. */
  async markCollectedBilled(ids: string[], billId: string) {
    if (ids.length) await this.prisma.budLineCharge.updateMany({ where: { id: { in: ids }, ...(await this.unbilledWhere(undefined, ids)) }, data: { billId } });
  }

  /**
   * Collected lines not on a live bill: never billed, or on a bill that was voided (for example by
   * the move to Free). A voided bill keeps its link so a late payment that restores it still covers
   * them; the next bill takes them over, and once a newer bill exists the old one can't be restored.
   */
  private async unbilledWhere(schoolId?: string, ids?: string[]): Promise<Prisma.BudLineChargeWhereInput> {
    const linked = await this.prisma.budLineCharge.findMany({
      where: { ...(schoolId ? { schoolId } : {}), ...(ids ? { id: { in: ids } } : {}), billId: { not: null } },
      select: { billId: true },
      distinct: ['billId'],
    });
    const billIds = linked.map((l) => l.billId!);
    const voided = billIds.length
      ? (await this.prisma.schoolTermBill.findMany({ where: { id: { in: billIds }, status: 'VOID' }, select: { id: true } })).map((b) => b.id)
      : [];
    return voided.length ? { OR: [{ billId: null }, { billId: { in: voided } }] } : { billId: null };
  }

  async releaseCollected(billId: string) {
    await this.prisma.budLineCharge.updateMany({ where: { billId }, data: { billId: null } });
  }

  // ── The fee-plan line ──────────────────────────────────────────────────────

  /** What a fee-plan bill run adds: null unless the plan includes the Bud AI plan. */
  async lineForRun(schoolId: string, pocketId: string | null, period: BillingPeriod | null, studentIds: string[]): Promise<BudLineForRun | null> {
    if (!pocketId || !period) return null;
    const pocket = await this.prisma.feePocket.findFirst({ where: { id: pocketId, schoolId }, select: { includesBud: true } });
    if (!pocket?.includesBud) return null;
    if (!(await this.canBuy(schoolId))) return null;
    const rate = await this.rate(schoolId, period.multiplier);
    if (rate == null) return null;
    const category = await this.ensureCategory(schoolId);
    // Billed already this term, or covered all term by a plan the student bought themselves: no line.
    const [have, own] = studentIds.length
      ? await Promise.all([
          this.prisma.budLineCharge.findMany({ where: { schoolId, periodKey: period.periodKey, studentId: { in: studentIds } }, select: { studentId: true } }),
          this.prisma.budSubscription.findMany({
            where: { studentId: { in: studentIds }, status: 'ACTIVE', endDate: { gte: period.end }, plan: { forSchools: false } },
            select: { studentId: true },
          }),
        ])
      : [[], []];
    return {
      categoryId: category.id,
      label: category.name,
      periodKey: period.periodKey,
      amount: rate,
      until: period.end,
      alreadyHave: new Set([...have, ...own].map((h) => h.studentId)),
    };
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

  /**
   * A payment was reversed or refunded: Bud lines on these bills that are no longer fully paid
   * switch Bud off again, unless the school's term bill already charged it for that line (then
   * Schoolbud has been paid and Bud stays on). `onlineKobo` is what the payment had sent Schoolbud
   * for Bud lines in the split, now refunded.
   */
  async onReversed(tx: Prisma.TransactionClient, schoolId: string, studentId: string, invoiceIds: string[], onlineKobo = 0) {
    if (!invoiceIds.length) return;
    const lines = await tx.invoiceLine.findMany({ where: { invoiceId: { in: invoiceIds }, isBudLine: true }, select: { id: true, amount: true, amountPaid: true } });
    if (!lines.length) return;
    const charges = await tx.budLineCharge.findMany({ where: { invoiceLineId: { in: lines.map((l) => l.id) } } });
    const lineOf = new Map(lines.map((l) => [l.id, l]));
    let online = onlineKobo;
    let switchOff = false;
    for (const c of charges) {
      const back = Math.min(online, Math.round(Number(c.paidOnline) * 100));
      online -= back;
      const paidOnline = round2(Number(c.paidOnline) - back / 100);
      const line = lineOf.get(c.invoiceLineId)!;
      const stillPaid = Number(line.amountPaid) + 0.001 >= Number(line.amount);
      if (stillPaid || !c.paidAt || c.billId) {
        if (back) await tx.budLineCharge.update({ where: { id: c.id }, data: { paidOnline } });
        continue;
      }
      await tx.budLineCharge.update({ where: { id: c.id }, data: { paidOnline, paidAt: null, owed: 0 } });
      switchOff = true;
    }
    if (!switchOff) return;
    const now = new Date();
    await tx.budSubscription.updateMany({
      where: { studentId, schoolId, endDate: { gt: now }, plan: { forSchools: true } },
      data: { endDate: now, status: 'EXPIRED' },
    });
  }

  /** A voided bill gives its Bud line back, so a new bill this term can carry it. Paid lines stay. */
  async releaseForInvoice(tx: Prisma.TransactionClient, invoiceId: string) {
    const lines = await tx.invoiceLine.findMany({ where: { invoiceId, isBudLine: true }, select: { id: true } });
    if (lines.length) await tx.budLineCharge.deleteMany({ where: { invoiceLineId: { in: lines.map((l) => l.id) }, paidAt: null } });
  }

  // ── Daily ──────────────────────────────────────────────────────────────────

  // ── Tracking ───────────────────────────────────────────────────────────────

  /** Who has been billed the Bud AI plan in fees this term, who paid, and whether Bud is on. */
  async studentList(schoolId: string, periodKey?: string) {
    const [periods, keys] = await Promise.all([
      this.periods(schoolId),
      this.prisma.budLineCharge.findMany({ where: { schoolId }, select: { periodKey: true }, distinct: ['periodKey'] }),
    ]);
    const billed = periods.filter((p) => keys.some((k) => k.periodKey === p.periodKey)).sort((a, b) => b.start.getTime() - a.start.getTime());
    const key = periodKey && billed.some((p) => p.periodKey === periodKey) ? periodKey : billed[0]?.periodKey;
    const empty = { periods: billed.map((p) => ({ key: p.periodKey, label: p.label })), periodKey: key ?? null, totals: null, rows: [] as unknown[] };
    if (!key) return empty;
    const lines = await this.prisma.budLineCharge.findMany({ where: { schoolId, periodKey: key }, orderBy: { createdAt: 'asc' } });
    const ids = lines.map((l) => l.studentId);
    const now = new Date();
    const [students, subs] = await Promise.all([
      this.prisma.student.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } }),
      this.prisma.budSubscription.findMany({
        where: { studentId: { in: ids } },
        select: { studentId: true, status: true, endDate: true, aiCredits: true, aiCreditsUsed: true, schoolId: true },
      }),
    ]);
    const nameOf = new Map(students.map((st) => [st.id, `${st.firstName} ${st.lastName}`.trim()]));
    const subOf = new Map(subs.map((x) => [x.studentId, x]));
    const rows = lines
      .map((l) => {
        const sub = subOf.get(l.studentId);
        const on = !!sub && sub.status === 'ACTIVE' && !!sub.endDate && sub.endDate > now;
        const online = Number(l.paidOnline);
        const owed = Number(l.owed);
        return {
          studentId: l.studentId,
          name: nameOf.get(l.studentId) ?? 'Student',
          amount: Number(l.amount),
          paid: !!l.paidAt,
          paidAt: l.paidAt,
          /** Where the money went: straight to Schoolbud online, or to the school (passed on in its term bill) */
          paidTo: !l.paidAt ? null : online > 0 && owed > 0 ? 'BOTH' : online > 0 ? 'SCHOOLBUD' : 'SCHOOL',
          passedOn: !!l.billId,
          budOn: on,
          usagePercent: on && sub!.aiCredits > 0 ? Math.min(100, Math.round((sub!.aiCreditsUsed / sub!.aiCredits) * 100)) : null,
        };
      })
      .sort((a, b) => Number(a.paid) - Number(b.paid) || a.name.localeCompare(b.name));
    const paid = lines.filter((l) => l.paidAt);
    return {
      ...empty,
      periodKey: key,
      totals: {
        lines: lines.length,
        paid: paid.length,
        billedAmount: round2(lines.reduce((t, l) => t + Number(l.amount), 0)),
        paidOnline: round2(paid.reduce((t, l) => t + Number(l.paidOnline), 0)),
        /** Collected by the school: on its next term bill, or already passed on */
        owedBySchool: round2(paid.filter((l) => !l.billId).reduce((t, l) => t + Number(l.owed), 0)),
        passedOn: round2(paid.filter((l) => l.billId).reduce((t, l) => t + Number(l.owed), 0)),
      },
      rows,
    };
  }

  /**
   * Super admin: Bud money against what Bud cost us in AI, by month and by school. Revenue counts
   * students' own payments and boosts, and fee-plan Bud lines once paid. Costs are approximate.
   */
  async report(months = 6, ngnPerUsd = 1550) {
    const from = new Date();
    from.setUTCDate(1);
    from.setUTCHours(0, 0, 0, 0);
    from.setUTCMonth(from.getUTCMonth() - (months - 1));
    const [payments, lines, usage] = await Promise.all([
      this.prisma.budPayment.findMany({ where: { status: 'SUCCESS', updatedAt: { gte: from } }, select: { amountKobo: true, updatedAt: true, metadata: true } }),
      this.prisma.budLineCharge.findMany({ where: { paidAt: { gte: from } }, select: { schoolId: true, amount: true, paidAt: true } }),
      this.prisma.budUsage.groupBy({ by: ['schoolId'], where: { createdAt: { gte: from } }, _sum: { costMicroUsd: true, budTokens: true }, _count: { _all: true } }),
    ]);
    const monthKey = (d: Date) => d.toISOString().slice(0, 7);
    const byMonth = new Map<string, { month: string; students: number; boosts: number; fees: number; cost: number }>();
    for (let i = 0; i < months; i++) {
      const d = new Date(from);
      d.setUTCMonth(from.getUTCMonth() + i);
      byMonth.set(monthKey(d), { month: monthKey(d), students: 0, boosts: 0, fees: 0, cost: 0 });
    }
    for (const p of payments) {
      const m = byMonth.get(monthKey(p.updatedAt));
      if (!m) continue;
      if ((p.metadata as { kind?: string } | null)?.kind === 'BOOST') m.boosts += p.amountKobo / 100;
      else m.students += p.amountKobo / 100;
    }
    for (const l of lines) {
      const m = byMonth.get(monthKey(l.paidAt!));
      if (m) m.fees += Number(l.amount);
    }
    // AI cost per month in one round trip.
    const costRows = await this.prisma.$queryRaw<Array<{ month: string; cost: bigint }>>`
      SELECT to_char(date_trunc('month', "createdAt"), 'YYYY-MM') AS month, SUM("costMicroUsd")::bigint AS cost
      FROM "BudUsage" WHERE "createdAt" >= ${from} GROUP BY 1`;
    for (const r of costRows) {
      const m = byMonth.get(r.month);
      if (m) m.cost = round2((Number(r.cost) / 1_000_000) * ngnPerUsd);
    }
    const monthsOut = [...byMonth.values()].map((m) => {
      const revenue = round2(m.students + m.boosts + m.fees);
      return { ...m, revenue, margin: revenue > 0 ? Math.round(((revenue - m.cost) / revenue) * 100) : null };
    });
    const feeBySchool = new Map<string, number>();
    for (const l of lines) feeBySchool.set(l.schoolId, (feeBySchool.get(l.schoolId) ?? 0) + Number(l.amount));
    const schoolIds = [...new Set([...feeBySchool.keys(), ...usage.map((u) => u.schoolId).filter((x): x is string => !!x)])];
    const names = await this.prisma.school.findMany({ where: { id: { in: schoolIds } }, select: { id: true, name: true } });
    const nameOf = new Map(names.map((n) => [n.id, n.name]));
    const schools = schoolIds
      .map((id) => {
        const u = usage.find((x) => x.schoolId === id);
        const cost = round2(((u?._sum.costMicroUsd ?? 0) / 1_000_000) * ngnPerUsd);
        return { schoolId: id, name: nameOf.get(id) ?? 'School', feeRevenue: round2(feeBySchool.get(id) ?? 0), replies: u?._count._all ?? 0, cost };
      })
      .sort((a, b) => b.feeRevenue - a.feeRevenue || b.cost - a.cost)
      .slice(0, 50);
    const total = monthsOut.reduce((t, m) => ({ revenue: t.revenue + m.revenue, cost: t.cost + m.cost }), { revenue: 0, cost: 0 });
    return {
      from,
      ngnPerUsd,
      months: monthsOut,
      schools,
      total: { revenue: round2(total.revenue), cost: round2(total.cost), margin: total.revenue > 0 ? Math.round(((total.revenue - total.cost) / total.revenue) * 100) : null },
    };
  }

  /** Students who left a school lose the Bud it sold them through fees. */
  async runDaily(now = new Date()) {
    const schools = await this.prisma.budSubscription.findMany({
      where: { endDate: { gt: now }, schoolId: { not: null }, plan: { forSchools: true } },
      select: { schoolId: true },
      distinct: ['schoolId'],
    });
    for (const s of schools) {
      await this.endLeavers(s.schoolId!, now).catch((e) => this.logger.error(`Bud leavers for ${s.schoolId} failed: ${(e as Error).message}`));
    }
    return schools.length;
  }
}
