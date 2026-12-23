import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { planAllocation, toKobo } from './schoolbud-line/allocation-plan';
import { SCHOOLBUD_LINE_CREDIT_EVENT, SchoolbudLineService } from './schoolbud-line/schoolbud-line.service';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { PrismaService } from '../database/prisma.service';
import { EmailService } from '../email/email.service';
import { PortalsService } from '../portals/portals.service';
import { BursaryPaymentsService } from './bursary-payments.service';
import { BursaryNotifierService } from './bursary-notifier.service';
import { FinanceAuditService } from './finance-audit.service';
import { PlatformFeeService } from './platform-fee.service';
import { D, money } from './bursary.util';
import { DEFAULT_PAYSTACK_RATE, PaystackRate, onlineCharge } from './online-charge';

const CODE_TTL_MS = 10 * 60_000;
const MAX_CODE_ATTEMPTS = 5;
/** How long a change of payout account waits before money is redirected. */
const CHANGE_DELAY_MS = 24 * 3_600_000;
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const hashCode = (changeId: string, code: string) => sha256(`${changeId}:${code}`);
const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const maskEmail = (e: string) => e.replace(/^(.)(.*)(@.*)$/, (_m, f: string, mid: string, dom: string) => `${f}${'•'.repeat(Math.min(mid.length, 6))}${dom}`);

const PAYSTACK = 'https://api.paystack.co';
const REF_PREFIX = 'msb_fee_';
/** Event the subscription webhook re-emits for school-fee charges (Paystack allows one webhook URL). */
export const SCHOOL_FEE_PAYSTACK_EVENT = 'paystack.school-fee';
/**
 * Admission application fees ride the school-fee route (same prefix, so the webhook sends them
 * here) but never touch Payment rows: a paid one is handed to admissions by this event.
 */
export const APPLICATION_FEE_REF_PREFIX = `${REF_PREFIX}app_`;
export const APPLICATION_FEE_PAID_EVENT = 'admission.application-fee.paid';
export type ApplicationFeePaid = { reference: string; applicationId: string; paidKobo: number; paidAt: Date };
const MIN_PAYMENT = 100; // naira

type PaystackEnvelope<T> = { status: boolean; message: string; data: T };

/**
 * Online fee payments through Paystack split payments (ADR-025, option A).
 *
 * - Each school has a Paystack subaccount; money settles straight to the school's bank.
 *   Schoolbud never holds it.
 * - The payer covers every charge, so the school gets the full amount. One processing fee =
 *   Schoolbud's flat fee (₦100 in Nigeria) + Paystack's charge, grossed up (see online-charge.ts).
 *   That fee is the `transaction_charge` and Paystack's charge is taken from it
 *   (`bearer: account`), so the subaccount settles exactly the amount paid toward fees.
 * - A payment is created PENDING at checkout and confirmed only after Paystack says the full
 *   amount was paid (webhook or the return-page verify, whichever comes first; both idempotent).
 */
@Injectable()
export class FeeOnlineService {
  private readonly logger = new Logger(FeeOnlineService.name);
  private readonly secret: string | null;
  readonly rate: PaystackRate;
  private banksCache: { at: number; list: Array<{ name: string; code: string }> } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly payments: BursaryPaymentsService,
    private readonly notifier: BursaryNotifierService,
    private readonly audit: FinanceAuditService,
    private readonly fees: PlatformFeeService,
    private readonly email: EmailService,
    private readonly portals: PortalsService,
    private readonly schoolbudLine: SchoolbudLineService,
    private readonly events: EventEmitter2,
  ) {
    this.secret = this.config.get<string>('PAYSTACK_SECRET_KEY')?.trim() || null;
    const n = (key: string, fallback: number) => {
      const v = Number(this.config.get<string>(key));
      return Number.isFinite(v) && v >= 0 && this.config.get<string>(key) !== undefined ? v : fallback;
    };
    this.rate = {
      percent: n('PAYSTACK_FEE_PERCENT', DEFAULT_PAYSTACK_RATE.percent),
      flat: n('PAYSTACK_FEE_FLAT_NGN', DEFAULT_PAYSTACK_RATE.flat),
      flatWaivedBelow: n('PAYSTACK_FEE_FLAT_WAIVED_BELOW_NGN', DEFAULT_PAYSTACK_RATE.flatWaivedBelow),
      cap: n('PAYSTACK_FEE_CAP_NGN', DEFAULT_PAYSTACK_RATE.cap),
    };
  }

  get configured() {
    return !!this.secret;
  }

  /** Test keys: Paystack limits real bank lookups and offers bank code 001 for testing. */
  get testMode() {
    return !!this.secret?.startsWith('sk_test_');
  }

  // ------------------------------------------------------------------ school payout account

  async banks() {
    if (this.banksCache && Date.now() - this.banksCache.at < 6 * 3_600_000) return this.banksCache.list;
    const r = await this.call<Array<{ name: string; code: string; active: boolean; is_deleted: boolean }>>('GET', '/bank?country=nigeria&perPage=200');
    const list = r.filter((b) => b.active && !b.is_deleted).map((b) => ({ name: b.name, code: b.code }));
    // Banks share codes across products; keep the first of each name.
    const seen = new Set<string>();
    const unique = list.filter((b) => (seen.has(b.name) ? false : (seen.add(b.name), true))).sort((a, b) => a.name.localeCompare(b.name));
    // Paystack's test bank resolves without using up the daily test-mode lookups.
    if (this.testMode && !unique.some((b) => b.code === '001')) unique.unshift({ name: 'Paystack Test Bank', code: '001' });
    this.banksCache = { at: Date.now(), list: unique };
    return unique;
  }

  async resolveAccount(bankCode: string, accountNumber: string) {
    if (!/^\d{10}$/.test(accountNumber)) throw new BadRequestException('Account numbers are 10 digits.');
    try {
      const r = await this.call<{ account_name: string; account_number: string }>(
        'GET',
        `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
      );
      return { accountName: r.account_name };
    } catch (e) {
      if (e instanceof ServiceUnavailableException || (e instanceof HttpException && e.getStatus() === HttpStatus.TOO_MANY_REQUESTS)) throw e;
      throw new BadRequestException('We could not find that account. Check the number and the bank.');
    }
  }

  /**
   * Connect or change the bank account fees settle into. Changing where money goes is the riskiest
   * thing in the bursary, so:
   *  1. only the owner or a principal can ask;
   *  2. they confirm with a code emailed to their own address (a stolen session isn't enough);
   *  3. a *change* then waits 24 hours before money is redirected. The owner and the requester are
   *     emailed a "This wasn't me" link, and anyone who manages payouts can stop it in the app.
   * The first connection goes live as soon as the code is confirmed: no money flows before it.
   */
  async requestAccountChange(schoolId: string, userId: string, dto: { bankCode: string; accountNumber: string }) {
    await this.assertCanManagePayout(schoolId, userId);
    const recent = await this.prisma.payoutAccountChange.count({
      where: { schoolId, createdAt: { gte: new Date(Date.now() - 3_600_000) } },
    });
    if (recent >= 5) throw new HttpException('Too many account changes this hour. Try again later.', HttpStatus.TOO_MANY_REQUESTS);

    const [{ accountName }, banks, user, school] = await Promise.all([
      this.resolveAccount(dto.bankCode, dto.accountNumber),
      this.banks(),
      this.prisma.user.findUnique({ where: { id: userId }, select: { email: true, firstName: true } }),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
    ]);
    if (!user?.email) throw new BadRequestException('Your account has no email address to send a code to.');

    const code = String(randomInt(100000, 1000000));
    // Any earlier unconfirmed request is replaced by this one.
    await this.prisma.payoutAccountChange.updateMany({
      where: { schoolId, status: 'AWAITING_CODE' },
      data: { status: 'EXPIRED', accountNumber: null, codeHash: null },
    });
    const change = await this.prisma.payoutAccountChange.create({
      data: {
        schoolId,
        requestedById: userId,
        bankCode: dto.bankCode,
        bankName: banks.find((b) => b.code === dto.bankCode)?.name ?? null,
        accountName,
        accountNumber: dto.accountNumber,
        accountLast4: dto.accountNumber.slice(-4),
        codeHash: 'pending',
        codeExpiresAt: new Date(Date.now() + CODE_TTL_MS),
      },
    });
    await this.prisma.payoutAccountChange.update({ where: { id: change.id }, data: { codeHash: hashCode(change.id, code) } });

    await this.email.sendFeeNoticeEmail({
      schoolId,
      schoolName: school?.name ?? 'Your school',
      to: user.email,
      subject: `${code} is your code to change the fee payout account`,
      heading: code,
      greeting: `Hello ${user.firstName ?? ''},`.replace(' ,', ','),
      message: `Use this code to confirm where online fee payments should be paid. It expires in ${CODE_TTL_MS / 60_000} minutes.\nIf you didn't ask for this, don't share the code. Someone may be using your Schoolbud login: change your password.`,
      rows: [
        ['Bank', change.bankName ?? '—'],
        ['Account name', accountName],
        ['Account', `•••• ${change.accountLast4}`],
      ],
      tone: 'warning',
    });
    return { changeId: change.id, sentTo: maskEmail(user.email), accountName, bankName: change.bankName };
  }

  async confirmAccountChange(schoolId: string, userId: string, dto: { changeId: string; code: string }) {
    await this.assertCanManagePayout(schoolId, userId);
    const change = await this.prisma.payoutAccountChange.findFirst({ where: { id: dto.changeId, schoolId, status: 'AWAITING_CODE' } });
    if (!change || change.requestedById !== userId || !change.codeHash) throw new BadRequestException('This request has expired. Start again.');
    if (!change.codeExpiresAt || change.codeExpiresAt < new Date()) throw new BadRequestException('The code has expired. Start again for a new one.');
    if (change.attempts >= MAX_CODE_ATTEMPTS) throw new BadRequestException('Too many wrong codes. Start again for a new one.');
    if (!safeEqual(change.codeHash, hashCode(change.id, dto.code.trim()))) {
      await this.prisma.payoutAccountChange.update({ where: { id: change.id }, data: { attempts: { increment: 1 } } });
      const left = MAX_CODE_ATTEMPTS - change.attempts - 1;
      throw new BadRequestException(left > 0 ? `That code isn't right. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong codes. Start again for a new one.');
    }

    const existing = await this.prisma.schoolPaymentAccount.findUnique({ where: { schoolId }, select: { subaccountCode: true, accountLast4: true } });
    if (!existing?.subaccountCode) {
      // First connection: nothing to redirect yet, so it goes live now.
      const claimed = await this.prisma.payoutAccountChange.updateMany({
        where: { id: change.id, status: 'AWAITING_CODE' },
        data: { status: 'APPLYING', confirmedAt: new Date(), codeHash: null },
      });
      if (!claimed.count) throw new BadRequestException('This request has already been used.');
      await this.applyChange(change.id);
      return this.account(schoolId, userId);
    }

    // A change: schedule it, replacing any other change still waiting.
    const token = randomBytes(32).toString('base64url');
    const effectiveAt = new Date(Date.now() + CHANGE_DELAY_MS);
    await this.prisma.$transaction([
      this.prisma.payoutAccountChange.updateMany({
        where: { schoolId, status: 'SCHEDULED' },
        data: { status: 'CANCELLED', cancelledVia: 'REPLACED', accountNumber: null },
      }),
      this.prisma.payoutAccountChange.update({
        where: { id: change.id },
        data: { status: 'SCHEDULED', confirmedAt: new Date(), effectiveAt, codeHash: null, cancelTokenHash: sha256(token) },
      }),
    ]);
    await this.audit.log({
      schoolId,
      actorUserId: userId,
      action: 'PAYOUT_ACCOUNT_CHANGE_SCHEDULED',
      entityType: 'PayoutAccountChange',
      entityId: change.id,
      after: { bankName: change.bankName, accountLast4: change.accountLast4, accountName: change.accountName, effectiveAt },
    });
    void this.tellChangeScheduled(schoolId, userId, change, effectiveAt, token);
    return this.account(schoolId, userId);
  }

  /** Stop a change that is waiting: from the app (owner/principal) or the emailed "This wasn't me" link. */
  async cancelAccountChange(schoolId: string, userId: string) {
    await this.assertCanManagePayout(schoolId, userId);
    const change = await this.prisma.payoutAccountChange.findFirst({ where: { schoolId, status: 'SCHEDULED' } });
    if (!change) throw new NotFoundException('There is no account change waiting.');
    await this.stopChange(change.id, schoolId, userId, 'APP');
    return this.account(schoolId, userId);
  }

  async cancelAccountChangeByLink(token: string) {
    if (!token || token.length < 20) throw new BadRequestException('This link is not valid.');
    const change = await this.prisma.payoutAccountChange.findUnique({ where: { cancelTokenHash: sha256(token) } });
    if (!change) throw new BadRequestException('This link is not valid.');
    const school = await this.prisma.school.findUnique({ where: { id: change.schoolId }, select: { name: true } });
    const view = { schoolName: school?.name ?? 'your school', bankName: change.bankName, accountLast4: change.accountLast4 };
    if (change.status === 'CANCELLED') return { ...view, outcome: 'ALREADY_STOPPED' as const };
    if (change.status === 'APPLIED' || change.status === 'APPLYING') return { ...view, outcome: 'ALREADY_APPLIED' as const };
    if (change.status !== 'SCHEDULED') throw new BadRequestException('This link is not valid.');
    const stopped = await this.stopChange(change.id, change.schoolId, null, 'EMAIL_LINK');
    return { ...view, outcome: stopped ? ('STOPPED' as const) : ('ALREADY_APPLIED' as const) };
  }

  private async stopChange(id: string, schoolId: string, userId: string | null, via: 'APP' | 'EMAIL_LINK') {
    const r = await this.prisma.payoutAccountChange.updateMany({
      where: { id, status: 'SCHEDULED' },
      data: { status: 'CANCELLED', cancelledById: userId, cancelledVia: via, accountNumber: null },
    });
    if (!r.count) return false;
    const change = await this.prisma.payoutAccountChange.findUnique({ where: { id } });
    await this.audit.log({
      schoolId,
      actorUserId: userId ?? change!.requestedById,
      action: 'PAYOUT_ACCOUNT_CHANGE_STOPPED',
      entityType: 'PayoutAccountChange',
      entityId: id,
      after: { via, bankName: change!.bankName, accountLast4: change!.accountLast4 },
    });
    void this.tellChangeStopped(schoolId, change!, via);
    return true;
  }

  /** Every 10 minutes: switch over changes whose 24 hours are up. */
  @Cron('*/10 * * * *')
  async applyDueChanges() {
    const due = await this.prisma.payoutAccountChange.findMany({
      where: { status: 'SCHEDULED', effectiveAt: { lte: new Date() } },
      select: { id: true },
    });
    for (const d of due) {
      const claimed = await this.prisma.payoutAccountChange.updateMany({ where: { id: d.id, status: 'SCHEDULED' }, data: { status: 'APPLYING' } });
      if (!claimed.count) continue;
      try {
        await this.applyChange(d.id);
      } catch (e) {
        // Put it back so the next run retries; the old account keeps receiving meanwhile.
        await this.prisma.payoutAccountChange.update({ where: { id: d.id }, data: { status: 'SCHEDULED' } });
        this.logger.error(`Payout account change ${d.id} failed: ${(e as Error).message}`);
      }
    }
  }

  /** Point the Paystack subaccount at the new bank account. Caller has set status APPLYING. */
  private async applyChange(id: string) {
    const change = await this.prisma.payoutAccountChange.findUniqueOrThrow({ where: { id } });
    if (!change.accountNumber) throw new Error('Account number missing');
    const { schoolId } = change;
    const [school, existing] = await Promise.all([
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
      this.prisma.schoolPaymentAccount.findUnique({ where: { schoolId } }),
    ]);
    const body = {
      business_name: school?.name ?? 'School',
      settlement_bank: change.bankCode,
      account_number: change.accountNumber,
      percentage_charge: 0,
      description: `Schoolbud school fees · ${schoolId}`,
    };
    let sub: { subaccount_code: string };
    try {
      sub = existing?.subaccountCode
        ? await this.call<{ subaccount_code: string }>('PUT', `/subaccount/${existing.subaccountCode}`, body)
        : await this.call<{ subaccount_code: string }>('POST', '/subaccount', body);
    } catch (e) {
      if (!existing?.subaccountCode) {
        // First connection is done while the person waits: let them retry with a fresh request.
        await this.prisma.payoutAccountChange.update({ where: { id }, data: { status: 'EXPIRED', accountNumber: null } });
      }
      throw e;
    }
    const data = {
      subaccountCode: sub.subaccount_code ?? existing?.subaccountCode,
      bankCode: change.bankCode,
      bankName: change.bankName,
      accountName: change.accountName,
      accountLast4: change.accountLast4,
      status: existing?.status === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE',
      verifiedAt: new Date(),
    };
    const saved = await this.prisma.schoolPaymentAccount.upsert({ where: { schoolId }, create: { schoolId, ...data }, update: data });
    await this.prisma.payoutAccountChange.update({ where: { id }, data: { status: 'APPLIED', appliedAt: new Date(), accountNumber: null } });
    await this.audit.log({
      schoolId,
      actorUserId: change.requestedById,
      action: existing?.subaccountCode ? 'PAYOUT_ACCOUNT_CHANGED' : 'PAYOUT_ACCOUNT_CONNECTED',
      entityType: 'SchoolPaymentAccount',
      entityId: saved.id,
      before: existing?.subaccountCode ? { bankName: existing.bankName, accountLast4: existing.accountLast4, accountName: existing.accountName } : undefined,
      after: { bankName: saved.bankName, accountLast4: saved.accountLast4, accountName: saved.accountName },
    });
    void this.tellOwner(schoolId, change.requestedById, saved, !!existing?.subaccountCode);
    return saved;
  }

  async setPaused(schoolId: string, userId: string, paused: boolean) {
    await this.assertCanManagePayout(schoolId, userId);
    const acc = await this.prisma.schoolPaymentAccount.findUnique({ where: { schoolId } });
    if (!acc?.subaccountCode) throw new BadRequestException('Connect a bank account first.');
    const saved = await this.prisma.schoolPaymentAccount.update({ where: { schoolId }, data: { status: paused ? 'SUSPENDED' : 'ACTIVE' } });
    await this.audit.log({ schoolId, actorUserId: userId, action: paused ? 'ONLINE_PAYMENTS_PAUSED' : 'ONLINE_PAYMENTS_RESUMED', entityType: 'SchoolPaymentAccount', entityId: saved.id });
    return this.accountView(saved);
  }

  async account(schoolId: string, userId?: string) {
    const [acc, canManage, feeKobo, waiting] = await Promise.all([
      this.prisma.schoolPaymentAccount.findUnique({ where: { schoolId } }),
      userId ? this.canManagePayout(schoolId, userId) : Promise.resolve(false),
      this.fees.resolveFeeKobo(schoolId),
      this.prisma.payoutAccountChange.findFirst({
        where: { schoolId, status: { in: ['SCHEDULED', 'APPLYING'] } },
        select: { bankName: true, accountName: true, accountLast4: true, effectiveAt: true, requestedById: true },
      }),
    ]);
    const by = waiting ? await this.prisma.user.findUnique({ where: { id: waiting.requestedById }, select: { firstName: true, lastName: true } }) : null;
    return {
      configured: this.configured,
      feeNaira: feeKobo / 100,
      canManage,
      ...this.accountView(acc),
      pendingChange: waiting
        ? {
            bankName: waiting.bankName,
            accountName: waiting.accountName,
            accountLast4: waiting.accountLast4,
            effectiveAt: waiting.effectiveAt,
            requestedBy: by ? `${by.firstName} ${by.lastName}`.trim() : null,
          }
        : null,
    };
  }

  private accountView(acc: { status: string; bankName: string | null; accountName: string | null; accountLast4: string | null; verifiedAt: Date | null } | null) {
    return {
      status: acc?.status ?? 'NOT_SET_UP',
      bankName: acc?.bankName ?? null,
      accountName: acc?.accountName ?? null,
      accountLast4: acc?.accountLast4 ?? null,
      verifiedAt: acc?.verifiedAt ?? null,
    };
  }

  /** Online payments are open to students when Paystack is configured and the school's account is live. */
  async isEnabled(schoolId: string) {
    if (!this.configured) return false;
    const [acc, policy] = await Promise.all([
      this.prisma.schoolPaymentAccount.findUnique({ where: { schoolId }, select: { status: true, subaccountCode: true } }),
      this.prisma.financePolicy.findUnique({ where: { schoolId }, select: { paymentMethods: true } }),
    ]);
    return acc?.status === 'ACTIVE' && !!acc.subaccountCode && (policy?.paymentMethods ?? ['PAYSTACK']).includes('PAYSTACK');
  }

  private async canManagePayout(schoolId: string, userId: string) {
    const admin = await this.prisma.schoolAdmin.findFirst({ where: { schoolId, userId }, select: { isOwner: true, accessTier: true } });
    return !!admin && (admin.isOwner || admin.accessTier === 'PRINCIPAL');
  }

  private async assertCanManagePayout(schoolId: string, userId: string) {
    if (!(await this.canManagePayout(schoolId, userId))) {
      throw new ForbiddenException('Only the school owner or a principal can change where fees are paid to.');
    }
  }

  private async tellOwner(schoolId: string, actorUserId: string, acc: { bankName: string | null; accountName: string | null; accountLast4: string | null }, changed: boolean) {
    try {
      const [owner, actor, school] = await Promise.all([
        this.prisma.schoolAdmin.findFirst({ where: { schoolId, isOwner: true }, select: { firstName: true, user: { select: { email: true } } } }),
        this.prisma.user.findUnique({ where: { id: actorUserId }, select: { firstName: true, lastName: true } }),
        this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
      ]);
      if (!owner?.user?.email) return;
      await this.email.sendFeeNoticeEmail({
        schoolId,
        schoolName: school?.name ?? 'Your school',
        to: owner.user.email,
        subject: changed ? 'Your fee payout account was changed' : 'Online fee payments are connected',
        heading: changed ? 'Payout account changed' : 'Online payments are on',
        greeting: `Hello ${owner.firstName},`,
        message: `${actor ? `${actor.firstName} ${actor.lastName}`.trim() : 'Someone'} ${changed ? 'changed' : 'connected'} the bank account that online fee payments settle into.\nIf this wasn't expected, change it back from Bursary → Settings straight away.`,
        rows: [
          ['Bank', acc.bankName ?? '—'],
          ['Account name', acc.accountName ?? '—'],
          ['Account', `•••• ${acc.accountLast4 ?? ''}`],
        ],
        cta: { label: 'Review in Bursary settings', path: '/dashboard/school/bursary/settings' },
        tone: changed ? 'warning' : 'success',
      });
    } catch (e) {
      this.logger.warn(`Owner payout email failed: ${(e as Error).message}`);
    }
  }

  /** Who hears about a payout change: the owner, every principal, and whoever asked. */
  private async payoutWatchers(schoolId: string, requesterId: string) {
    const admins = await this.prisma.schoolAdmin.findMany({
      where: { schoolId, OR: [{ isOwner: true }, { accessTier: 'PRINCIPAL' }, { userId: requesterId }] },
      select: { firstName: true, user: { select: { email: true } } },
    });
    const seen = new Set<string>();
    return admins.filter((a) => a.user?.email && !seen.has(a.user.email) && seen.add(a.user.email)).map((a) => ({ name: a.firstName, email: a.user!.email! }));
  }

  private async tellChangeScheduled(
    schoolId: string,
    requesterId: string,
    change: { bankName: string | null; accountName: string; accountLast4: string },
    effectiveAt: Date,
    token: string,
  ) {
    try {
      const [watchers, actor, school, current] = await Promise.all([
        this.payoutWatchers(schoolId, requesterId),
        this.prisma.user.findUnique({ where: { id: requesterId }, select: { firstName: true, lastName: true } }),
        this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
        this.prisma.schoolPaymentAccount.findUnique({ where: { schoolId }, select: { bankName: true, accountLast4: true } }),
      ]);
      const who = actor ? `${actor.firstName} ${actor.lastName}`.trim() : 'Someone';
      const when = effectiveAt.toLocaleString('en-NG', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
      for (const w of watchers) {
        await this.email.sendFeeNoticeEmail({
          schoolId,
          schoolName: school?.name ?? 'Your school',
          to: w.email,
          subject: 'Fee payout account change: check it within 24 hours',
          heading: 'Payout account change requested',
          greeting: `Hello ${w.name},`,
          message: `${who} asked to send online fee payments to a new bank account. To keep fees safe, the switch waits 24 hours. Until ${when}, payments still go to ${current?.bankName ?? 'the current account'} •••• ${current?.accountLast4 ?? ''}.\nIf you don't recognise this, stop it now with the button below. Nothing else is needed.`,
          rows: [
            ['New bank', change.bankName ?? '—'],
            ['Account name', change.accountName],
            ['Account', `•••• ${change.accountLast4}`],
            ['Switches at', when],
          ],
          cta: { label: 'This wasn’t me: stop the change', path: `/payout-change/stop?token=${encodeURIComponent(token)}` },
          tone: 'warning',
        });
      }
    } catch (e) {
      this.logger.warn(`Payout change emails failed: ${(e as Error).message}`);
    }
  }

  private async tellChangeStopped(schoolId: string, change: { requestedById: string; bankName: string | null; accountLast4: string }, via: 'APP' | 'EMAIL_LINK') {
    try {
      const [watchers, school] = await Promise.all([
        this.payoutWatchers(schoolId, change.requestedById),
        this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
      ]);
      for (const w of watchers) {
        await this.email.sendFeeNoticeEmail({
          schoolId,
          schoolName: school?.name ?? 'Your school',
          to: w.email,
          subject: 'The fee payout account change was stopped',
          heading: 'Change stopped',
          greeting: `Hello ${w.name},`,
          message:
            via === 'EMAIL_LINK'
              ? `Someone used the "This wasn't me" link, so fees will keep going to the current account. If a login may have been taken over, change that person's password and review who can manage the bursary.`
              : 'The change was stopped from Bursary settings. Fees keep going to the current account.',
          rows: [['Stopped account', `${change.bankName ?? ''} •••• ${change.accountLast4}`.trim()]],
          cta: { label: 'Review in Bursary settings', path: '/dashboard/school/bursary/settings' },
          tone: 'info',
        });
      }
    } catch (e) {
      this.logger.warn(`Payout stop emails failed: ${(e as Error).message}`);
    }
  }

  // ------------------------------------------------------------------ payout audit

  private payoutCache = new Map<string, { at: number; value: unknown }>();

  private async cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const hit = this.payoutCache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
    const value = await load();
    this.payoutCache.set(key, { at: Date.now(), value });
    if (this.payoutCache.size > 500) this.payoutCache.delete(this.payoutCache.keys().next().value!);
    return value;
  }

  /**
   * Payout history for the school: what Paystack actually paid into the school's bank account
   * (settlements, usually the next business day), what was received but hasn't been paid out yet,
   * and every change to the payout account. Read-only.
   */
  async payouts(schoolId: string) {
    const acc = await this.prisma.schoolPaymentAccount.findUnique({ where: { schoolId } });
    const history = await this.accountHistory(schoolId);
    if (!this.configured || !acc?.subaccountCode) {
      return { connected: false, payouts: [], waiting: { count: 0, amount: 0 }, totals: { paidOut: 0, received: 0 }, history };
    }
    const sub = acc.subaccountCode;
    const since = new Date(Date.now() - 90 * 86_400_000);

    const settlements = await this.cached(`s:${sub}`, 5 * 60_000, () =>
      this.call<PaystackSettlement[]>('GET', `/settlement?subaccount=${encodeURIComponent(sub)}&perPage=100&from=${since.toISOString()}`),
    );
    const payouts = settlements
      .map((s) => ({
        id: String(s.id),
        status: settlementStatus(s.status),
        date: s.settlement_date ?? s.settledAt ?? s.createdAt ?? null,
        amount: (s.effective_amount ?? s.total_amount ?? 0) / 100,
      }))
      .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));

    // Received online but not in any payout yet: recent confirmed payments whose reference
    // isn't in the latest few payouts.
    const recent = await this.prisma.payment.findMany({
      where: { schoolId, collectedBy: 'SCHOOLBUD', status: 'CONFIRMED', paidAt: { gte: new Date(Date.now() - 7 * 86_400_000) } },
      select: { providerRef: true, amount: true },
    });
    let waiting = { count: 0, amount: 0 };
    if (recent.length) {
      const settledRefs = new Set<string>();
      for (const p of payouts.slice(0, 5)) {
        for (const t of await this.settlementTransactions(p.id, sub)) settledRefs.add(t.reference);
      }
      const notYet = recent.filter((p) => p.providerRef && !settledRefs.has(p.providerRef));
      waiting = { count: notYet.length, amount: money(notYet.reduce((s, p) => s + Number(p.amount), 0)) };
    }

    const received = await this.prisma.payment.aggregate({
      where: { schoolId, collectedBy: 'SCHOOLBUD', status: 'CONFIRMED', paidAt: { gte: since } },
      _sum: { amount: true },
    });
    return {
      connected: true,
      payouts,
      waiting,
      totals: {
        paidOut: money(payouts.filter((p) => p.status === 'PAID').reduce((s, p) => s + p.amount, 0)),
        received: money(Number(received._sum.amount ?? 0)),
      },
      history,
    };
  }

  /** The student payments inside one payout, matched to our records by Paystack reference. */
  async payoutDetail(schoolId: string, settlementId: string) {
    const acc = await this.prisma.schoolPaymentAccount.findUnique({ where: { schoolId }, select: { subaccountCode: true } });
    if (!acc?.subaccountCode) throw new NotFoundException('No payout account is connected.');
    if (!/^\d+$/.test(settlementId)) throw new NotFoundException('Payout not found');
    const txs = await this.settlementTransactions(settlementId, acc.subaccountCode);
    const refs = txs.map((t) => t.reference);
    const ours = await this.prisma.payment.findMany({
      where: { schoolId, collectedBy: 'SCHOOLBUD', providerRef: { in: refs } },
      select: {
        providerRef: true,
        amount: true,
        paidAt: true,
        student: { select: { firstName: true, lastName: true, publicId: true } },
        receipt: { select: { id: true, number: true } },
      },
    });
    const byRef = new Map(ours.map((p) => [p.providerRef!, p]));
    // Only this school's own payments are shown: anything we can't match stays out.
    return txs
      .filter((t) => byRef.has(t.reference))
      .map((t) => {
        const p = byRef.get(t.reference)!;
        return {
          reference: t.reference,
          student: p.student ? `${p.student.firstName} ${p.student.lastName}`.trim() : '—',
          studentId: p.student?.publicId ?? null,
          amount: money(p.amount),
          paidAt: p.paidAt,
          receipt: p.receipt,
        };
      });
  }

  private async settlementTransactions(settlementId: string, sub: string) {
    return this.cached(`t:${sub}:${settlementId}`, 30 * 60_000, () =>
      this.call<Array<{ reference: string }>>('GET', `/settlement/${encodeURIComponent(settlementId)}/transactions?perPage=500&subaccount=${encodeURIComponent(sub)}`),
    );
  }

  private async accountHistory(schoolId: string) {
    const rows = await this.prisma.financeAuditLog.findMany({
      where: {
        schoolId,
        action: { in: ['PAYOUT_ACCOUNT_CONNECTED', 'PAYOUT_ACCOUNT_CHANGED', 'ONLINE_PAYMENTS_PAUSED', 'ONLINE_PAYMENTS_RESUMED'] },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    const ids = [...new Set(rows.map((r) => r.actorUserId).filter((x): x is string => !!x))];
    const users = ids.length ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } }) : [];
    const name = new Map(users.map((u) => [u.id, `${u.firstName} ${u.lastName}`.trim()]));
    return rows.map((r) => ({
      id: r.id,
      action: r.action,
      at: r.createdAt,
      by: r.actorUserId ? name.get(r.actorUserId) ?? 'Someone' : 'Schoolbud',
      before: (r.before as { bankName?: string; accountLast4?: string; accountName?: string } | null) ?? null,
      after: (r.after as { bankName?: string; accountLast4?: string; accountName?: string } | null) ?? null,
    }));
  }

  // ------------------------------------------------------------------ student checkout

  async quote(schoolId: string, amount: number) {
    const c = onlineCharge(Math.round(amount * 100), await this.fees.resolveFeeKobo(schoolId), this.rate);
    return { amount, fee: c.feeKobo / 100, total: c.totalKobo / 100 };
  }

  /** What the student page needs to work the fee out live as they type. */
  async feeRule(schoolId: string) {
    return { platform: (await this.fees.resolveFeeKobo(schoolId)) / 100, ...this.rate };
  }

  async checkout(schoolId: string, studentId: string, userId: string, dto: { amount: number; invoiceId?: string }) {
    if (!(await this.isEnabled(schoolId))) throw new BadRequestException('Online payment is not available at your school yet.');
    const amount = Math.round(dto.amount * 100) / 100;
    if (!(amount >= MIN_PAYMENT)) throw new BadRequestException(`The smallest online payment is ₦${MIN_PAYMENT}.`);

    const owing = await this.prisma.invoice.aggregate({
      where: { schoolId, studentId, status: { in: ['ISSUED', 'PARTIALLY_PAID'] }, ...(dto.invoiceId ? { id: dto.invoiceId } : {}) },
      _sum: { balance: true },
    });
    const max = Number(owing._sum.balance ?? 0);
    if (max <= 0) throw new BadRequestException(dto.invoiceId ? 'That bill is already paid.' : 'You have nothing to pay right now.');
    if (amount > max + 0.001) throw new BadRequestException(`You can pay at most ₦${max.toLocaleString('en-NG')} here.`);

    const [acc, student, school, platformKobo] = await Promise.all([
      this.prisma.schoolPaymentAccount.findUnique({ where: { schoolId }, select: { subaccountCode: true } }),
      this.prisma.student.findUnique({ where: { id: studentId }, select: { firstName: true, lastName: true, user: { select: { email: true } } } }),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
      this.fees.resolveFeeKobo(schoolId),
    ]);
    const charge = onlineCharge(Math.round(amount * 100), platformKobo, this.rate);
    const { totalKobo, feeKobo } = charge;
    // Schoolbud's share of any Schoolbud line this payment settles rides the same split.
    // So does the Bud line: all of it is Schoolbud's.
    const { shareKobo, lateKobo, budKobo } = this.schoolbudLine.splitLive()
      ? await this.schoolbudShareKobo(schoolId, studentId, Math.round(amount * 100), dto.invoiceId)
      : { shareKobo: 0, lateKobo: 0, budKobo: 0 };
    const reference = `${REF_PREFIX}${randomBytes(9).toString('hex')}`;

    const payment = await this.prisma.payment.create({
      data: {
        schoolId,
        studentId,
        amount: new D(amount),
        channel: 'PAYSTACK',
        status: 'PENDING',
        collectedBy: 'SCHOOLBUD',
        grossAmount: new D(totalKobo / 100),
        platformFee: new D(platformKobo / 100),
        providerFee: new D(charge.paystackKobo / 100),
        schoolbudShare: new D(shareKobo / 100),
        schoolbudLateShare: new D(lateKobo / 100),
        budShare: new D(budKobo / 100),
        providerRef: reference,
        payerName: student ? `${student.firstName} ${student.lastName}`.trim() : null,
        narration: dto.invoiceId ? `invoice:${dto.invoiceId}` : null,
        paidAt: new Date(),
        recordedById: userId,
        recordedByRole: 'STUDENT',
      },
    });

    const base = await this.portals.getSchoolFrontendUrl(schoolId);
    try {
      const init = await this.call<{ authorization_url: string; access_code: string; reference: string }>('POST', '/transaction/initialize', {
        email: student?.user?.email || `fees+${studentId}@myschoolbud.com`,
        amount: totalKobo,
        currency: 'NGN',
        reference,
        subaccount: acc!.subaccountCode,
        transaction_charge: feeKobo + shareKobo + budKobo,
        bearer: 'account',
        callback_url: `${base}/dashboard/student/fees?paid=${reference}`,
        channels: ['card', 'bank', 'ussd', 'bank_transfer'],
        metadata: {
          product: 'SCHOOL_FEES',
          schoolId,
          studentId,
          paymentId: payment.id,
          invoiceId: dto.invoiceId ?? null,
          schoolbudShareKobo: shareKobo,
          budShareKobo: budKobo,
          custom_fields: [
            { display_name: 'School', variable_name: 'school', value: school?.name ?? '' },
            { display_name: 'Student', variable_name: 'student', value: payment.payerName ?? '' },
            { display_name: 'Toward fees', variable_name: 'toward_fees', value: `NGN ${amount.toLocaleString('en-NG')}` },
          ],
        },
      });
      return { reference, authorizationUrl: init.authorization_url, accessCode: init.access_code, amount, fee: feeKobo / 100, total: totalKobo / 100 };
    } catch (e) {
      await this.prisma.payment.update({ where: { id: payment.id }, data: { status: 'REJECTED', rejectionReason: 'Could not start the payment' } });
      throw e;
    }
  }

  /**
   * How much of a payment would settle Schoolbud's share of Schoolbud lines, using the same plan
   * confirmation will use (the chosen bill first, then oldest due; the line first in each bill).
   */
  private async schoolbudShareKobo(
    schoolId: string,
    studentId: string,
    amountKobo: number,
    invoiceId?: string,
  ): Promise<{ shareKobo: number; lateKobo: number; budKobo: number }> {
    const open = await this.prisma.invoice.findMany({
      where: { schoolId, studentId, status: { in: ['ISSUED', 'PARTIALLY_PAID'] } },
      orderBy: [{ dueDate: 'asc' }, { issuedAt: 'asc' }],
      select: { id: true, balance: true, lines: { orderBy: { sortOrder: 'asc' }, select: { id: true, amount: true, amountPaid: true, accepted: true, isSchoolbudLine: true, isBudLine: true } } },
    });
    const sbLineIds = open.flatMap((i) => i.lines.filter((l) => l.isSchoolbudLine).map((l) => l.id));
    if (!sbLineIds.length && !open.some((i) => i.lines.some((l) => l.isBudLine))) return { shareKobo: 0, lateKobo: 0, budKobo: 0 };
    const [charges, late] = await Promise.all([
      this.prisma.schoolbudLineCharge.findMany({ where: { invoiceLineId: { in: sbLineIds } }, select: { invoiceLineId: true, share: true } }),
      this.schoolbudLine.lateLines(schoolId, studentId, sbLineIds),
    ]);
    const share = new Map(charges.map((c) => [c.invoiceLineId, toKobo(c.share)]));
    open.sort((a, b) => (a.id === invoiceId ? -1 : b.id === invoiceId ? 1 : 0));
    const plan = planAllocation(
      open.map((inv) => ({
        id: inv.id,
        balanceKobo: toKobo(inv.balance),
        lines: inv.lines.map((l) => ({
          id: l.id,
          amountKobo: toKobo(l.amount),
          paidKobo: toKobo(l.amountPaid),
          accepted: l.accepted,
          isSchoolbudLine: l.isSchoolbudLine,
          isBudLine: l.isBudLine,
          shareKobo: share.get(l.id) ?? 0,
          late: late.has(l.id),
        })),
      })),
      amountKobo,
    );
    return { shareKobo: plan.schoolbudShareKobo, lateKobo: plan.schoolbudLateShareKobo, budKobo: plan.budShareKobo };
  }

  /** The return page asks after its reference: confirm it if Paystack says it's paid. */
  async verifyForStudent(schoolId: string, studentId: string, reference: string) {
    const p = await this.prisma.payment.findFirst({ where: { schoolId, studentId, providerRef: reference, collectedBy: 'SCHOOLBUD' } });
    if (!p) throw new NotFoundException('Payment not found');
    if (p.status === 'PENDING') {
      const tx = await this.call<PaystackTx>('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
      await this.settle(tx);
    }
    const after = await this.prisma.payment.findUnique({ where: { id: p.id }, include: { receipt: { select: { id: true, number: true } } } });
    return {
      status: after!.status,
      amount: money(after!.amount),
      receipt: after!.receipt ? { id: after!.receipt.id, number: after!.receipt.number } : null,
      reason: after!.rejectionReason,
    };
  }

  // ------------------------------------------------------------------ admission application fee

  /** Start paying an application fee: settles to the school's subaccount like fees, payer covers the charges. */
  async startApplicationFee(
    schoolId: string,
    dto: { applicationId: string; amount: number; email: string; payer: string; callbackUrl: string },
  ) {
    if (!(await this.isEnabled(schoolId))) throw new BadRequestException('This school can’t take payments online right now. Please contact them.');
    const [acc, school, platformKobo] = await Promise.all([
      this.prisma.schoolPaymentAccount.findUnique({ where: { schoolId }, select: { subaccountCode: true } }),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
      this.fees.resolveFeeKobo(schoolId),
    ]);
    const { totalKobo, feeKobo } = onlineCharge(Math.round(dto.amount * 100), platformKobo, this.rate);
    const reference = `${APPLICATION_FEE_REF_PREFIX}${randomBytes(9).toString('hex')}`;
    const init = await this.call<{ authorization_url: string; access_code: string }>('POST', '/transaction/initialize', {
      email: dto.email,
      amount: totalKobo,
      currency: 'NGN',
      reference,
      subaccount: acc!.subaccountCode,
      transaction_charge: feeKobo,
      bearer: 'account',
      callback_url: dto.callbackUrl,
      channels: ['card', 'bank', 'ussd', 'bank_transfer'],
      metadata: {
        product: 'APPLICATION_FEE',
        schoolId,
        applicationId: dto.applicationId,
        amountKobo: Math.round(dto.amount * 100),
        custom_fields: [
          { display_name: 'School', variable_name: 'school', value: school?.name ?? '' },
          { display_name: 'Application for', variable_name: 'applicant', value: dto.payer },
        ],
      },
    });
    return { reference, authorizationUrl: init.authorization_url, amount: dto.amount, fee: feeKobo / 100, total: totalKobo / 100 };
  }

  /**
   * Ask Paystack about an application-fee charge (never trusts the caller). When it is paid in
   * full, admissions hears about it; safe to call any number of times.
   */
  async confirmApplicationFee(reference: string): Promise<ApplicationFeePaid | null> {
    if (!reference.startsWith(APPLICATION_FEE_REF_PREFIX)) return null;
    const tx = await this.call<PaystackTx>('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
    const applicationId = typeof tx.metadata?.applicationId === 'string' ? tx.metadata.applicationId : null;
    const wanted = Number(tx.metadata?.amountKobo ?? 0);
    if (tx.status !== 'success' || tx.currency !== 'NGN' || !applicationId || !(tx.amount >= wanted)) return null;
    const paid: ApplicationFeePaid = { reference, applicationId, paidKobo: wanted, paidAt: tx.paid_at ? new Date(tx.paid_at) : new Date() };
    await this.events.emitAsync(APPLICATION_FEE_PAID_EVENT, paid);
    return paid;
  }

  // ------------------------------------------------------------------ webhook

  @OnEvent(SCHOOL_FEE_PAYSTACK_EVENT, { async: true, promisify: true })
  async onPaystackEvent(payload: { event: string; data: PaystackTx }) {
    // Admission application fees: no Payment row, no ledger; admissions records them
    if (String(payload.data?.reference ?? '').startsWith(APPLICATION_FEE_REF_PREFIX)) {
      if (payload.event === 'charge.success') await this.confirmApplicationFee(payload.data.reference);
      else if (payload.event === 'refund.processed') this.logger.warn(`Application fee ${payload.data.reference} was refunded on Paystack`);
      return;
    }
    try {
      if (payload.event === 'charge.success') {
        // Never trust the webhook body alone: re-read the transaction from Paystack.
        const tx = await this.call<PaystackTx>('GET', `/transaction/verify/${encodeURIComponent(payload.data.reference)}`);
        await this.settle(tx);
      } else if (payload.event === 'charge.failed') {
        await this.prisma.payment.updateMany({
          where: { providerRef: payload.data.reference, collectedBy: 'SCHOOLBUD', status: 'PENDING' },
          data: { status: 'REJECTED', rejectionReason: payload.data.gateway_response || 'Payment failed' },
        });
      } else if (payload.event === 'refund.processed') {
        await this.onRefunded(payload.data.reference);
      }
    } catch (e) {
      this.logger.error(`School-fee webhook ${payload.event} ${payload.data?.reference} failed: ${(e as Error).message}`);
      throw e; // let Paystack retry
    }
  }

  /**
   * Paystack refunded a school-fee payment. Never trusts the webhook alone: asks Paystack for the
   * transaction's processed refunds. Refunded in full (at least what went toward fees): the payment
   * is undone in the app, with the Schoolbud and Bud line money taken back. A partial refund is
   * only recorded for the bursar to settle by hand, since which fee it came off isn't known.
   */
  async onRefunded(reference: string) {
    const p = await this.prisma.payment.findFirst({ where: { providerRef: reference, collectedBy: 'SCHOOLBUD' } });
    if (!p) {
      this.logger.warn(`Paystack refund for ${reference}: no school-fee payment`);
      return;
    }
    if (p.status === 'REVERSED') return;
    // Paystack lists refunds by transaction id, not reference (a reference returns an empty list).
    const tx = await this.call<PaystackTx & { id?: number }>('GET', `/transaction/verify/${encodeURIComponent(reference)}`).catch((e) => {
      this.logger.error(`Paystack verify for refunded ${reference} failed: ${(e as Error).message}`);
      return null;
    });
    if (!tx?.id) throw new Error('Could not confirm the refund with Paystack'); // Paystack retries the webhook
    const refunds = await this.call<Array<{ amount: number; status: string; currency?: string }>>('GET', `/refund?transaction=${tx.id}`).catch((e) => {
      this.logger.error(`Paystack refund check for ${reference} failed: ${(e as Error).message}`);
      return null;
    });
    if (!refunds) throw new Error('Could not confirm the refund with Paystack');
    let refundedKobo = (Array.isArray(refunds) ? refunds : [])
      .filter((r) => r.status === 'processed')
      .reduce((t, r) => t + Number(r.amount || 0), 0);
    // Second opinion: a fully refunded transaction reads as "reversed" on verify.
    if (refundedKobo <= 0 && tx.status === 'reversed') refundedKobo = Number(tx.amount || 0);
    if (refundedKobo <= 0) {
      this.logger.warn(`Paystack refund for ${reference}: Paystack shows no processed refund yet`);
      return;
    }
    const towardFeesKobo = Math.round(Number(p.amount) * 100);
    if (refundedKobo + 1 < towardFeesKobo) {
      await this.audit.log({
        schoolId: p.schoolId,
        actorUserId: null,
        action: 'ONLINE_PAYMENT_PART_REFUNDED',
        entityType: 'Payment',
        entityId: p.id,
        after: { reference, refunded: refundedKobo / 100, amount: Number(p.amount) },
      });
      this.logger.warn(`Paystack ${reference}: part refund of ${refundedKobo / 100} on ${Number(p.amount)}; left for the bursar`);
      return;
    }
    const undone = await this.payments.reverseRefunded(p.schoolId, p.id, `Refunded through Paystack (₦${(refundedKobo / 100).toLocaleString('en-NG')})`);
    if (undone) {
      await this.audit.log({ schoolId: p.schoolId, actorUserId: null, action: 'ONLINE_PAYMENT_REFUNDED', entityType: 'Payment', entityId: p.id, after: { reference, refunded: refundedKobo / 100 } });
    }
  }

  /** Confirm a PENDING online payment from a verified Paystack transaction. Idempotent. */
  private async settle(tx: PaystackTx) {
    const p = await this.prisma.payment.findFirst({ where: { providerRef: tx.reference, collectedBy: 'SCHOOLBUD' } });
    if (!p) {
      this.logger.warn(`Paystack reference ${tx.reference} has no school-fee payment`);
      return;
    }
    if (p.status !== 'PENDING') return; // already handled (webhook and return page race)

    if (tx.status !== 'success') {
      if (['failed', 'abandoned', 'reversed'].includes(tx.status)) {
        await this.prisma.payment.updateMany({ where: { id: p.id, status: 'PENDING' }, data: { status: 'REJECTED', rejectionReason: tx.gateway_response || `Payment ${tx.status}` } });
      }
      return;
    }
    const expectedKobo = Math.round(Number(p.grossAmount ?? 0) * 100);
    if (tx.currency !== 'NGN' || tx.amount < expectedKobo) {
      this.logger.error(`Paystack ${tx.reference}: paid ${tx.amount} ${tx.currency}, expected ${expectedKobo} NGN — held for review`);
      await this.prisma.payment.update({ where: { id: p.id }, data: { status: 'DISPUTED', rejectionReason: `Paid ${tx.amount / 100} ${tx.currency}; expected ${expectedKobo / 100} NGN` } });
      return;
    }

    // The payer covered Paystack's charge, so the school nets the full amount. If Paystack charged
    // more than we priced in (e.g. a foreign card), the difference comes out of Schoolbud's fee.
    const providerFee = (tx.fees ?? 0) / 100;
    if (providerFee > Number(p.providerFee) + 0.01) {
      this.logger.warn(`Paystack ${tx.reference}: charged ₦${providerFee}, priced ₦${Number(p.providerFee)}; Schoolbud absorbs the difference`);
    }
    const share = Number(p.schoolbudShare ?? 0) + Number(p.budShare ?? 0);
    const confirmed = await this.payments.confirmOnline(p.schoolId, p.id, {
      paidAt: tx.paid_at ? new Date(tx.paid_at) : new Date(),
      providerFee,
      // Schoolbud's share of the line went to Schoolbud in the split; the school nets the rest.
      schoolNet: Math.round((Number(p.amount) - share) * 100) / 100,
    });
    if (confirmed && Number(p.schoolbudShare ?? 0) - Number(p.schoolbudLateShare ?? 0) > 0) this.events.emit(SCHOOLBUD_LINE_CREDIT_EVENT, { schoolId: p.schoolId });
    if (confirmed) {
      await this.audit.log({ schoolId: p.schoolId, actorUserId: null, action: 'ONLINE_PAYMENT_CONFIRMED', entityType: 'Payment', entityId: p.id, after: { reference: tx.reference, amount: tx.amount, fees: tx.fees } });
      void this.notifier.paymentConfirmed(p.schoolId, p.id);
    }
  }

  /** Checkouts nobody finished: close them after a day so they never look like money owed to anyone. */
  @Cron('30 3 * * *', { timeZone: 'Africa/Lagos' })
  async expireAbandoned() {
    const r = await this.prisma.payment.updateMany({
      where: { collectedBy: 'SCHOOLBUD', status: 'PENDING', createdAt: { lt: new Date(Date.now() - 24 * 3_600_000) } },
      data: { status: 'REJECTED', rejectionReason: 'Checkout not completed' },
    });
    if (r.count) this.logger.log(`Closed ${r.count} abandoned online checkout(s)`);
  }

  // ------------------------------------------------------------------ http

  private async call<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
    if (!this.secret) throw new ServiceUnavailableException('Online payments are not configured on this server.');
    let res: Response;
    try {
      res = await fetch(`${PAYSTACK}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.secret}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new ServiceUnavailableException(`Paystack could not be reached: ${(e as Error).message}`);
    }
    const json = (await res.json().catch(() => null)) as PaystackEnvelope<T> | null;
    if (!res.ok || !json?.status) {
      const msg = json?.message || `Paystack error ${res.status}`;
      this.logger.warn(`Paystack ${method} ${path.split('?')[0]} → ${res.status}: ${msg}`);
      if (res.status >= 500) throw new ServiceUnavailableException('Paystack is having trouble. Try again in a moment.');
      if (res.status === 429) {
        throw new HttpException(
          this.testMode
            ? 'Paystack test mode allows only 3 real bank lookups a day, and they are used up. Pick “Paystack Test Bank” to keep testing, or try again tomorrow.'
            : 'Too many lookups at Paystack just now. Wait a minute and try again.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new BadRequestException(msg);
    }
    return json.data;
  }
}

interface PaystackTx {
  reference: string;
  status: string;
  amount: number;
  currency: string;
  fees?: number | null;
  paid_at?: string | null;
  gateway_response?: string | null;
  metadata?: Record<string, unknown> | null;
}

interface PaystackSettlement {
  id: number | string;
  status: string;
  total_amount?: number;
  effective_amount?: number;
  settlement_date?: string | null;
  settledAt?: string | null;
  createdAt?: string | null;
}

/** Paystack: success | processing | pending | failed. */
const settlementStatus = (s: string): 'PAID' | 'ON_THE_WAY' | 'FAILED' =>
  s === 'success' ? 'PAID' : s === 'failed' ? 'FAILED' : 'ON_THE_WAY';

export const isSchoolFeeReference =(ref: unknown) => typeof ref === 'string' && ref.startsWith(REF_PREFIX);
