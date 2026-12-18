import { Injectable, Logger } from '@nestjs/common';
import { PAID_SCHOOL } from './bursary-access.service';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { AdminAccessTier, PermissionResource, PermissionType } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { EmailService } from '../email/email.service';
import { SchoolSettingsService } from '../school-settings/school-settings.service';
import { CreateNotificationInput, NotificationInboxService } from '../notification/notification-inbox.service';

const STUDENT_FEES = '/dashboard/student/fees';
const DAY = 86_400_000;

const naira = (n: number) =>
  new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', maximumFractionDigits: n % 1 ? 2 : 0 }).format(n);
const shortDate = (d: Date) => new Intl.DateTimeFormat('en-NG', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' }).format(d);
const longDate = (d: Date) =>
  new Intl.DateTimeFormat('en-NG', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Africa/Lagos' }).format(d);
/**
 * The instant today began in Lagos (UTC+1, no daylight saving). Due dates are stored as Lagos
 * midnight, so day arithmetic from here lands on the dates people see.
 */
const lagosToday = () => new Date(new Date(new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date())).getTime() - 3_600_000);

export interface ReminderRule {
  id: string;
  pocketId: string | null;
  offsetDays: number;
  repeatEveryDays: number | null;
  repeatUntilDays: number | null;
  message: string | null;
}

/** Used for a school that has never edited its reminders. */
export const DEFAULT_REMINDER_RULES: ReminderRule[] = [
  { id: 'default-before', pocketId: null, offsetDays: -3, repeatEveryDays: null, repeatUntilDays: null, message: null },
  { id: 'default-after', pocketId: null, offsetDays: 1, repeatEveryDays: 14, repeatUntilDays: 57, message: null },
];

export interface IssuedBill {
  studentId: string;
  amount: number;
  dueDate: Date;
}

/** One student's changed bill after a fee plan price change. */
export interface PriceNotice {
  studentId: string;
  /** "Tuition ₦120,000 → ₦135,000", "Sports levy added · ₦5,000" */
  lines: string[];
  balance: number;
  title: string;
}

/** An owing bill, as reminders see it. */
export interface OwingBill {
  schoolId: string;
  studentId: string;
  title: string;
  balance: number;
  dueDate: Date;
  pocketId: string | null;
}

interface Audience {
  userId: string;
  firstName: string;
  fullName: string;
  email: string | null;
  guardianEmails: string[];
}

interface SchoolPrefs {
  name: string;
  /** Students may see fees at all (FinancePolicy.feeVisibleToStudents). */
  students: boolean;
  inAppChannel: boolean;
  email: boolean;
  guardians: boolean;
  /** The school's "Fee due" notification switch. */
  feeDue: boolean;
}

type Kind = 'bill' | 'reminder' | 'receipt' | 'reversal' | 'rejected';

interface Message {
  subject: string;
  heading: string;
  studentMessage: string;
  guardianMessage: string;
  rows?: Array<[string, string]>;
  cta: { label: string; path: string };
  tone?: 'info' | 'success' | 'warning';
}

/**
 * Tells students, guardians and bursary staff about money events: new bills, receipts, rejected
 * proofs, reversals, proofs waiting for review, and reminders (scheduled or sent by hand).
 *
 * Channels: the inbox (+ push) for students and staff; email for students and guardians.
 * Guardians are contact records only (parents are on ice): their emails carry no link or login.
 * Students only hear about fees when the school shows fees to students.
 *
 * Best-effort throughout: a failed notification is logged and never fails the money operation
 * that triggered it. Callers fire and forget.
 */
@Injectable()
export class BursaryNotifierService {
  private readonly logger = new Logger(BursaryNotifierService.name);
  private readonly outbox: Array<() => Promise<void>> = [];
  private draining = false;
  private readonly emailsPerSecond: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly inbox: NotificationInboxService,
    private readonly email: EmailService,
    private readonly settings: SchoolSettingsService,
    config: ConfigService,
  ) {
    // Resend's default limit is 2 requests a second.
    this.emailsPerSecond = Math.max(1, Number(config.get('FEE_EMAILS_PER_SECOND')) || 2);
  }

  // ------------------------------------------------------------------ events

  /** A run of new bills (a fee plan billing a term, a structure being published, late enrollees). */
  async billsIssued(schoolId: string, title: string, bills: IssuedBill[]) {
    if (!bills.length) return;
    await this.safely('bills issued', async () => {
      const prefs = await this.prefs(schoolId);
      if (!prefs.feeDue) return;
      const people = await this.audience(bills.map((b) => b.studentId));
      const fee = title.split(' · ')[0];
      const inbox: CreateNotificationInput[] = [];
      for (const b of bills) {
        const who = people.get(b.studentId);
        if (!who) continue;
        if (prefs.students && prefs.inAppChannel) {
          inbox.push({
            userId: who.userId,
            schoolId,
            role: 'STUDENT',
            type: 'FEE_BILL_ISSUED',
            title: `New bill: ${title}`,
            body: `${naira(b.amount)} is due by ${shortDate(b.dueDate)}. Tap to see what it covers.`,
            link: STUDENT_FEES,
            metadata: { kind: 'bill' },
          });
        }
        this.queueEmails(schoolId, prefs, who, 'bill', {
          subject: `${fee}: ${naira(b.amount)} due ${shortDate(b.dueDate)}`,
          heading: title,
          studentMessage: `Your bill is ready. Please pay ${naira(b.amount)} by ${longDate(b.dueDate)}.`,
          guardianMessage: `${who.firstName}'s bill is ready. ${naira(b.amount)} is due by ${longDate(b.dueDate)}.`,
          rows: [
            ['Amount', naira(b.amount)],
            ['Due', longDate(b.dueDate)],
          ],
          cta: { label: 'See the bill', path: STUDENT_FEES },
        });
      }
      await this.inbox.createManyAndFanOut(schoolId, inbox);
    });
  }

  /** A fee plan's prices changed on bills already sent: each student hears their own changes. */
  async pricesChangedNow(schoolId: string, planName: string, notices: PriceNotice[]) {
    if (!notices.length) return;
    await this.safely('prices changed', async () => {
      const prefs = await this.prefs(schoolId);
      if (!prefs.feeDue) return;
      const people = await this.audience(notices.map((n) => n.studentId));
      const inbox: CreateNotificationInput[] = [];
      for (const n of notices) {
        const who = people.get(n.studentId);
        if (!who) continue;
        const summary = n.lines.join('; ');
        if (prefs.students && prefs.inAppChannel) {
          inbox.push({
            userId: who.userId,
            schoolId,
            role: 'STUDENT',
            type: 'FEE_BILL_ISSUED',
            title: `${planName}: your bill changed`,
            body: `${summary}. You now owe ${naira(n.balance)} on this bill.`,
            link: STUDENT_FEES,
            metadata: { kind: 'price-change' },
          });
        }
        this.queueEmails(schoolId, prefs, who, 'bill', {
          subject: `${planName}: your bill has changed`,
          heading: n.title,
          studentMessage: `The school updated the prices on ${planName}. Your bill now reflects this.`,
          guardianMessage: `The school updated the prices on ${planName}. ${who.firstName}'s bill now reflects this.`,
          rows: [...n.lines.map((l) => ['Change', l] as [string, string]), ['Balance now', naira(n.balance)]],
          cta: { label: 'See the bill', path: STUDENT_FEES },
        });
      }
      await this.inbox.createManyAndFanOut(schoolId, inbox);
    });
  }

  /** A fee plan's prices change from a future bill: students on the plan hear what changes for them. */
  async pricesChangingSoon(schoolId: string, planName: string, startsLabel: string, notices: Array<{ studentId: string; lines: string[] }>) {
    if (!notices.length) return;
    await this.safely('prices changing', async () => {
      const prefs = await this.prefs(schoolId);
      if (!prefs.feeDue) return;
      const people = await this.audience(notices.map((n) => n.studentId));
      const from = startsLabel.charAt(0).toUpperCase() + startsLabel.slice(1);
      const inbox: CreateNotificationInput[] = [];
      for (const n of notices) {
        const who = people.get(n.studentId);
        if (!who) continue;
        if (prefs.students && prefs.inAppChannel) {
          inbox.push({
            userId: who.userId,
            schoolId,
            role: 'STUDENT',
            type: 'FEE_BILL_ISSUED',
            title: `${planName}: new prices from ${startsLabel}`,
            body: n.lines.join('; '),
            link: STUDENT_FEES,
            metadata: { kind: 'price-notice' },
          });
        }
        this.queueEmails(schoolId, prefs, who, 'bill', {
          subject: `${planName}: new prices from ${startsLabel}`,
          heading: `${planName} · from ${startsLabel}`,
          studentMessage: `${from}, these fees change. Bills already sent stay as they are.`,
          guardianMessage: `${from}, these fees change for ${who.firstName}. Bills already sent stay as they are.`,
          rows: n.lines.map((l) => ['Change', l] as [string, string]),
          cta: { label: 'See your fees', path: STUDENT_FEES },
        });
      }
      await this.inbox.createManyAndFanOut(schoolId, inbox);
    });
  }

  /** Someone asked to change bills already sent: the owner and principals are asked to approve. */
  async priceChangeNeedsApproval(schoolId: string, requesterId: string, pocketId: string, planName: string) {
    await this.safely('price change approval', async () => {
      const [approvers, requester] = await Promise.all([
        this.prisma.schoolAdmin.findMany({ where: { schoolId, OR: [{ isOwner: true }, { accessTier: AdminAccessTier.PRINCIPAL }] }, select: { userId: true } }),
        this.prisma.user.findUnique({ where: { id: requesterId }, select: { firstName: true, lastName: true } }),
      ]);
      const who = requester ? `${requester.firstName ?? ''} ${requester.lastName ?? ''}`.trim() : 'Someone';
      const ids = [...new Set(approvers.map((a) => a.userId))].filter((id) => id && id !== requesterId);
      await this.inbox.createManyAndFanOut(
        schoolId,
        ids.map((userId) => ({
          userId,
          schoolId,
          role: 'SCHOOL_ADMIN',
          type: 'FEE_PRICE_APPROVAL',
          title: `Approve a price change: ${planName}`,
          body: `${who} wants to change prices on bills already sent. Review it before anything changes.`,
          link: `/dashboard/school/bursary/plans/${pocketId}`,
          metadata: { kind: 'price-approval' },
        })),
      );
    });
  }

  /** The session ends soon: time to agree next session's prices. */
  async priceReviewDue(schoolId: string, sessionName: string, plans: number) {
    await this.safely('price review due', async () => {
      const approvers = await this.prisma.schoolAdmin.findMany({ where: { schoolId, OR: [{ isOwner: true }, { accessTier: AdminAccessTier.PRINCIPAL }] }, select: { userId: true } });
      await this.inbox.createManyAndFanOut(
        schoolId,
        [...new Set(approvers.map((a) => a.userId))].filter(Boolean).map((userId) => ({
          userId,
          schoolId,
          role: 'SCHOOL_ADMIN',
          type: 'FEE_PRICE_REVIEW',
          title: 'Review fees for next session',
          body: `${sessionName} ends soon. Check the prices on your ${plans} fee plan${plans === 1 ? '' : 's'} in one place before the new session bills.`,
          link: '/dashboard/school/bursary/plans/review',
          metadata: { kind: 'price-review' },
        })),
      );
    });
  }

  /** A payment was confirmed (recorded by the bursar, or a student's proof approved). */
  async paymentConfirmed(schoolId: string, paymentId: string) {
    await this.safely('payment confirmed', async () => {
      const p = await this.prisma.payment.findFirst({
        where: { id: paymentId, schoolId },
        select: { amount: true, studentId: true, receipt: { select: { id: true, number: true } } },
      });
      if (!p) return;
      const [prefs, people, balance] = await Promise.all([this.prefs(schoolId), this.audience([p.studentId]), this.studentBalance(schoolId, p.studentId)]);
      const who = people.get(p.studentId);
      if (!who) return;
      const amount = naira(Number(p.amount));
      const left = balance > 0 ? `${naira(balance)} is still owed.` : 'All fees are now paid. Thank you!';
      const link = p.receipt ? `${STUDENT_FEES}/receipts/${p.receipt.id}` : STUDENT_FEES;
      if (prefs.students && prefs.inAppChannel) {
        await this.inbox.createAndFanOut({
          userId: who.userId,
          schoolId,
          role: 'STUDENT',
          type: 'FEE_PAYMENT_CONFIRMED',
          title: `Payment received: ${amount}`,
          body: `${p.receipt ? `Receipt ${p.receipt.number}. ` : ''}${balance > 0 ? `You still owe ${naira(balance)}.` : 'Your fees are fully paid.'}`,
          link,
          metadata: { kind: 'payment', paymentId },
        });
      }
      this.queueEmails(schoolId, prefs, who, 'receipt', {
        subject: `Payment received: ${amount}${p.receipt ? ` (${p.receipt.number})` : ''}`,
        heading: `${amount} received`,
        studentMessage: `Thank you. ${left}`,
        guardianMessage: `We've received ${amount} towards ${who.firstName}'s fees. ${left}`,
        rows: [
          ['Amount', amount],
          ...(p.receipt ? ([['Receipt', p.receipt.number]] as Array<[string, string]>) : []),
          ['Balance', balance > 0 ? naira(balance) : 'Fully paid'],
        ],
        cta: { label: 'View receipt', path: link },
        tone: 'success',
      });
    });
  }

  async proofRejected(schoolId: string, paymentId: string, reason: string) {
    await this.safely('proof rejected', async () => {
      const p = await this.prisma.payment.findFirst({ where: { id: paymentId, schoolId }, select: { amount: true, studentId: true } });
      if (!p) return;
      const [prefs, people] = await Promise.all([this.prefs(schoolId), this.audience([p.studentId])]);
      const who = people.get(p.studentId);
      if (!who) return;
      const amount = naira(Number(p.amount));
      if (prefs.inAppChannel) {
        await this.inbox.createAndFanOut({
          userId: who.userId,
          schoolId,
          role: 'STUDENT',
          type: 'FEE_PROOF_REJECTED',
          title: `Payment of ${amount} wasn't accepted`,
          body: `The bursary said: “${reason}”. Check the details and send the proof again.`,
          link: STUDENT_FEES,
          metadata: { kind: 'payment', paymentId },
        });
      }
      // The student uploaded it (so they can see fees), and only they hear back.
      this.queueEmails(schoolId, { ...prefs, students: true, guardians: false }, who, 'rejected', {
        subject: `Your payment proof of ${amount} wasn't accepted`,
        heading: 'Payment proof not accepted',
        studentMessage: `The bursary couldn't confirm your payment of ${amount}. They said: “${reason}”\nCheck the details and upload the proof again.`,
        guardianMessage: '',
        cta: { label: 'Upload again', path: STUDENT_FEES },
        tone: 'warning',
      });
    });
  }

  async paymentReversed(schoolId: string, paymentId: string, reason: string) {
    await this.safely('payment reversed', async () => {
      const p = await this.prisma.payment.findFirst({
        where: { id: paymentId, schoolId },
        select: { amount: true, studentId: true, receipt: { select: { number: true } } },
      });
      if (!p) return;
      const [prefs, people] = await Promise.all([this.prefs(schoolId), this.audience([p.studentId])]);
      const who = people.get(p.studentId);
      if (!who) return;
      const amount = naira(Number(p.amount));
      if (prefs.students && prefs.inAppChannel) {
        await this.inbox.createAndFanOut({
          userId: who.userId,
          schoolId,
          role: 'STUDENT',
          type: 'FEE_PAYMENT_REVERSED',
          title: `A payment of ${amount} was reversed`,
          body: `Reason: ${reason}. Its receipt is no longer valid and your balance has been updated.`,
          link: STUDENT_FEES,
          metadata: { kind: 'payment', paymentId },
        });
      }
      this.queueEmails(schoolId, prefs, who, 'reversal', {
        subject: `Payment of ${amount} reversed`,
        heading: 'A payment was reversed',
        studentMessage: `The bursary reversed a payment of ${amount}${p.receipt ? ` (receipt ${p.receipt.number})` : ''}. Reason: ${reason}. That receipt is no longer valid.`,
        guardianMessage: `The bursary reversed a payment of ${amount} on ${who.firstName}'s account${p.receipt ? ` (receipt ${p.receipt.number})` : ''}. Reason: ${reason}.`,
        cta: { label: 'See my fees', path: STUDENT_FEES },
        tone: 'warning',
      });
    });
  }

  /** A student uploaded proof of a transfer: tell the people who can approve it (inbox only). */
  async proofSubmitted(schoolId: string, paymentId: string) {
    await this.safely('proof submitted', async () => {
      const p = await this.prisma.payment.findFirst({
        where: { id: paymentId, schoolId },
        select: { amount: true, student: { select: { firstName: true, lastName: true } } },
      });
      if (!p) return;
      const staff = await this.bursaryStaff(schoolId);
      const name = `${p.student.firstName} ${p.student.lastName}`.trim();
      await this.inbox.createManyAndFanOut(
        schoolId,
        staff.map((userId) => ({
          userId,
          schoolId,
          role: 'SCHOOL_ADMIN',
          type: 'FEE_PROOF_SUBMITTED',
          title: `Payment proof to review: ${naira(Number(p.amount))}`,
          body: `${name} sent proof of payment. Approve it to issue their receipt.`,
          link: '/dashboard/school/bursary/payments?tab=review',
          metadata: { kind: 'payment', paymentId },
        })),
      );
    });
  }

  /** Two-person check: the first person has checked a proof; ask the others to confirm it. */
  async proofNeedsSecondCheck(schoolId: string, paymentId: string, checkerUserId: string) {
    await this.safely('proof second check', async () => {
      const [p, checker] = await Promise.all([
        this.prisma.payment.findFirst({
          where: { id: paymentId, schoolId },
          select: { amount: true, student: { select: { firstName: true, lastName: true } } },
        }),
        this.prisma.user.findUnique({ where: { id: checkerUserId }, select: { firstName: true, lastName: true } }),
      ]);
      if (!p) return;
      const staff = (await this.bursaryStaff(schoolId)).filter((id) => id !== checkerUserId);
      const who = `${checker?.firstName ?? ''} ${checker?.lastName ?? ''}`.trim() || 'A colleague';
      const name = `${p.student.firstName} ${p.student.lastName}`.trim();
      await this.inbox.createManyAndFanOut(
        schoolId,
        staff.map((userId) => ({
          userId,
          schoolId,
          role: 'SCHOOL_ADMIN',
          type: 'FEE_PROOF_SECOND_CHECK',
          title: `Second check needed: ${naira(Number(p.amount))}`,
          body: `${who} checked ${name}'s payment proof. A second person needs to confirm it before the receipt is issued.`,
          link: `/dashboard/school/bursary/payments?tab=review&payment=${paymentId}`,
          metadata: { kind: 'payment', paymentId },
        })),
      );
    });
  }

  /** The morning auto-billing run: one short summary per school, only when something was billed. */
  async autoBillSummary(schoolId: string, billed: Array<{ pocketId: string; name: string; created: number; newCycle: boolean }>) {
    const real = billed.filter((b) => b.created > 0);
    if (!real.length) return;
    await this.safely('auto-bill summary', async () => {
      const staff = await this.bursaryStaff(schoolId);
      const total = real.reduce((a, b) => a + b.created, 0);
      const anyNewTerm = real.some((b) => b.newCycle);
      const body = real.map((b) => `${b.name}: ${b.created.toLocaleString()} ${b.newCycle ? 'bills' : `late joiner${b.created === 1 ? '' : 's'}`}`).join(' · ');
      await this.inbox.createManyAndFanOut(
        schoolId,
        staff.map((userId) => ({
          userId,
          schoolId,
          role: 'SCHOOL_ADMIN',
          type: 'FEE_AUTO_BILLED',
          title: anyNewTerm ? `New term billed: ${total.toLocaleString()} bills sent` : `${total.toLocaleString()} new student${total === 1 ? '' : 's'} billed`,
          body,
          link: real.length === 1 ? `/dashboard/school/bursary/plans/${real[0].pocketId}` : '/dashboard/school/bursary/plans',
          metadata: { kind: 'auto-bill' },
        })),
      );
    });
  }

  // ------------------------------------------------------------------ reminders

  /**
   * Daily 08:00 Lagos (after the 07:00 billing run): apply each school's reminder rules to every
   * bill still owing. One message per student a day, covering all their bills that matched.
   */
  @Cron('0 8 * * *', { timeZone: 'Africa/Lagos' })
  async sendReminders() {
    const today = lagosToday();
    const invoices = await this.prisma.invoice.findMany({
      where: {
        status: { in: ['ISSUED', 'PARTIALLY_PAID'] },
        balance: { gt: 0 },
        // Rules reach at most 30 days before and 180 days after a due date.
        dueDate: { gte: new Date(today.getTime() - 181 * DAY), lt: new Date(today.getTime() + 32 * DAY) },
      },
      select: { schoolId: true, studentId: true, title: true, balance: true, dueDate: true, structure: { select: { pocketId: true } } },
    });
    if (!invoices.length) return 0;

    const schoolIds = [...new Set(invoices.map((i) => i.schoolId))];
    const [rules, off, everConfigured, paid] = await Promise.all([
      this.prisma.feeReminder.findMany({ where: { schoolId: { in: schoolIds }, isActive: true } }),
      this.prisma.financePolicy.findMany({ where: { schoolId: { in: schoolIds }, remindersEnabled: false }, select: { schoolId: true } }),
      this.prisma.feeReminder.findMany({ where: { schoolId: { in: schoolIds } }, select: { schoolId: true }, distinct: ['schoolId'] }),
      this.prisma.school.findMany({ where: { id: { in: schoolIds }, ...PAID_SCHOOL }, select: { id: true } }),
    ]);
    // Custom rules are a paid extra: Free schools get the standard reminders.
    const onPaid = new Set(paid.map((p) => p.id));
    const disabled = new Set(off.map((o) => o.schoolId));
    const configured = new Set(everConfigured.map((r) => r.schoolId));
    const rulesBySchool = new Map<string, ReminderRule[]>();
    for (const r of rules) rulesBySchool.set(r.schoolId, [...(rulesBySchool.get(r.schoolId) ?? []), r]);

    const matchedByStudent = new Map<string, Array<{ bill: OwingBill; rule: ReminderRule }>>();
    for (const inv of invoices) {
      if (disabled.has(inv.schoolId)) continue;
      const schoolRules = configured.has(inv.schoolId) && onPaid.has(inv.schoolId) ? (rulesBySchool.get(inv.schoolId) ?? []) : DEFAULT_REMINDER_RULES;
      const bill: OwingBill = {
        schoolId: inv.schoolId,
        studentId: inv.studentId,
        title: inv.title,
        balance: Number(inv.balance),
        dueDate: inv.dueDate,
        pocketId: inv.structure?.pocketId ?? null,
      };
      const d = Math.round((today.getTime() - inv.dueDate.getTime()) / DAY);
      const rule = schoolRules
        .filter((r) => (!r.pocketId || r.pocketId === bill.pocketId) && ruleFires(r, d))
        // A fee plan's own rule (its own words) wins over a school-wide one.
        .sort((a, b) => Number(!!b.pocketId) - Number(!!a.pocketId))[0];
      if (!rule) continue;
      const key = `${inv.schoolId}:${inv.studentId}`;
      matchedByStudent.set(key, [...(matchedByStudent.get(key) ?? []), { bill, rule }]);
    }

    const bySchool = new Map<string, Array<{ bills: OwingBill[]; message: string | null }>>();
    for (const items of matchedByStudent.values()) {
      const schoolId = items[0].bill.schoolId;
      const message = items.find((i) => i.rule.pocketId && i.rule.message)?.rule.message ?? items.find((i) => i.rule.message)?.rule.message ?? null;
      bySchool.set(schoolId, [...(bySchool.get(schoolId) ?? []), { bills: items.map((i) => i.bill), message }]);
    }

    let sent = 0;
    for (const [schoolId, students] of bySchool) {
      try {
        sent += await this.remind(schoolId, students, today);
      } catch (err) {
        this.logger.error(`Fee reminders failed for school ${schoolId}: ${(err as Error).message}`);
      }
    }
    if (sent) this.logger.log(`Sent fee reminders to ${sent} student(s) across ${bySchool.size} school(s)`);
    return sent;
  }

  /** "Remind unpaid now" from a fee plan, with the bursar's own words. Returns students reached. */
  async remindNow(schoolId: string, bills: OwingBill[], message: string | null) {
    const byStudent = new Map<string, OwingBill[]>();
    for (const b of bills) byStudent.set(b.studentId, [...(byStudent.get(b.studentId) ?? []), b]);
    return this.remind(
      schoolId,
      [...byStudent.values()].map((list) => ({ bills: list, message })),
      lagosToday(),
      { ignoreFeeDueSwitch: true },
    );
  }

  /** Email the person editing a reminder a sample of it, before any student gets one. */
  async previewReminder(schoolId: string, adminUserId: string, rule: { offsetDays: number; message: string | null }) {
    const [prefs, user] = await Promise.all([this.prefs(schoolId), this.prisma.user.findUnique({ where: { id: adminUserId }, select: { email: true } })]);
    if (!user?.email) return { email: null };
    const today = lagosToday();
    const sample: OwingBill = {
      schoolId,
      studentId: 'preview',
      title: 'School fees · 1st Term',
      balance: 185_000,
      dueDate: new Date(today.getTime() - rule.offsetDays * DAY),
      pocketId: null,
    };
    const c = this.reminderContent(prefs, 'Ada', [sample], rule.message, today);
    await this.email.sendFeeNoticeEmail({
      schoolId,
      schoolName: prefs.name,
      to: user.email,
      subject: `[Preview] ${c.subject}`,
      heading: c.heading,
      greeting: 'Hello Ada,',
      message: c.studentMessage,
      rows: c.rows,
      note: 'This is a preview with sample details (Ada, ₦185,000). Each student sees their own name, amount and date.',
      cta: { label: 'Pay or see my bill', path: STUDENT_FEES },
      tone: c.overdue ? 'warning' : 'info',
    });
    return { email: user.email };
  }

  /** The words a reminder will use, for the settings screen's live preview. */
  previewText(schoolName: string, rule: { offsetDays: number; message: string | null }) {
    const today = lagosToday();
    const sample: OwingBill = {
      schoolId: '',
      studentId: 'preview',
      title: 'School fees · 1st Term',
      balance: 185_000,
      dueDate: new Date(today.getTime() - rule.offsetDays * DAY),
      pocketId: null,
    };
    const c = this.reminderContent({ name: schoolName } as SchoolPrefs, 'Ada', [sample], rule.message, today);
    return { title: c.title, body: c.studentMessage };
  }

  private async remind(
    schoolId: string,
    students: Array<{ bills: OwingBill[]; message: string | null }>,
    today: Date,
    opts: { ignoreFeeDueSwitch?: boolean } = {},
  ) {
    if (!students.length) return 0;
    const prefs = await this.prefs(schoolId);
    // A bursar pressing "Remind now" is a deliberate act; the switch governs automatic sends.
    if (!prefs.feeDue && !opts.ignoreFeeDueSwitch) return 0;
    const people = await this.audience(students.map((s) => s.bills[0].studentId));
    const inbox: CreateNotificationInput[] = [];
    let reached = 0;
    for (const s of students) {
      const who = people.get(s.bills[0].studentId);
      if (!who) continue;
      const c = this.reminderContent(prefs, who.firstName, s.bills, s.message, today);
      const inApp = prefs.students && prefs.inAppChannel;
      if (inApp) {
        inbox.push({
          userId: who.userId,
          schoolId,
          role: 'STUDENT',
          type: c.overdue ? 'FEE_OVERDUE' : 'FEE_DUE_SOON',
          title: c.title,
          body: c.studentMessage,
          link: STUDENT_FEES,
          metadata: { kind: 'reminder' },
        });
      }
      const emailed = this.queueEmails(schoolId, prefs, who, 'reminder', {
        subject: c.subject,
        heading: c.heading,
        studentMessage: c.studentMessage,
        guardianMessage: c.guardianMessage,
        rows: c.rows,
        cta: { label: 'Pay or see my bill', path: STUDENT_FEES },
        tone: c.overdue ? 'warning' : 'info',
      });
      if (emailed || inApp) reached += 1;
    }
    if (inbox.length) {
      // The inbox bulk path applies the school's "Fee due" switch per type; skip it for manual sends.
      await this.inbox.createManyAndFanOut(
        schoolId,
        opts.ignoreFeeDueSwitch ? inbox.map((n) => ({ ...n, type: 'FEE_REMINDER_MANUAL' })) : inbox,
      );
    }
    return reached;
  }

  private reminderContent(prefs: Pick<SchoolPrefs, 'name'>, firstName: string, bills: OwingBill[], custom: string | null, today: Date) {
    const owed = bills.reduce((a, b) => a + b.balance, 0);
    const earliest = bills.reduce((m, b) => (b.dueDate < m ? b.dueDate : m), bills[0].dueDate);
    const days = Math.round((earliest.getTime() - today.getTime()) / DAY);
    const overdue = days < 0;
    const fee = feeNames(bills);
    const amount = naira(owed);
    const when = overdue ? `was due ${longDate(earliest)}` : days === 0 ? 'is due today' : `is due ${longDate(earliest)}`;
    const title = overdue ? `${amount} is overdue` : days === 0 ? `${amount} is due today` : `${amount} due in ${days} day${days === 1 ? '' : 's'}`;
    const own = custom?.trim() ? fill(custom, { student: firstName, amount, due: longDate(earliest), fee, school: prefs.name }) : null;
    return {
      overdue,
      title,
      subject: overdue ? `Overdue: ${fee} (${amount})` : `Reminder: ${fee} ${when}`,
      heading: overdue ? `${fee} is overdue` : `${fee} ${when}`,
      studentMessage:
        own ?? (overdue ? `${amount} for ${fee} ${when}. Please pay, or speak to the bursary if you need more time.` : `Just a reminder: ${amount} for ${fee} ${when}.`),
      guardianMessage:
        own ??
        (overdue
          ? `${firstName}'s ${fee} (${amount}) ${when}. Please pay, or contact the school's bursary if you need more time.`
          : `A reminder that ${firstName}'s ${fee} (${amount}) ${when}.`),
      rows: [
        ['Owed', amount],
        ['Due', longDate(earliest)],
      ] as Array<[string, string]>,
    };
  }

  // ------------------------------------------------------------------ email

  /** Queue the student's and guardians' copies. Returns whether anything was queued. */
  private queueEmails(schoolId: string, prefs: SchoolPrefs, who: Audience, kind: Kind, m: Message) {
    if (!prefs.email) return false;
    let queued = false;
    if (prefs.students && who.email) {
      const to = who.email;
      this.enqueue(() =>
        this.email.sendFeeNoticeEmail({
          schoolId,
          schoolName: prefs.name,
          to,
          subject: m.subject,
          heading: m.heading,
          greeting: `Hello ${who.firstName},`,
          message: m.studentMessage,
          rows: m.rows,
          cta: m.cta,
          tone: m.tone,
        }),
      );
      queued = true;
    }
    if (prefs.guardians && kind !== 'rejected') {
      for (const to of who.guardianEmails) {
        if (to === who.email) continue;
        this.enqueue(() =>
          this.email.sendFeeNoticeEmail({
            schoolId,
            schoolName: prefs.name,
            to,
            subject: `${who.firstName}: ${m.subject}`,
            heading: m.heading,
            greeting: 'Dear Parent/Guardian,',
            message: m.guardianMessage,
            rows: [['Student', who.fullName], ...(m.rows ?? [])],
            note: 'You are receiving this because the school lists you as a guardian. For payment details, contact the school.',
            cta: null,
            tone: m.tone,
          }),
        );
        queued = true;
      }
    }
    return queued;
  }

  /** Paced sending so a term's worth of bills doesn't trip the email provider's rate limit. */
  private enqueue(job: () => Promise<void>) {
    this.outbox.push(job);
    if (!this.draining) void this.drain();
  }

  private async drain() {
    this.draining = true;
    try {
      while (this.outbox.length) {
        const batch = this.outbox.splice(0, this.emailsPerSecond);
        await Promise.all(batch.map((job) => job().catch((err) => this.logger.warn(`Fee email failed: ${(err as Error).message}`))));
        if (this.outbox.length) await new Promise((r) => setTimeout(r, 1100));
      }
    } finally {
      this.draining = false;
    }
  }

  // ------------------------------------------------------------------ helpers

  private async prefs(schoolId: string): Promise<SchoolPrefs> {
    const [school, policy, notif] = await Promise.all([
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
      this.prisma.financePolicy.findUnique({ where: { schoolId } }),
      this.settings.getNotificationPolicy(schoolId).catch(() => null),
    ]);
    const channels: string[] = notif?.enabledChannels?.length ? notif.enabledChannels : ['EMAIL', 'IN_APP', 'PUSH'];
    const triggers = (notif?.eventTriggers as Record<string, boolean> | null) ?? {};
    return {
      name: school?.name ?? 'Your school',
      students: true, // students always see their fees
      inAppChannel: channels.includes('IN_APP') || channels.includes('PUSH'),
      email: channels.includes('EMAIL') && (policy?.emailFeeNotices ?? true),
      guardians: policy?.emailGuardians ?? true,
      feeDue: triggers.FEE_DUE !== false,
    };
  }

  private async audience(studentIds: string[]) {
    const rows = await this.prisma.student.findMany({
      where: { id: { in: [...new Set(studentIds)] } },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        userId: true,
        user: { select: { email: true } },
        guardians: { select: { parent: { select: { email: true } } } },
      },
    });
    const map = new Map<string, Audience>();
    for (const r of rows) {
      map.set(r.id, {
        userId: r.userId,
        firstName: r.firstName,
        fullName: `${r.firstName} ${r.lastName}`.trim(),
        email: validEmail(r.user?.email),
        guardianEmails: [...new Set(r.guardians.map((g) => validEmail(g.parent.email)).filter((e): e is string => !!e))],
      });
    }
    return map;
  }

  private async studentBalance(schoolId: string, studentId: string) {
    const agg = await this.prisma.invoice.aggregate({
      where: { schoolId, studentId, status: { in: ['ISSUED', 'PARTIALLY_PAID'] } },
      _sum: { balance: true },
    });
    return Number(agg._sum.balance ?? 0);
  }

  /** Admins who handle money: principal-level, or holding bursary write/admin. Others never see finance alerts. */
  private async bursaryStaff(schoolId: string) {
    const admins = await this.prisma.schoolAdmin.findMany({
      where: {
        schoolId,
        OR: [
          { accessTier: AdminAccessTier.PRINCIPAL },
          { permissions: { some: { permission: { resource: PermissionResource.BURSARY, type: { in: [PermissionType.WRITE, PermissionType.ADMIN] } } } } },
        ],
      },
      select: { userId: true },
    });
    return [...new Set(admins.map((a) => a.userId).filter(Boolean))];
  }

  private async safely(what: string, fn: () => Promise<void>) {
    try {
      await fn();
    } catch (err) {
      this.logger.error(`Notification (${what}) failed: ${(err as Error).message}`);
    }
  }
}

/** Does this rule fire for a bill `d` days past its due date (negative = before)? */
export function ruleFires(r: Pick<ReminderRule, 'offsetDays' | 'repeatEveryDays' | 'repeatUntilDays'>, d: number) {
  if (d === r.offsetDays) return true;
  if (!r.repeatEveryDays || d <= r.offsetDays) return false;
  return d <= (r.repeatUntilDays ?? r.offsetDays) && (d - r.offsetDays) % r.repeatEveryDays === 0;
}

/** Fill the placeholders a school can use in its own reminder words. */
export function fill(text: string, vars: Record<string, string>) {
  return text.replace(/\{(student|amount|due|fee|school)\}/gi, (_, k: string) => vars[k.toLowerCase()] ?? '');
}

function feeNames(list: Array<{ title: string }>) {
  const names = [...new Set(list.map((i) => i.title.split(' · ')[0]))];
  return names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(' and ');
}

/** A deliverable-looking address; reserved test domains (RFC 2606) are skipped so they never bounce. */
function validEmail(e?: string | null) {
  const v = e?.trim().toLowerCase();
  if (!v || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return null;
  return /\.(test|example|invalid|localhost)$/.test(v) || /@example\.(com|org|net)$/.test(v) ? null : v;
}
