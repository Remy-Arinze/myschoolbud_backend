import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma, SchoolTermBill, Subscription, SubscriptionTier, TermBillKind } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { PlanPricingService } from '../../subscriptions/pricing/plan-pricing.service';
import { SubscriptionsService } from '../../subscriptions/subscriptions.service';
import { SubscriptionBillingService } from '../../subscriptions/subscription-billing.service';
import { SubscriptionAuditService } from '../../subscriptions/subscription-audit.service';
import { SubscriptionTier as SubTierDto } from '../../subscriptions/dto/subscription.dto';
import { NotificationService } from '../../notification/notification.service';
import { EmailService } from '../../email/email.service';
import {
  BillingPeriod,
  buildBillingPeriods,
  nextPeriod,
  remainingFraction,
  runningPeriod,
  SectionType,
} from './term-periods';
import {
  chargeRetryGapMs,
  countDelayMs,
  COUNT_DROP_ALERT,
  dueAfterMs,
  dueReminderLeadMs,
  MAX_CHARGE_ATTEMPTS,
  safetyNetMs,
} from './term-billing.config';
import { SCHOOLBUD_LINE_CREDIT_EVENT } from '../../bursary/schoolbud-line/schoolbud-line.service';
import { billMoney, BillMoney, flatTermEquivalent, trueUp, yearUpfront } from './term-bill-math';
import { BudBundleService, BudOnBill } from '../../bud/bud-bundle.service';

export const TERM_BILL_PAYSTACK_EVENT = 'paystack.term-bill';
export const TERM_BILL_REF_PREFIX = 'msb_term_';

const PAID_TIERS: SubscriptionTier[] = ['CORE', 'PRO', 'PRO_PLUS', 'CUSTOM'];
const TIER_ORDER: Record<string, number> = { FREE: 0, CORE: 1, PRO: 2, PRO_PLUS: 3, CUSTOM: 4 };
/** A running term with less than this share left is not billed when a school starts or moves: the next term is. */
const TAIL_SHARE = 0.15;
/** Paystack's smallest charge; anything under it is settled as nothing to pay. */
const MIN_CHARGE = 100;

const EMPTY_CARD = {
  cardAuthorizationCode: null,
  cardEmail: null,
  cardLast4: null,
  cardBrand: null,
  cardBank: null,
  cardExpMonth: null,
  cardExpYear: null,
  cardSavedAt: null,
};

export interface SectionCount {
  schoolType: SectionType;
  students: number;
}

interface IssueOptions {
  now: Date;
  kind?: TermBillKind;
  tier?: SubscriptionTier;
  /** Part of the term still to come (a mid-term start); 1 = the whole term */
  fraction?: number;
  /** The first term after leaving a monthly plan never costs more than this */
  cap?: number | null;
  /** Paying it moves the school onto term billing (it is on Free or a monthly plan) */
  startsTermBilling?: boolean;
  /** Set the paid-through date to the due date even if that is later (moving from monthly) */
  extendToDue?: boolean;
  reason: 'COUNT_DAY' | 'START' | 'MOVE_FROM_MONTHLY' | 'NO_TERM' | 'UPGRADE';
  actorUserId?: string | null;
}

const naira = (n: number) =>
  `₦${n.toLocaleString('en-NG', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
/** The second notice about the move to term billing goes out this long before the paid period ends. */
const MOVE_NOTICE_LEAD_MS = 7 * 86_400_000;
const day = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });
const tierName = (t: string) => (t === 'PRO_PLUS' ? 'Enterprise' : t === 'CORE' ? 'Core' : t === 'PRO' ? 'Pro' : t === 'FREE' ? 'Free' : 'Custom');

/**
 * Per-student, per-term billing (pricing plan phase 2).
 *
 * Paid-through (`Subscription.endDate`) stays the one thing the rest of billing reads, so grace,
 * reminders, the admin-action lock and the AI switch keep working unchanged:
 * - a bill issued while the school is paid up pulls it back to the bill's due date;
 * - paying moves it to the later of the due date and the term's end + 120 days.
 */
@Injectable()
export class TermBillingService {
  private readonly logger = new Logger(TermBillingService.name);
  private readonly secretKey: string | null;
  private readonly baseUrl = 'https://api.paystack.co';

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly pricing: PlanPricingService,
    private readonly subscriptions: SubscriptionsService,
    private readonly billing: SubscriptionBillingService,
    private readonly audit: SubscriptionAuditService,
    private readonly notifications: NotificationService,
    private readonly email: EmailService,
    private readonly budBundle: BudBundleService,
  ) {
    this.secretKey = this.config.get<string>('PAYSTACK_SECRET_KEY') || null;
  }

  // ── Calendar and counting ──────────────────────────────────────────────────

  async periodsForSchool(schoolId: string): Promise<BillingPeriod[]> {
    const terms = await this.prisma.term.findMany({
      where: { academicSession: { schoolId } },
      select: {
        id: true,
        number: true,
        name: true,
        startDate: true,
        endDate: true,
        status: true,
        academicSession: { select: { name: true, schoolType: true } },
      },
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

  private sectionWhere(period: Pick<BillingPeriod, 'sections' | 'isSemester'> | null): Prisma.EnrollmentWhereInput {
    if (!period) return {};
    const typed = period.sections.filter((s): s is Exclude<SectionType, null> => !!s);
    const or: Prisma.EnrollmentWhereInput[] = [];
    if (typed.length) or.push({ term: { academicSession: { schoolType: { in: typed } } } });
    if (period.sections.includes(null)) or.push({ term: { academicSession: { schoolType: null } } });
    if (!period.isSemester) or.push({ termId: null });
    return { OR: or };
  }

  /** Students a bill counts: active, unlocked enrolments in the period's sections. */
  async countForPeriod(schoolId: string, period: BillingPeriod | null): Promise<{ total: number; sections: SectionCount[] }> {
    const rows = await this.prisma.enrollment.findMany({
      where: { schoolId, isActive: true, billingLocked: false, ...this.sectionWhere(period) },
      select: { studentId: true, term: { select: { academicSession: { select: { schoolType: true } } } } },
      distinct: ['studentId'],
    });
    const by = new Map<string, number>();
    for (const r of rows) {
      const k = r.term?.academicSession.schoolType ?? 'UNTYPED';
      by.set(k, (by.get(k) ?? 0) + 1);
    }
    // A student whose family paid the Schoolbud line this term is always counted (a late joiner,
    // or one who left), so the line never collects money we don't bill.
    const paidLine = period ? await this.paidLineStudentsNotIn(schoolId, period.periodKey, new Set(rows.map((r) => r.studentId))) : 0;
    if (paidLine) by.set('UNTYPED', (by.get('UNTYPED') ?? 0) + paidLine);
    return {
      total: rows.length + paidLine,
      sections: [...by].map(([k, n]) => ({ schoolType: k === 'UNTYPED' ? null : (k as SectionType), students: n })),
    };
  }

  private async paidLineStudentsNotIn(schoolId: string, periodKey: string, counted: Set<string>): Promise<number> {
    const charges = await this.prisma.schoolbudLineCharge.findMany({ where: { schoolId, periodKey }, select: { studentId: true, invoiceLineId: true } });
    const extra = charges.filter((c) => !counted.has(c.studentId));
    if (!extra.length) return 0;
    const paid = await this.prisma.invoiceLine.count({ where: { id: { in: extra.map((c) => c.invoiceLineId) }, amountPaid: { gt: 0 } } });
    return paid;
  }

  // ── Schoolbud line credits ─────────────────────────────────────────────────

  /** Families' online line payments not yet taken off a bill (waived or void bills give theirs back). */
  async lineCreditAvailable(schoolId: string, excludeBillId?: string): Promise<number> {
    const [credits, used] = await Promise.all([
      this.prisma.schoolbudLineCredit.aggregate({ where: { schoolId, reversedAt: null }, _sum: { amount: true } }),
      this.prisma.schoolTermBill.aggregate({
        where: { schoolId, status: { in: ['OPEN', 'PAID', 'COVERED'] }, ...(excludeBillId ? { id: { not: excludeBillId } } : {}) },
        _sum: { credit: true },
      }),
    ]);
    return Math.max(0, Math.round((Number(credits._sum.amount ?? 0) - Number(used._sum.credit ?? 0)) * 100) / 100);
  }

  /** New line money takes the open bills down; a bill it fully covers is settled ("Covered by fees"). */
  @OnEvent(SCHOOLBUD_LINE_CREDIT_EVENT, { async: true })
  async onLineCredit(payload: { schoolId: string }) {
    await this.applyLineCredits(payload.schoolId).catch((e) => this.logger.error(`Line credit for ${payload.schoolId} failed: ${(e as Error).message}`));
  }

  async applyLineCredits(schoolId: string, now = new Date()): Promise<number> {
    let avail = await this.lineCreditAvailable(schoolId);
    if (avail <= 0) return 0;
    const open = await this.prisma.schoolTermBill.findMany({ where: { schoolId, status: 'OPEN' }, orderBy: { createdAt: 'asc' } });
    let applied = 0;
    for (const bill of open) {
      if (avail <= 0) break;
      // A checkout in progress was priced on the current amount: leave it until it settles or lapses.
      const inFlight = await this.prisma.subscriptionPayment.count({
        where: { status: 'PENDING', type: 'TERM_BILL', createdAt: { gt: new Date(now.getTime() - 30 * 60_000) }, metadata: { path: ['billId'], equals: bill.id } },
      });
      if (inFlight) continue;
      const due = Number(bill.amountDue);
      const take = Math.min(avail, due);
      if (take <= 0) continue;
      const left = Math.round((due - take) * 100) / 100;
      const covered = left < MIN_CHARGE;
      const updated = await this.prisma.schoolTermBill.update({
        where: { id: bill.id },
        data: {
          credit: { increment: take },
          amountDue: left,
          ...(covered ? { status: 'PAID', paidAt: now, paidVia: 'FEES', amountPaid: 0 } : {}),
        },
      });
      avail -= take;
      applied += take;
      if (covered) await this.applyPaid(updated, { via: 'FEES', now });
      await this.audit.logChange({ schoolId, action: 'TERM_BILL_LINE_CREDIT', payload: { billId: bill.id, credit: take, amountDue: left, covered } });
    }
    return applied;
  }

  /** Students who left the period's sections in the 7 days before count day (still no active place). */
  private async recentLeavers(schoolId: string, period: BillingPeriod): Promise<number> {
    const since = new Date(period.countDay.getTime() - 7 * 86_400_000);
    const left = await this.prisma.enrollment.findMany({
      where: {
        schoolId,
        updatedAt: { gte: since, lte: period.countDay },
        OR: [{ isActive: false }, { billingLocked: true }],
        ...this.sectionWhere(period),
        student: { enrollments: { none: { schoolId, isActive: true, billingLocked: false } } },
      },
      select: { studentId: true },
      distinct: ['studentId'],
    });
    return left.length;
  }

  // ── Issuing ────────────────────────────────────────────────────────────────

  private async termTotal(schoolId: string, tier: SubscriptionTier, students: number) {
    return this.pricing.quoteForSchool(schoolId, tier, students);
  }

  /** Creates the bill and applies what it does to the plan. Idempotent per (school, period, kind). */
  async issueBill(sub: Subscription, period: BillingPeriod | null, o: IssueOptions): Promise<SchoolTermBill> {
    const kind = o.kind ?? (period ? TermBillKind.TERM : TermBillKind.HOLDING);
    const now = o.now;
    const periodKey = period?.periodKey ?? `hold:${now.toISOString().slice(0, 10)}`;
    const existing = await this.prisma.schoolTermBill.findUnique({
      where: { schoolId_periodKey_kind: { schoolId: sub.schoolId, periodKey, kind } },
    });
    if (existing && existing.status !== 'VOID' && !(existing.status === 'OPEN' && existing.startsTermBilling && o.startsTermBilling)) {
      return existing;
    }

    const pending = !o.tier && sub.pendingTier ? sub.pendingTier : null;
    const tier = o.tier ?? pending ?? sub.tier;
    const multiplier = period?.multiplier ?? 1;
    const fraction = o.fraction ?? 1;
    // Re-issuing a bill: Bud lines it charged are worked out again below
    if (existing) await this.budBundle.releaseCollected(existing.id);
    const count = await this.countForPeriod(sub.schoolId, period);
    const q = await this.termTotal(sub.schoolId, tier, count.total);

    // A whole-year payment already covers this term?
    let money: BillMoney;
    let status: 'OPEN' | 'PAID' | 'COVERED' = 'OPEN';
    let coveredByBillId: string | null = null;
    const breakdown: Record<string, unknown> = {
      reason: o.reason,
      termTotal: q.quote.total,
      quote: q.quote,
      pricePerStudent: q.pricePerStudent,
      termMinimum: q.termMinimum,
      multiplier,
      fraction,
    };
    const cover =
      period && kind === TermBillKind.TERM
        ? await this.prisma.schoolTermBill.findFirst({
            where: {
              schoolId: sub.schoolId,
              yearKey: period.yearKey,
              status: 'PAID',
              coversTerms: { gt: 1 },
              termNumber: { lt: period.termNumber },
            },
            orderBy: { termNumber: 'desc' },
          })
        : null;
    if (cover && cover.termNumber! + cover.coversTerms > period!.termNumber) {
      coveredByBillId = cover.id;
      const yearStudents = cover.yearStudents ?? cover.students;
      const atYear = await this.termTotal(sub.schoolId, tier, yearStudents);
      const up = trueUp({ students: count.total, yearStudents, totalNow: q.quote.total, totalAtYear: atYear.quote.total, multiplier });
      breakdown.coveredBy = { billId: cover.id, yearStudents };
      if (up) {
        money = up;
        breakdown.trueUp = true;
      } else {
        money = { subtotal: 0, discount: 0, amountDue: 0 };
        status = 'COVERED';
      }
    } else {
      money = billMoney({ termTotal: q.quote.total, multiplier, fraction, cap: o.cap });
      if (o.cap != null) breakdown.cap = o.cap;
    }
    // Bud lines the school collected itself (cash, transfer) since the last bill are passed on to
    // Schoolbud here; a whole-year payment doesn't cover them.
    let bud: BudOnBill | null = null;
    if (kind === TermBillKind.TERM && period) {
      bud = await this.budBundle.forBill(sub.schoolId).catch((e) => {
        this.logger.error(`Bud on the bill for ${sub.schoolId} failed: ${(e as Error).message}`);
        return null;
      });
      if (bud) {
        money = {
          ...money,
          subtotal: Math.round((money.subtotal + bud.amount) * 100) / 100,
          amountDue: Math.round((money.amountDue + bud.amount) * 100) / 100,
        };
        breakdown.bud = {
          amount: bud.amount,
          collected: bud.collected ? { lines: bud.collected.lines, amount: bud.collected.amount } : null,
        };
        if (status === 'COVERED') status = 'OPEN';
      }
    }
    // What families already paid Schoolbud through the fee line comes off.
    let credit = 0;
    let coveredByFees = false;
    if (status === 'OPEN' && money.amountDue > 0) {
      credit = Math.min(await this.lineCreditAvailable(sub.schoolId, existing?.id), money.amountDue);
      if (credit > 0) {
        money = { ...money, amountDue: Math.round((money.amountDue - credit) * 100) / 100 };
        breakdown.lineCredit = credit;
        coveredByFees = money.amountDue < MIN_CHARGE;
      }
    }
    if (status === 'OPEN' && money.amountDue < MIN_CHARGE) {
      if (money.amountDue > 0) breakdown.tooSmall = money.amountDue;
      status = 'PAID';
    }

    // Count-drop check on count day
    if (period && o.reason === 'COUNT_DAY') {
      const left = await this.recentLeavers(sub.schoolId, period);
      const before = count.total + left;
      if (left >= 5 && before > 0 && left / before > COUNT_DROP_ALERT) {
        breakdown.countDrop = { left, before };
        void this.alertCountDrop(sub.schoolId, period.label, left, before);
      }
    }

    const dueDate = new Date(now.getTime() + dueAfterMs());
    const data = {
      schoolId: sub.schoolId,
      subscriptionId: sub.id,
      kind,
      periodKey,
      yearKey: period?.yearKey ?? null,
      termNumber: period?.termNumber ?? null,
      termsPerYear: period?.termsPerYear ?? 3,
      label: period ? period.label : 'Plan without a school year (120 days)',
      tier,
      planId: q.planId,
      country: q.country,
      currency: q.currency,
      periodStart: period?.start ?? now,
      periodEnd: period?.end ?? new Date(now.getTime() + safetyNetMs()),
      countDay: now,
      students: count.total,
      sectionCounts: count.sections as unknown as Prisma.InputJsonValue,
      breakdown: breakdown as unknown as Prisma.InputJsonValue,
      subtotal: money.subtotal,
      discount: money.discount,
      credit,
      budAmount: bud?.amount ?? 0,
      amountDue: money.amountDue,
      aiCredits: Math.round(q.quote.aiCredits * multiplier * fraction),
      dueDate,
      status,
      startsTermBilling: !!o.startsTermBilling,
      coveredByBillId,
      paidAt: status === 'OPEN' ? null : now,
      paidVia: status === 'OPEN' ? null : status === 'COVERED' ? 'YEAR' : coveredByFees ? 'FEES' : 'NONE',
      actorUserId: o.actorUserId ?? null,
    };
    const bill = existing
      ? await this.prisma.schoolTermBill.update({ where: { id: existing.id }, data: { ...data, reminderSentAt: null, chargeFailures: 0, lastChargeAt: null } })
      : await this.prisma.schoolTermBill.create({ data });
    if (bud?.collected) await this.budBundle.markCollectedBilled(bud.collected.ids, bill.id);

    if (pending) {
      await this.prisma.subscription.update({ where: { id: sub.id }, data: { pendingTier: null } });
      if (!o.startsTermBilling) await this.switchTier(sub.schoolId, sub.id, tier);
    }

    if (!o.startsTermBilling) {
      if (bill.status === 'OPEN') {
        const current = sub.endDate;
        const endDate = o.extendToDue || !current || current > dueDate ? dueDate : current;
        await this.prisma.subscription.update({ where: { id: sub.id }, data: { endDate } });
      } else {
        await this.applyPaid(bill, { via: bill.paidVia ?? 'NONE', now });
      }
    }

    await this.audit.logChange({
      schoolId: sub.schoolId,
      action: 'TERM_BILL_ISSUED',
      actorUserId: o.actorUserId ?? undefined,
      payload: { billId: bill.id, periodKey, kind, students: count.total, amountDue: money.amountDue, status: bill.status, reason: o.reason },
    });
    if (!o.startsTermBilling) void this.noticeIssued(bill);
    this.logger.log(`Term bill ${bill.id} ${periodKey} ${kind} for ${sub.schoolId}: ${count.total} students, ${money.amountDue} ${bill.status}`);
    return bill;
  }

  /** Change the plan tier now (limits, AI tools) without touching payment state. */
  private async switchTier(schoolId: string, subscriptionId: string, tier: SubscriptionTier) {
    const { planId, ...limits } = await this.subscriptions.getPlanLimitCaps(schoolId, tier as unknown as SubTierDto);
    await this.prisma.subscription.update({
      where: { id: subscriptionId },
      data: { tier, ...(planId ? { planId } : {}), maxStudents: limits.maxStudents, maxTeachers: limits.maxTeachers, maxAdmins: limits.maxAdmins },
    });
    await this.subscriptions.syncToolAccessForTier(schoolId, subscriptionId, tier as unknown as SubTierDto);
  }

  // ── Paying ─────────────────────────────────────────────────────────────────

  /** What paying (or covering, or waiving) a bill does to the plan. */
  private async applyPaid(
    bill: SchoolTermBill,
    o: { via: string; now: Date; paystackData?: any; autoRenewChosen?: boolean; actorUserId?: string | null },
  ) {
    const sub = await this.prisma.subscription.findUniqueOrThrow({ where: { id: bill.subscriptionId } });
    const { planId, ...limits } = await this.subscriptions.getPlanLimitCaps(bill.schoolId, bill.tier as unknown as SubTierDto);

    let endDate: Date | undefined;
    if (bill.kind === TermBillKind.UPGRADE) endDate = undefined;
    else {
      const net = new Date(bill.periodEnd.getTime() + (bill.kind === TermBillKind.HOLDING ? 0 : safetyNetMs()));
      endDate = new Date(Math.max(bill.dueDate.getTime(), net.getTime()));
    }

    let aiCredits: number;
    let aiCreditsUsed: number | undefined = 0;
    if (limits.aiCredits === -1) aiCredits = -1;
    else if (bill.kind === TermBillKind.UPGRADE) {
      aiCredits = Math.max(0, sub.aiCredits) + bill.aiCredits;
      aiCreditsUsed = undefined;
    } else {
      const rollover = sub.tier !== 'FREE' && sub.aiCredits > 0 ? Math.max(0, sub.aiCredits - sub.aiCreditsUsed) : 0;
      aiCredits = bill.aiCredits + rollover;
    }

    const card = o.paystackData ? this.cardUpdate(o.autoRenewChosen, o.paystackData, sub) : {};
    await this.billing.onSuccessfulPaidRenewal(
      bill.schoolId,
      {
        tier: bill.tier,
        ...(planId ? { planId } : {}),
        ...(endDate ? { endDate } : {}),
        isActive: true,
        maxStudents: limits.maxStudents,
        maxTeachers: limits.maxTeachers,
        maxAdmins: limits.maxAdmins,
        aiCredits,
        ...(aiCreditsUsed === undefined ? {} : { aiCreditsUsed, lastCreditReset: o.now }),
        billingModel: 'PER_STUDENT_TERM',
        termBillingSince: sub.termBillingSince ?? o.now,
        lastAutoChargeAt: null,
        autoChargeFailures: 0,
        ...card,
      },
      o.actorUserId ?? undefined,
    );
    await this.subscriptions.syncToolAccessForTier(bill.schoolId, sub.id, bill.tier as unknown as SubTierDto);
  }

  /** Start a Paystack checkout for an open bill: this term, or the whole year (15% off). */
  async startPayment(
    schoolId: string,
    billId: string,
    o: { wholeYear?: boolean; autoRenew?: boolean; callbackUrl?: string; email: string; actorUserId?: string },
  ) {
    if (!this.secretKey) throw new BadRequestException('Payments are not set up on this server');
    const bill = await this.prisma.schoolTermBill.findFirst({ where: { id: billId, schoolId } });
    if (!bill) throw new NotFoundException('Bill not found');
    if (bill.status !== 'OPEN') throw new BadRequestException('This bill is already settled');

    const year = o.wholeYear ? this.yearOption(bill) : null;
    if (o.wholeYear && !year) throw new BadRequestException('This bill can only be paid for the term.');
    const amount = year ? year.amountDue : Number(bill.amountDue);
    if (amount < 100) throw new BadRequestException('Amounts under ₦100 are settled by the Schoolbud team.');

    const reference = `${TERM_BILL_REF_PREFIX}${schoolId.slice(-6)}_${Date.now()}_${Math.random().toString(36).slice(-4)}`;
    const autoRenew = o.autoRenew !== false;
    const metadata = {
      product: 'TERM_BILL',
      billId,
      schoolId,
      tier: bill.tier,
      wholeYear: !!year,
      terms: year?.terms ?? 1,
      autoRenew,
    };
    const res = await fetch(`${this.baseUrl}/transaction/initialize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: o.email,
        amount: Math.round(amount * 100),
        reference,
        currency: bill.currency,
        callback_url: o.callbackUrl || `${this.config.get('APP_URL')}/payment/callback`,
        metadata: {
          ...metadata,
          custom_fields: [
            { display_name: 'Bill', variable_name: 'bill', value: `${tierName(bill.tier)}, ${bill.label}` },
            { display_name: 'Students', variable_name: 'students', value: String(bill.students) },
          ],
        },
      }),
    }).catch((e) => {
      this.logger.error(`Paystack initialize failed: ${e}`);
      throw new BadRequestException('Could not reach the payment provider. Please try again.');
    });
    const data = await res.json();
    if (!data?.status) throw new BadRequestException(data?.message || 'Could not start the payment');

    await this.prisma.subscriptionPayment.create({
      data: {
        subscriptionId: bill.subscriptionId,
        amount,
        currency: bill.currency,
        status: 'PENDING',
        reference,
        type: 'TERM_BILL',
        provider: 'PAYSTACK',
        metadata,
      },
    });
    await this.audit.logChange({ schoolId, action: 'TERM_BILL_CHECKOUT', actorUserId: o.actorUserId, payload: { reference, ...metadata, amount } });
    return { reference, authorizationUrl: data.data.authorization_url as string, accessCode: data.data.access_code as string, amount };
  }

  /** Whole-year price for an open term bill, or null when the bill can't be paid that way. */
  yearOption(bill: SchoolTermBill): { terms: number; amountDue: number; subtotal: number; discount: number } | null {
    const b = (bill.breakdown ?? {}) as Record<string, any>;
    if (bill.kind !== TermBillKind.TERM || bill.termNumber == null || b.trueUp || Number(b.fraction ?? 1) < 1) return null;
    const terms = bill.termsPerYear - bill.termNumber + 1;
    if (terms < 2) return null;
    const m = yearUpfront({ termTotal: Number(b.termTotal ?? 0), multiplier: Number(b.multiplier ?? 1), terms });
    const capDiscount = Number(bill.discount); // a monthly-move cap applies to this term only
    const credit = Number(bill.credit); // families' line payments already on this bill
    const bud = Number(bill.budAmount); // Bud is billed term by term, so only this term's is added
    return {
      terms,
      subtotal: m.subtotal + bud,
      discount: m.discount + capDiscount,
      amountDue: Math.max(0, Math.round((m.amountDue + bud - capDiscount - credit) * 100) / 100),
    };
  }

  @OnEvent(TERM_BILL_PAYSTACK_EVENT)
  async onPaystackEvent(payload: { event: string; data: any }) {
    const reference = String(payload?.data?.reference || '');
    if (!reference.startsWith(TERM_BILL_REF_PREFIX)) return;
    if (payload.event === 'charge.failed') {
      await this.prisma.subscriptionPayment.updateMany({ where: { reference, status: 'PENDING' }, data: { status: 'FAILED' } });
      return;
    }
    // Never trust the event body alone: ask Paystack
    const tx = await this.verifyWithPaystack(reference);
    if (tx?.status === 'success') await this.handlePaid(reference, tx);
  }

  async verifyWithPaystack(reference: string): Promise<any | null> {
    if (!this.secretKey) return null;
    try {
      const res = await fetch(`${this.baseUrl}/transaction/verify/${encodeURIComponent(reference)}`, {
        headers: { Authorization: `Bearer ${this.secretKey}` },
      });
      const data = await res.json();
      return data?.status ? data.data : null;
    } catch (e) {
      this.logger.warn(`Paystack verify failed for ${reference}: ${e}`);
      return null;
    }
  }

  /** A confirmed Paystack payment for a bill. Safe to call twice. */
  async handlePaid(reference: string, tx: any, automatic = false): Promise<void> {
    if (await this.audit.isProcessed(reference)) return;
    const payment = await this.prisma.subscriptionPayment.findUnique({ where: { reference } });
    if (!payment || payment.status === 'SUCCESS') return;
    const meta = (payment.metadata ?? {}) as Record<string, any>;
    const paidKobo = Number(tx?.amount ?? 0);
    if (paidKobo + 1 < Math.round(Number(payment.amount) * 100)) {
      this.logger.error(`Term bill payment ${reference} short: ${paidKobo} kobo for ${payment.amount}`);
      return;
    }
    const now = new Date();
    await this.prisma.subscriptionPayment.update({ where: { reference }, data: { status: 'SUCCESS', paidAt: now } });

    let bill = await this.prisma.schoolTermBill.findUnique({ where: { id: String(meta.billId) } });
    if (!bill) {
      this.logger.error(`Term bill payment ${reference} has no bill`);
      return;
    }
    let restored = false;
    if (bill.status === 'VOID' && (await this.canRestoreAfterFree(bill, now))) {
      // Paid after the school was moved to Free for not paying it: the payment puts the plan back.
      bill = await this.prisma.schoolTermBill.update({
        where: { id: bill.id },
        data: { status: 'OPEN', note: `${bill.note ? `${bill.note}. ` : ''}Reopened: paid after the move to Free` },
      });
      restored = true;
    }
    if (bill.status !== 'OPEN') {
      // Settled another way meanwhile (bank transfer, waiver, a later plan): keep the money on record for a refund or credit
      await this.audit.logChange({ schoolId: bill.schoolId, action: 'TERM_BILL_PAID_TWICE', payload: { reference, billId: bill.id, billStatus: bill.status } });
      await this.audit.recordIdempotency(reference, 'PROCESSED', { billId: bill.id, duplicate: true });
      void this.noticePaidTwice(bill, Number(payment.amount), reference, tx?.customer?.email);
      return;
    }
    const wholeYear = !!meta.wholeYear && Number(meta.terms) > 1;
    const paid = await this.prisma.schoolTermBill.update({
      where: { id: bill.id },
      data: {
        status: 'PAID',
        paidAt: now,
        paidVia: automatic ? 'CARD' : 'PAYSTACK',
        paymentReference: reference,
        amountPaid: Number(payment.amount),
        ...(wholeYear ? { coversTerms: Number(meta.terms), yearStudents: bill.students } : {}),
      },
    });
    await this.applyPaid(paid, { via: paid.paidVia!, now, paystackData: tx, autoRenewChosen: meta.autoRenew !== false });
    await this.audit.recordIdempotency(reference, 'PROCESSED', { billId: bill.id, schoolId: bill.schoolId });
    await this.audit.logChange({ schoolId: bill.schoolId, action: 'TERM_BILL_PAID', payload: { billId: bill.id, reference, amount: Number(payment.amount), wholeYear, restoredFromFree: restored } });
    void this.noticePaid(paid, Number(payment.amount), tx?.customer?.email, wholeYear);
    if (restored) void this.alertSuperAdmins(bill.schoolId, 'Plan restored after a late payment', `paid ${naira(Number(payment.amount))} for ${bill.label} after being moved to Free; ${tierName(bill.tier)} is back on.`, 'TERM_BILL_RESTORED');
  }

  /**
   * A bill voided by the move to Free can be paid back to life while it still means something:
   * the school is still on Free, it was a term (or holding) bill whose period hasn't ended,
   * and no newer bill has been started since.
   */
  private async canRestoreAfterFree(bill: SchoolTermBill, now: Date) {
    if (!bill.note?.includes('Moved to Free')) return false;
    if (bill.kind === TermBillKind.UPGRADE || bill.periodEnd <= now) return false;
    const [sub, newer] = await Promise.all([
      this.prisma.subscription.findUnique({ where: { id: bill.subscriptionId }, select: { tier: true, pendingTier: true } }),
      this.prisma.schoolTermBill.count({ where: { schoolId: bill.schoolId, id: { not: bill.id }, status: { not: 'VOID' }, createdAt: { gt: bill.createdAt } } }),
    ]);
    return sub?.tier === 'FREE' && !sub.pendingTier && newer === 0;
  }

  /** Money arrived for a bill that no longer needs it: tell the school's payers and Schoolbud staff. */
  private async noticePaidTwice(bill: SchoolTermBill, amount: number, reference: string, payerEmail: string | null | undefined) {
    try {
      const sub = await this.prisma.subscription.findUnique({ where: { id: bill.subscriptionId } });
      const { schoolName, to } = await this.recipients(bill.schoolId, sub);
      const recipients = [...new Set([payerEmail, ...to].filter((x): x is string => !!x))];
      for (const email of recipients) {
        await this.email.sendBillingEmail({
          schoolId: bill.schoolId,
          schoolName,
          to: email,
          subject: `We received ${naira(amount)} for a bill that was already closed`,
          heading: 'Payment received for a closed bill',
          message:
            `Thank you. ${bill.label} was already settled or closed when this payment arrived, so it hasn't changed your plan. ` +
            'Our team will refund it or credit it to your next bill and will be in touch.',
          rows: [
            ['Amount', naira(amount)],
            ['Reference', reference],
          ],
          tone: 'info',
        });
      }
    } catch (e) {
      this.logger.warn(`Paid-twice notice failed: ${e}`);
    }
    await this.alertSuperAdmins(bill.schoolId, 'Payment on a closed bill', `paid ${naira(amount)} (${reference}) for ${bill.label}, which was ${bill.status.toLowerCase()}. Refund or credit it.`, 'TERM_BILL_PAID_TWICE');
  }

  private async alertSuperAdmins(schoolId: string, subtitle: string, what: string, kind: string, extra: Record<string, unknown> = {}) {
    try {
      const [school, admins] = await Promise.all([
        this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
        this.prisma.user.findMany({ where: { role: 'SUPER_ADMIN' }, select: { id: true } }),
      ]);
      await this.notifications.notifyUsers(admins.map((a) => a.id), {
        type: 'SUBSCRIPTION_BILLING_REMINDER',
        title: 'Term billing',
        subtitle,
        body: `${school?.name ?? 'A school'}${what.startsWith(':') ? '' : ' '}${what}`,
        link: `/dashboard/super-admin/schools/${schoolId}`,
        metadata: { kind, schoolId, ...extra },
      });
    } catch (e) {
      this.logger.warn(`Super admin alert failed: ${e}`);
    }
  }

  /** What a successful payment does to the saved card (same rules as plan checkout). */
  private cardUpdate(autoRenewChosen: boolean | undefined, paystackData: any, sub: { cardAuthorizationCode: string | null }) {
    if (autoRenewChosen === false) {
      if (sub.cardAuthorizationCode) void this.deactivateCard(sub.cardAuthorizationCode);
      return { autoRenew: false, isRecurring: false, ...EMPTY_CARD };
    }
    const auth = paystackData?.authorization;
    if (!auth?.reusable || !auth?.authorization_code || auth.channel !== 'card') return {};
    if (sub.cardAuthorizationCode && sub.cardAuthorizationCode !== auth.authorization_code) void this.deactivateCard(sub.cardAuthorizationCode);
    return {
      autoRenew: true,
      isRecurring: true,
      cardAuthorizationCode: auth.authorization_code as string,
      cardEmail: (paystackData?.customer?.email as string) ?? null,
      cardLast4: (auth.last4 as string) ?? null,
      cardBrand: auth.card_type ? String(auth.card_type).trim() : (auth.brand as string) ?? null,
      cardBank: (auth.bank as string) ?? null,
      cardExpMonth: (auth.exp_month as string) ?? null,
      cardExpYear: (auth.exp_year as string) ?? null,
      cardSavedAt: new Date(),
    };
  }

  private async deactivateCard(code: string) {
    if (!this.secretKey) return;
    await fetch(`${this.baseUrl}/customer/deactivate_authorization`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ authorization_code: code }),
    }).catch(() => undefined);
  }

  // ── Choosing a plan ────────────────────────────────────────────────────────

  /**
   * The school picks Core or Pro.
   * - From Free (or a monthly plan): a bill for the rest of the running term (or the next term,
   *   or 120 days when no school year is set up). The plan changes when it is paid.
   * - Up (Core → Pro) mid-term: a bill for the difference over what is left of the term.
   *   In the holidays the move is free and immediate; the next count bills the new plan.
   * - Down (Pro → Core): waits for the next term's bill. Choosing the current plan cancels that.
   */
  async choosePlan(schoolId: string, tier: SubscriptionTier, actorUserId: string, now = new Date()) {
    if (!['CORE', 'PRO'].includes(tier)) throw new BadRequestException('Choose Core or Pro. School groups get an Enterprise deal from our team.');
    const plan = await this.pricing.priceForSchool(schoolId, tier);
    if (!plan) throw new BadRequestException('That plan is not available in your country yet.');
    if (plan.pricingModel !== 'PER_STUDENT_TERM') throw new BadRequestException('That plan is still sold monthly. Term billing opens soon.');
    await this.subscriptions.getOrCreateSubscription(schoolId);
    const sub = await this.prisma.subscription.findUniqueOrThrow({ where: { schoolId } });
    const periods = await this.periodsForSchool(schoolId);
    const running = runningPeriod(periods, now);
    const onTerm = sub.billingModel === 'PER_STUDENT_TERM' && sub.tier !== 'FREE';

    // Still inside a monthly/yearly period already paid for: nothing to pay now. The school moves
    // to term billing when that period ends (moveFromMonthly), on the plan it picks here.
    if (!onTerm && sub.tier !== 'FREE' && sub.endDate && sub.endDate > now) {
      const pendingTier = tier === sub.tier ? null : tier;
      if (sub.pendingTier !== pendingTier) await this.prisma.subscription.update({ where: { id: sub.id }, data: { pendingTier } });
      return { action: 'MOVES' as const, on: sub.endDate.toISOString(), tier };
    }

    if (!onTerm) {
      const tail = running && remainingFraction(running, now) < TAIL_SHARE;
      const current = tail ? null : running;
      const target = current ?? nextPeriod(periods, now);
      const bill = await this.issueBill(sub, target, {
        now,
        tier,
        fraction: current ? remainingFraction(current, now) : 1,
        startsTermBilling: true,
        reason: target ? 'START' : 'NO_TERM',
        actorUserId,
      });
      return { action: 'PAY' as const, bill: await this.billView(bill) };
    }

    if (tier === sub.tier) {
      if (sub.pendingTier) await this.prisma.subscription.update({ where: { id: sub.id }, data: { pendingTier: null } });
      return { action: 'KEPT' as const };
    }
    if (TIER_ORDER[tier] < TIER_ORDER[sub.tier]) {
      await this.prisma.subscription.update({ where: { id: sub.id }, data: { pendingTier: tier } });
      await this.audit.logChange({ schoolId, action: 'TERM_PLAN_DOWN_SCHEDULED', actorUserId, payload: { from: sub.tier, to: tier } });
      return { action: 'SCHEDULED' as const };
    }

    // Up
    const open = await this.prisma.schoolTermBill.findFirst({ where: { schoolId, status: 'OPEN', kind: { in: ['TERM', 'HOLDING'] } }, orderBy: { createdAt: 'desc' } });
    if (open) {
      // Not paid yet: re-price that bill on the bigger plan; paying it switches the plan
      const b = (open.breakdown ?? {}) as Record<string, any>;
      const q = await this.termTotal(schoolId, tier, open.students);
      const m = billMoney({ termTotal: q.quote.total, multiplier: Number(b.multiplier ?? 1), fraction: Number(b.fraction ?? 1) });
      // Bud and what families already paid through the fee line carry over to the new price
      const budAmount = Number(open.budAmount);
      const updated = await this.prisma.schoolTermBill.update({
        where: { id: open.id },
        data: {
          tier,
          planId: q.planId,
          subtotal: m.subtotal + budAmount,
          discount: 0,
          amountDue: Math.max(0, Math.round((m.amountDue + budAmount - Number(open.credit)) * 100) / 100),
          aiCredits: Math.round(q.quote.aiCredits * Number(b.multiplier ?? 1) * Number(b.fraction ?? 1)),
          breakdown: { ...b, termTotal: q.quote.total, quote: q.quote, pricePerStudent: q.pricePerStudent, termMinimum: q.termMinimum, repricedFrom: open.tier } as unknown as Prisma.InputJsonValue,
        },
      });
      return { action: 'PAY' as const, bill: await this.billView(updated) };
    }
    const paidNow = running
      ? await this.prisma.schoolTermBill.findFirst({ where: { schoolId, periodKey: running.periodKey, kind: 'TERM', status: { in: ['PAID', 'COVERED', 'WAIVED'] } } })
      : null;
    if (!running || !paidNow) {
      await this.switchTier(schoolId, sub.id, tier);
      await this.prisma.subscription.update({ where: { id: sub.id }, data: { pendingTier: null } });
      await this.audit.logChange({ schoolId, action: 'TERM_PLAN_UP_FREE', actorUserId, payload: { from: sub.tier, to: tier } });
      return { action: 'SWITCHED' as const };
    }
    const fraction = remainingFraction(running, now);
    const [from, to] = await Promise.all([this.termTotal(schoolId, sub.tier, paidNow.students), this.termTotal(schoolId, tier, paidNow.students)]);
    const diff = Math.max(0, to.quote.total - from.quote.total);
    const m = billMoney({ termTotal: diff, multiplier: running.multiplier, fraction });
    const existing = await this.prisma.schoolTermBill.findUnique({ where: { schoolId_periodKey_kind: { schoolId, periodKey: running.periodKey, kind: 'UPGRADE' } } });
    if (existing && existing.status !== 'OPEN' && existing.status !== 'VOID') throw new BadRequestException('You already moved up this term.');
    const data = {
      schoolId,
      subscriptionId: sub.id,
      kind: TermBillKind.UPGRADE,
      periodKey: running.periodKey,
      yearKey: running.yearKey,
      termNumber: running.termNumber,
      termsPerYear: running.termsPerYear,
      label: `${tierName(sub.tier)} to ${tierName(tier)}, rest of ${running.label}`,
      tier,
      planId: to.planId,
      country: to.country,
      currency: to.currency,
      periodStart: now,
      periodEnd: running.end,
      countDay: now,
      students: paidNow.students,
      breakdown: { reason: 'UPGRADE', from: sub.tier, fromTotal: from.quote.total, toTotal: to.quote.total, multiplier: running.multiplier, fraction } as Prisma.InputJsonValue,
      subtotal: m.subtotal,
      discount: 0,
      amountDue: m.amountDue,
      aiCredits: Math.max(0, Math.round((to.quote.aiCredits - from.quote.aiCredits) * running.multiplier * fraction)),
      dueDate: new Date(now.getTime() + dueAfterMs()),
      status: 'OPEN' as const,
      actorUserId,
    };
    const bill = existing
      ? await this.prisma.schoolTermBill.update({ where: { id: existing.id }, data })
      : await this.prisma.schoolTermBill.create({ data });
    if (Number(bill.amountDue) <= 0) {
      const settled = await this.prisma.schoolTermBill.update({ where: { id: bill.id }, data: { status: 'PAID', paidAt: now, paidVia: 'NONE' } });
      await this.applyPaid(settled, { via: 'NONE', now, actorUserId });
      return { action: 'SWITCHED' as const };
    }
    return { action: 'PAY' as const, bill: await this.billView(bill) };
  }

  /** Moving to Free (or a monthly plan) ends term billing; unpaid bills no longer count. */
  async endTermBilling(schoolId: string, note: string) {
    // Bud lines on these bills stay linked: a late payment can restore the bill, and the next bill takes them over otherwise
    await this.prisma.schoolTermBill.updateMany({ where: { schoolId, status: 'OPEN' }, data: { status: 'VOID', note } });
    await this.prisma.feePocket.updateMany({ where: { schoolId, includesBud: true }, data: { includesBud: false } });
    await this.prisma.subscription.updateMany({
      where: { schoolId },
      data: { billingModel: 'FLAT_PERIOD', pendingTier: null, termBillingSince: null },
    });
  }

  // ── Super admin ────────────────────────────────────────────────────────────

  async settleByAdmin(billId: string, o: { action: 'MARK_PAID' | 'WAIVE'; note: string; reference?: string; amount?: number; actorUserId: string }) {
    const bill = await this.prisma.schoolTermBill.findUnique({ where: { id: billId } });
    if (!bill) throw new NotFoundException('Bill not found');
    if (bill.status !== 'OPEN') throw new BadRequestException('This bill is already settled');
    if (!o.note || o.note.trim().length < 3) throw new BadRequestException('Add a note (kept on the bill).');
    const now = new Date();
    const waived = o.action === 'WAIVE';
    const settled = await this.prisma.schoolTermBill.update({
      where: { id: billId },
      data: {
        status: waived ? 'WAIVED' : 'PAID',
        paidAt: now,
        paidVia: waived ? 'WAIVED' : 'BANK_TRANSFER',
        paymentReference: o.reference?.trim() || null,
        amountPaid: waived ? 0 : o.amount ?? Number(bill.amountDue),
        note: o.note.trim(),
        actorUserId: o.actorUserId,
      },
    });
    await this.applyPaid(settled, { via: settled.paidVia!, now, actorUserId: o.actorUserId });
    await this.audit.logChange({
      schoolId: bill.schoolId,
      action: waived ? 'TERM_BILL_WAIVED' : 'TERM_BILL_MARKED_PAID',
      actorUserId: o.actorUserId,
      payload: { billId, note: o.note, reference: o.reference, amount: o.amount },
    });
    if (!waived) void this.noticePaid(settled, Number(settled.amountPaid ?? 0), null, false);
    return this.billView(settled);
  }

  private async alertCountDrop(schoolId: string, label: string, left: number, before: number) {
    await this.alertSuperAdmins(schoolId, 'Student count dropped before count day', `: ${left} of ${before} students left in the week before counting for ${label}.`, 'TERM_COUNT_DROP', { left, before });
  }

  // ── The daily run ──────────────────────────────────────────────────────────

  /**
   * Runs at 06:00 Lagos (and every few minutes in fast dev mode):
   * 1. schools whose monthly plan ended on a plan now sold per term move to term billing;
   * 2. schools on term billing get each term's bill on its count day;
   * 3. a school whose paid-through date ran out with no term to bill gets a 120-day bill;
   * 4. reminders before the due date, and saved cards charged on it.
   */
  async runDaily(now = new Date()) {
    const result = { told: 0, moved: 0, issued: 0, holding: 0, reminded: 0, charged: 0, failed: 0 };
    result.told = await this.noticeMoves(now);
    result.moved = await this.moveFromMonthly(now);

    const subs = await this.prisma.subscription.findMany({
      where: { billingModel: 'PER_STUDENT_TERM', tier: { in: PAID_TIERS } },
    });
    for (const sub of subs) {
      try {
        const periods = await this.periodsForSchool(sub.schoolId);
        // Bill from the first billed term on; nothing before the school started paying per term
        const first = await this.prisma.schoolTermBill.findFirst({
          where: { schoolId: sub.schoolId, kind: { in: ['TERM', 'HOLDING'] }, status: { not: 'VOID' } },
          orderBy: { periodStart: 'asc' },
          select: { periodStart: true },
        });
        const since = sub.termBillingSince?.getTime() ?? 0;
        const due = periods.filter(
          (p) =>
            p.countDay.getTime() <= now.getTime() &&
            (first ? p.start.getTime() >= first.periodStart.getTime() : p.end.getTime() > since && p.start.getTime() >= since - 7 * 86_400_000),
        );
        const billed = new Set(
          (
            await this.prisma.schoolTermBill.findMany({
              where: { schoolId: sub.schoolId, kind: 'TERM', periodKey: { in: due.map((p) => p.periodKey) }, status: { not: 'VOID' } },
              select: { periodKey: true },
            })
          ).map((b) => b.periodKey),
        );
        // A school that came from a monthly plan: its first term bill is capped at the old price
        let cap = first ? null : await this.flatCap(sub);
        for (const p of due) {
          if (billed.has(p.periodKey)) continue;
          const fresh = await this.prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } });
          await this.issueBill(fresh, p, { now, reason: 'COUNT_DAY', cap });
          cap = null;
          result.issued++;
        }
        // Line money that arrived while a bill was mid-checkout, or before this run
        await this.applyLineCredits(sub.schoolId, now);

        const fresh = await this.prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } });
        if (fresh.endDate && fresh.endDate <= now) {
          const open = await this.prisma.schoolTermBill.count({ where: { schoolId: sub.schoolId, status: 'OPEN' } });
          const soon = periods.some((p) => p.countDay > now && p.countDay.getTime() - now.getTime() < dueAfterMs());
          if (!open && !soon) {
            await this.issueBill(fresh, null, { now, reason: 'NO_TERM', extendToDue: true });
            result.holding++;
          }
        }
      } catch (e) {
        this.logger.error(`Term billing failed for ${sub.schoolId}: ${e}`, e instanceof Error ? e.stack : undefined);
      }
    }

    const r = await this.remindAndCharge(now);
    Object.assign(result, r);
    await this.budBundle.runDaily(now).catch((e) => this.logger.error(`Bud daily run failed: ${(e as Error).message}`));
    if (Object.values(result).some(Boolean)) this.logger.log(`Term billing: ${JSON.stringify(result)}`);
    return result;
  }

  /** Monthly/yearly plans that ended on a plan now sold per term: first term bill, capped at the old price. */
  private async moveFromMonthly(now: Date): Promise<number> {
    const subs = await this.prisma.subscription.findMany({
      where: { billingModel: 'FLAT_PERIOD', tier: { in: PAID_TIERS }, endDate: { lte: now } },
    });
    let moved = 0;
    for (const sub of subs) {
      try {
        const plan = await this.pricing.priceForSchool(sub.schoolId, sub.pendingTier ?? sub.tier);
        if (plan?.pricingModel !== 'PER_STUDENT_TERM') continue;
        const cap = await this.flatCap(sub);
        const periods = await this.periodsForSchool(sub.schoolId);
        let running = runningPeriod(periods, now);
        const next = nextPeriod(periods, now);
        if (running && remainingFraction(running, now) < TAIL_SHARE) {
          running = null;
          if (next) {
            // The term is nearly over: nothing to pay now; the next term bills on its count day
            await this.prisma.subscription.update({
              where: { id: sub.id },
              data: {
                billingModel: 'PER_STUDENT_TERM',
                termBillingSince: next.start,
                endDate: new Date(next.countDay.getTime() + dueAfterMs()),
              },
            });
            await this.audit.logChange({ schoolId: sub.schoolId, action: 'MOVED_TO_TERM_BILLING', payload: { waitsFor: next.periodKey } });
            moved++;
            continue;
          }
        }
        const updated = await this.prisma.subscription.update({
          where: { id: sub.id },
          data: { billingModel: 'PER_STUDENT_TERM', termBillingSince: now },
        });
        const target = running ?? next;
        const fraction = running ? remainingFraction(running, now) : 1;
        await this.issueBill(updated, target, {
          now,
          fraction,
          cap: cap == null ? null : Math.round(cap * fraction * 100) / 100,
          extendToDue: true,
          reason: target ? 'MOVE_FROM_MONTHLY' : 'NO_TERM',
        });
        await this.audit.logChange({ schoolId: sub.schoolId, action: 'MOVED_TO_TERM_BILLING', payload: { cap } });
        moved++;
      } catch (e) {
        this.logger.error(`Moving ${sub.schoolId} to term billing failed: ${e}`);
      }
    }
    return moved;
  }

  /**
   * Schools still on a monthly/yearly period of a plan now sold per term hear about the move twice:
   * once when term billing reaches them (the launch) and again a week before their period ends.
   */
  private async noticeMoves(now: Date): Promise<number> {
    const subs = await this.prisma.subscription.findMany({
      where: { billingModel: 'FLAT_PERIOD', tier: { in: PAID_TIERS }, endDate: { gt: now } },
    });
    let told = 0;
    for (const sub of subs) {
      try {
        const tier = (sub.pendingTier ?? sub.tier) as SubscriptionTier;
        const plan = await this.pricing.priceForSchool(sub.schoolId, tier);
        if (plan?.pricingModel !== 'PER_STUDENT_TERM') continue;
        const soon = sub.endDate!.getTime() - now.getTime() <= MOVE_NOTICE_LEAD_MS;
        const key = soon ? `term-move-soon:${sub.id}:${sub.endDate!.toISOString()}` : `term-move-launch:${sub.id}`;
        if (await this.audit.isProcessed(key)) continue;
        // A school that hears first inside the last week gets the one "soon" message only
        if (soon) await this.audit.recordIdempotency(`term-move-launch:${sub.id}`, 'PROCESSED', { skipped: true });
        await this.audit.recordIdempotency(key, 'PROCESSED', { schoolId: sub.schoolId });
        await this.noticeMove(sub, tier, soon);
        told++;
      } catch (e) {
        this.logger.warn(`Term move notice for ${sub.schoolId} failed: ${e}`);
      }
    }
    return told;
  }

  private async noticeMove(sub: Subscription, tier: SubscriptionTier, soon: boolean) {
    const [cap, periods] = await Promise.all([this.flatCap(sub), this.periodsForSchool(sub.schoolId)]);
    const after = sub.endDate!;
    const target = runningPeriod(periods, after) ?? nextPeriod(periods, after);
    const count = await this.countForPeriod(sub.schoolId, target);
    const q = await this.termTotal(sub.schoolId, tier, count.total);
    const perTerm = billMoney({ termTotal: q.quote.total, multiplier: target?.multiplier ?? 1 }).amountDue;
    const card = sub.autoRenew && sub.cardLast4 ? ` We'll charge your card ending ${sub.cardLast4} when it's due.` : '';
    const when = day(after);
    const capLine = cap != null && cap < perTerm ? ` Your first term bill will be no more than ${naira(cap)}, what you pay now for a term.` : '';

    await this.notifications.notifySchoolLeaders(sub.schoolId, {
      type: 'SUBSCRIPTION_BILLING_REMINDER',
      title: 'Subscription',
      subtitle: soon ? 'Your plan moves to term billing soon' : 'Schoolbud is now billed per term',
      body: `Your ${tierName(tier)} plan is paid until ${when}. After that you get one bill per school term, priced per student.${capLine}`,
      link: '/dashboard/school/subscription',
      metadata: { kind: soon ? 'TERM_MOVE_SOON' : 'TERM_MOVE_LAUNCH' },
    });

    const { schoolName, to } = await this.recipients(sub.schoolId, sub);
    for (const email of to) {
      await this.email.sendBillingEmail({
        schoolId: sub.schoolId,
        schoolName,
        to: email,
        subject: soon ? `Your Schoolbud plan moves to term billing on ${when}` : 'Schoolbud is now priced per student, per term',
        heading: soon ? 'Term billing starts soon' : 'One bill per term',
        message:
          (soon
            ? `Your current plan ends on ${when}. From then on you get one bill per school term instead of a monthly or yearly charge.`
            : `Schoolbud plans are now priced per student for each school term, so you pay in step with your school's own calendar. Your current plan carries on unchanged until ${when}, and you don't need to do anything.`) +
          capLine +
          card +
          ' Your records, people and settings stay exactly as they are.',
        rows: [
          ['Plan', tierName(tier)],
          ['Paid until', when],
          ['Students', String(count.total)],
          ['Estimate per term', `${naira(perTerm)}${target ? ` (${target.label})` : ''}`],
        ],
        tone: 'info',
      });
    }
  }

  /** One term's worth of the school's last monthly/yearly payment; null when there is none. */
  private async flatCap(sub: Subscription): Promise<number | null> {
    const last = await this.prisma.subscriptionPayment.findFirst({
      where: { subscriptionId: sub.id, status: 'SUCCESS', type: { not: 'TERM_BILL' } },
      orderBy: { paidAt: 'desc' },
    });
    // No cap from a free or test payment
    return last && Number(last.amount) > 0 ? flatTermEquivalent(Number(last.amount), !!sub.billingYearly) : null;
  }

  private async remindAndCharge(now: Date) {
    const out = { reminded: 0, charged: 0, failed: 0 };
    const toRemind = await this.prisma.schoolTermBill.findMany({
      where: {
        status: 'OPEN',
        startsTermBilling: false,
        reminderSentAt: null,
        dueDate: { gt: now, lte: new Date(now.getTime() + dueReminderLeadMs()) },
      },
      include: { subscription: true },
    });
    for (const bill of toRemind) {
      await this.prisma.schoolTermBill.update({ where: { id: bill.id }, data: { reminderSentAt: now } });
      void this.noticeDueSoon(bill, bill.subscription);
      out.reminded++;
    }

    if (!this.secretKey) return out;
    const toCharge = await this.prisma.schoolTermBill.findMany({
      where: {
        status: 'OPEN',
        startsTermBilling: false,
        dueDate: { lte: now },
        amountDue: { gte: 100 },
        chargeFailures: { lt: MAX_CHARGE_ATTEMPTS },
        OR: [{ lastChargeAt: null }, { lastChargeAt: { lte: new Date(now.getTime() - chargeRetryGapMs()) } }],
        subscription: { autoRenew: true, cardAuthorizationCode: { not: null } },
      },
      include: { subscription: true },
    });
    for (const bill of toCharge) {
      const ok = await this.chargeSavedCard(bill, bill.subscription, now);
      if (ok === true) out.charged++;
      else if (ok === false) out.failed++;
    }
    return out;
  }

  /** true = paid, false = declined, null = pending or not attempted. */
  private async chargeSavedCard(bill: SchoolTermBill, sub: Subscription, now: Date): Promise<boolean | null> {
    const claimed = await this.prisma.schoolTermBill.updateMany({
      where: { id: bill.id, status: 'OPEN', lastChargeAt: bill.lastChargeAt },
      data: { lastChargeAt: now },
    });
    if (!claimed.count) return null;
    const amount = Number(bill.amountDue);
    const reference = `${TERM_BILL_REF_PREFIX}${bill.schoolId.slice(-6)}_${now.getTime()}_${Math.random().toString(36).slice(-4)}`;
    const metadata = { product: 'TERM_BILL', billId: bill.id, schoolId: bill.schoolId, tier: bill.tier, wholeYear: false, terms: 1, autoRenew: true, automatic: true };
    await this.prisma.subscriptionPayment.create({
      data: { subscriptionId: sub.id, amount, currency: bill.currency, status: 'PENDING', reference, type: 'TERM_BILL', provider: 'PAYSTACK', metadata },
    });
    let data: any = null;
    try {
      const res = await fetch(`${this.baseUrl}/transaction/charge_authorization`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          authorization_code: sub.cardAuthorizationCode,
          email: sub.cardEmail,
          amount: Math.round(amount * 100),
          currency: bill.currency,
          reference,
          metadata,
        }),
      });
      data = await res.json();
    } catch (e) {
      await this.prisma.subscriptionPayment.update({ where: { reference }, data: { status: 'FAILED' } });
      return null;
    }
    const status = data?.data?.status;
    if (data?.status && status === 'success') {
      await this.handlePaid(reference, data.data, true);
      return true;
    }
    if (data?.status && (status === 'pending' || status === 'processing')) return null;
    const failures = bill.chargeFailures + 1;
    await this.prisma.$transaction([
      this.prisma.subscriptionPayment.update({ where: { reference }, data: { status: 'FAILED' } }),
      this.prisma.schoolTermBill.update({ where: { id: bill.id }, data: { chargeFailures: failures } }),
    ]);
    void this.noticeChargeFailed(bill, sub, data?.data?.gateway_response || data?.message, failures >= MAX_CHARGE_ATTEMPTS);
    return false;
  }

  // ── Views ──────────────────────────────────────────────────────────────────

  async billView(bill: SchoolTermBill) {
    const b = (bill.breakdown ?? {}) as Record<string, any>;
    return {
      id: bill.id,
      kind: bill.kind,
      label: bill.label,
      tier: bill.tier,
      status: bill.status,
      students: bill.students,
      sectionCounts: (bill.sectionCounts ?? []) as unknown as SectionCount[],
      currency: bill.currency,
      subtotal: Number(bill.subtotal),
      discount: Number(bill.discount),
      credit: Number(bill.credit),
      budAmount: Number(bill.budAmount),
      amountDue: Number(bill.amountDue),
      amountPaid: bill.amountPaid == null ? null : Number(bill.amountPaid),
      aiCredits: bill.aiCredits,
      periodStart: bill.periodStart,
      periodEnd: bill.periodEnd,
      countDay: bill.countDay,
      dueDate: bill.dueDate,
      paidAt: bill.paidAt,
      paidVia: bill.paidVia,
      startsTermBilling: bill.startsTermBilling,
      coversTerms: bill.coversTerms,
      note: bill.note,
      breakdown: {
        reason: b.reason ?? null,
        bands: b.quote?.bands ?? [],
        minimumApplied: !!b.quote?.minimumApplied,
        termMinimum: b.termMinimum ?? null,
        pricePerStudent: b.pricePerStudent ?? null,
        multiplier: Number(b.multiplier ?? 1),
        fraction: Number(b.fraction ?? 1),
        cap: b.cap ?? null,
        trueUp: !!b.trueUp,
        covered: !!b.coveredBy,
        lineCredit: Number(bill.credit) || null,
        from: b.from ?? null,
        bud: b.bud ?? null,
      },
      yearOption: bill.status === 'OPEN' ? this.yearOption(bill) : null,
    };
  }

  /** Everything the school's Plan & billing page shows about term billing. */
  async overview(schoolId: string, now = new Date()) {
    await this.subscriptions.getOrCreateSubscription(schoolId);
    const [sub, periods, bills] = await Promise.all([
      this.prisma.subscription.findUniqueOrThrow({ where: { schoolId } }),
      this.periodsForSchool(schoolId),
      this.prisma.schoolTermBill.findMany({ where: { schoolId, status: { not: 'VOID' } }, orderBy: { createdAt: 'desc' }, take: 24 }),
    ]);
    const running = runningPeriod(periods, now);
    const upcoming = periods.filter((p) => p.countDay > now);
    const billedKeys = new Set(bills.filter((b) => b.kind === 'TERM').map((b) => b.periodKey));
    const nextCount = upcoming.find((p) => !billedKeys.has(p.periodKey)) ?? null;
    const estimateTier = sub.pendingTier ?? (sub.tier === 'FREE' ? 'CORE' : sub.tier);
    const estimateFor = nextCount ?? running;
    const count = await this.countForPeriod(schoolId, estimateFor);

    const estimate = async (tier: SubscriptionTier) => {
      try {
        const q = await this.termTotal(schoolId, tier, count.total);
        const m = estimateFor?.multiplier ?? 1;
        return {
          tier,
          pricingModel: q.pricingModel,
          perTerm: billMoney({ termTotal: q.quote.total, multiplier: m }).amountDue,
          effectivePerStudent: q.quote.effectivePerStudent * m,
          pricePerStudent: q.pricePerStudent * m,
          termMinimum: q.termMinimum,
          minimumApplied: q.quote.minimumApplied,
          aiCredits: Math.round(q.quote.aiCredits * m),
          currency: q.currency,
        };
      } catch {
        return null;
      }
    };
    const [core, pro] = await Promise.all([estimate('CORE'), estimate('PRO')]);
    const open = bills.filter((b) => b.status === 'OPEN');
    // Inside a monthly/yearly period already paid for, on a plan now sold per term: when and how it moves
    let move: { on: Date; tier: SubscriptionTier; cap: number | null } | null = null;
    if (sub.billingModel !== 'PER_STUDENT_TERM' && sub.tier !== 'FREE' && sub.endDate && sub.endDate > now) {
      const moveTier = (sub.pendingTier ?? sub.tier) as SubscriptionTier;
      const plan = await this.pricing.priceForSchool(schoolId, moveTier).catch(() => null);
      if (plan?.pricingModel === 'PER_STUDENT_TERM') move = { on: sub.endDate, tier: moveTier, cap: await this.flatCap(sub) };
    }
    return {
      billingModel: sub.billingModel,
      tier: sub.tier,
      pendingTier: sub.pendingTier,
      endDate: sub.endDate,
      billingPhase: sub.billingPhase,
      autoRenew: sub.autoRenew,
      card: sub.cardLast4 ? { last4: sub.cardLast4, brand: sub.cardBrand } : null,
      hasSchoolYear: periods.length > 0,
      currentTerm: running ? { label: running.label, start: running.start, end: running.end } : null,
      nextCount: nextCount
        ? { label: nextCount.label, countDay: nextCount.countDay, start: nextCount.start, isSemester: nextCount.isSemester }
        : null,
      students: count.total,
      sections: count.sections,
      estimates: { CORE: core, PRO: pro, chosen: estimateTier },
      move,
      lineCredit: await this.lineCreditAvailable(schoolId),
      openBills: await Promise.all(open.map((b) => this.billView(b))),
      bills: await Promise.all(bills.filter((b) => b.status !== 'OPEN').map((b) => this.billView(b))),
    };
  }

  async adminBills(schoolId: string) {
    const bills = await this.prisma.schoolTermBill.findMany({ where: { schoolId }, orderBy: { createdAt: 'desc' }, take: 50 });
    return Promise.all(bills.map((b) => this.billView(b)));
  }

  async assertBillOfSchool(billId: string, schoolId: string) {
    const bill = await this.prisma.schoolTermBill.findUnique({ where: { id: billId }, select: { schoolId: true } });
    if (!bill) throw new NotFoundException('Bill not found');
    if (bill.schoolId !== schoolId) throw new ForbiddenException();
  }

  // ── Messages ───────────────────────────────────────────────────────────────

  private async recipients(schoolId: string, sub?: Subscription | null) {
    const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true, email: true } });
    const to = [...new Set([sub?.cardEmail, school?.email].filter((x): x is string => !!x))];
    return { schoolName: school?.name ?? 'Your school', to };
  }

  private async noticeIssued(bill: SchoolTermBill) {
    try {
      const sub = await this.prisma.subscription.findUnique({ where: { id: bill.subscriptionId } });
      const covered = bill.status === 'COVERED' || bill.status === 'PAID';
      const amount = Number(bill.amountDue);
      const body = covered
        ? bill.status === 'COVERED'
          ? `${bill.label}: ${bill.students} students counted. Your whole-year payment covers this term.`
          : `${bill.label}: ${bill.students} students counted. Nothing to pay this term.`
        : `${bill.label}: ${bill.students} students counted, ${naira(amount)} due by ${day(bill.dueDate)}.${sub?.autoRenew && sub.cardLast4 ? ` We'll charge your card ending ${sub.cardLast4} that day.` : ''}`;
      await this.notifications.notifySchoolLeaders(bill.schoolId, {
        type: 'SUBSCRIPTION_BILLING_REMINDER',
        title: 'Subscription',
        subtitle: covered ? 'Term counted' : 'Term bill ready',
        body,
        link: '/dashboard/school/subscription',
        metadata: { kind: 'TERM_BILL', billId: bill.id },
      });
      if (covered) return;
      const { schoolName, to } = await this.recipients(bill.schoolId, sub);
      for (const email of to) {
        await this.email.sendBillingEmail({
          schoolId: bill.schoolId,
          schoolName,
          to: email,
          subject: `Your Schoolbud bill for ${bill.label}`,
          heading: 'Your term bill is ready',
          message: body,
          rows: [
            ['Plan', tierName(bill.tier)],
            ['Students counted', String(bill.students)],
            ['Amount', naira(amount)],
            ['Due', day(bill.dueDate)],
          ],
          note: 'Pay on the Plan & billing page. You can also pay for the rest of the year there and save 15%.',
        });
      }
    } catch (e) {
      this.logger.warn(`Bill notice failed: ${e}`);
    }
  }

  private async noticeDueSoon(bill: SchoolTermBill, sub: Subscription) {
    try {
      const card = sub.autoRenew && sub.cardLast4;
      const body = card
        ? `We'll charge ${naira(Number(bill.amountDue))} to your card ending ${sub.cardLast4} on ${day(bill.dueDate)} for ${bill.label}.`
        : `${naira(Number(bill.amountDue))} for ${bill.label} is due on ${day(bill.dueDate)}.`;
      await this.notifications.notifySchoolLeaders(bill.schoolId, {
        type: 'SUBSCRIPTION_BILLING_REMINDER',
        title: 'Subscription',
        subtitle: 'Bill due soon',
        body,
        link: '/dashboard/school/subscription',
        metadata: { kind: 'TERM_BILL_DUE', billId: bill.id },
      });
      const { schoolName, to } = await this.recipients(bill.schoolId, sub);
      for (const email of to) {
        await this.email.sendBillingEmail({ schoolId: bill.schoolId, schoolName, to: email, subject: `Your Schoolbud bill is due on ${day(bill.dueDate)}`, heading: 'Bill due soon', message: body });
      }
    } catch (e) {
      this.logger.warn(`Due-soon notice failed: ${e}`);
    }
  }

  private async noticeChargeFailed(bill: SchoolTermBill, sub: Subscription, reason: string | undefined, lastTry: boolean) {
    try {
      const body = lastTry
        ? `We couldn't charge your card ending ${sub.cardLast4} for ${bill.label} and won't try again. Pay on the Plan & billing page to avoid a pause.`
        : `We couldn't charge your card ending ${sub.cardLast4} for ${bill.label}${reason ? ` (${reason})` : ''}. We'll try again tomorrow, or you can pay now.`;
      await this.notifications.notifySchoolLeaders(bill.schoolId, {
        type: 'SUBSCRIPTION_BILLING_REMINDER',
        title: 'Subscription',
        subtitle: 'Payment failed',
        body,
        link: '/dashboard/school/subscription',
        metadata: { kind: 'TERM_BILL_CHARGE_FAILED', billId: bill.id },
      });
      const { schoolName, to } = await this.recipients(bill.schoolId, sub);
      for (const email of to) {
        await this.email.sendBillingEmail({ schoolId: bill.schoolId, schoolName, to: email, subject: "We couldn't charge your card", heading: "Your card wasn't charged", message: body, tone: 'warning', note: 'Everything keeps working during your grace time.' });
      }
    } catch (e) {
      this.logger.warn(`Charge-failed notice failed: ${e}`);
    }
  }

  private async noticePaid(bill: SchoolTermBill, amount: number, payerEmail: string | null | undefined, wholeYear: boolean) {
    try {
      const sub = await this.prisma.subscription.findUnique({ where: { id: bill.subscriptionId } });
      const { schoolName, to } = await this.recipients(bill.schoolId, sub);
      const recipients = [...new Set([payerEmail, ...to].filter((x): x is string => !!x))];
      for (const email of recipients) {
        await this.email.sendBillingEmail({
          schoolId: bill.schoolId,
          schoolName,
          to: email,
          subject: `Receipt: ${naira(amount)} for Schoolbud`,
          heading: 'Payment received',
          message: wholeYear ? `Thank you. ${bill.label} and the rest of the year are paid.` : `Thank you. ${bill.label} is paid.`,
          rows: [
            ['Plan', tierName(bill.tier)],
            ['Students', String(bill.students)],
            ['Amount', naira(amount)],
            ['Paid until', sub?.endDate ? day(sub.endDate) : '—'],
          ],
          tone: 'success',
        });
      }
    } catch (e) {
      this.logger.warn(`Receipt failed: ${e}`);
    }
  }
}
