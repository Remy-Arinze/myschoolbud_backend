import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { SubscriptionTier } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { EmailService } from '../email/email.service';
import { ProprietorService } from './proprietor.service';
import { ProprietorReportsService } from './proprietor-reports.service';

const DAY = 86_400_000;
const VIEW_TIERS: SubscriptionTier[] = ['PRO', 'PRO_PLUS', 'CUSTOM'];
const lagosDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(d); // 2026-12-28
const naira = (n: number) => `₦${Math.round(n).toLocaleString('en-NG')}`;
const pct = (n: number) => `${Math.round(n * 100)}%`;
const vs = (c: number | null) => (c === null ? '' : ` (${c >= 0 ? '+' : ''}${Math.round(c * 100)}% on last term)`);

/**
 * Monday morning: each owned school's figures are recorded for the week, then its confirmed
 * proprietor gets them by email. Pro and up every Monday; below Pro, a shorter one on the first
 * Monday of the month (decided 12/26). The email repeats the home screen for anyone who never opens the app.
 */
@Injectable()
export class ProprietorDigestService {
  private readonly logger = new Logger(ProprietorDigestService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly proprietor: ProprietorService,
    private readonly email: EmailService,
    private readonly reports: ProprietorReportsService,
  ) {}

  @Cron('0 7 * * 1', { timeZone: 'Africa/Lagos' })
  async monday() {
    const r = await this.run();
    this.logger.log(`Proprietor Monday: ${r.recorded} schools recorded, ${r.emailed} emails`);
  }

  /** Record this week for every owned school (or one), and email proprietors. Safe to run twice: the week's row is replaced. */
  async run(opts: { schoolId?: string; now?: Date; send?: boolean } = {}) {
    const now = opts.now ?? new Date();
    const today = lagosDate(now);
    const weekStart = new Date(`${today}T00:00:00Z`);
    weekStart.setUTCDate(weekStart.getUTCDate() - ((weekStart.getUTCDay() + 6) % 7)); // back to Monday
    const firstMondayOfMonth = Number(today.slice(8, 10)) <= 7;

    const owners = await this.prisma.schoolOwnership.findMany({
      where: { status: 'ACTIVE', userId: { not: null }, ...(opts.schoolId ? { schoolId: opts.schoolId } : {}), school: { isActive: true } },
      select: {
        schoolId: true,
        firstName: true,
        email: true,
        school: { select: { name: true, subscription: { select: { tier: true, billingPhase: true } } } },
        user: { select: { email: true, firstName: true, accountStatus: true } },
      },
    });

    let recorded = 0;
    let emailed = 0;
    const sent: Array<{ schoolId: string; to: string; kind: 'WEEKLY' | 'MONTHLY' }> = [];
    for (const o of owners) {
      try {
        const [h, week, teachers] = await Promise.all([
          this.proprietor.homeFigures(o.schoolId, now),
          this.prisma.payment.aggregate({
            where: { schoolId: o.schoolId, status: { in: ['CONFIRMED', 'SETTLED'] }, paidAt: { gte: new Date(now.getTime() - 7 * DAY), lte: now } },
            _sum: { amount: true },
          }),
          this.prisma.teacher.count({ where: { schoolId: o.schoolId } }),
        ]);
        const collectedWeek = Number(week._sum.amount ?? 0);
        const lastWeek = await this.prisma.schoolWeekFigures.findUnique({
          where: { schoolId_weekStart: { schoolId: o.schoolId, weekStart: new Date(weekStart.getTime() - 7 * DAY) } },
        });
        const row = {
          termLabel: h.term?.label ?? null,
          students: h.students.now,
          billed: h.money.billed,
          collectedTerm: h.money.collected,
          collectedWeek,
          owed: h.money.owed,
          attendanceRate: h.attendance?.rate ?? null,
          attendanceMarks: h.attendance?.marked ?? 0,
          resultsReleased: h.results.released,
          classes: h.results.classes,
          teachers,
        };
        await this.prisma.schoolWeekFigures.upsert({
          where: { schoolId_weekStart: { schoolId: o.schoolId, weekStart } },
          create: { schoolId: o.schoolId, weekStart, ...row },
          update: row,
        });
        recorded++;

        // The Reports inbox (Pro and up): this week's summary, and on the first Monday the month's fees
        const sub0 = o.school.subscription;
        if (sub0 && VIEW_TIERS.includes(sub0.tier) && sub0.billingPhase !== 'ADMIN_ACTION_REQUIRED') {
          try {
            const { owedAging: _a, ...head } = h;
            await this.reports.weekly(o.schoolId, weekStart.toISOString().slice(0, 10), {
              ...head,
              collectedWeek,
              lastWeek: lastWeek
                ? {
                    students: lastWeek.students,
                    collectedTerm: Number(lastWeek.collectedTerm),
                    collectedWeek: Number(lastWeek.collectedWeek),
                    owed: Number(lastWeek.owed),
                    attendanceRate: lastWeek.attendanceRate,
                    resultsReleased: lastWeek.resultsReleased,
                  }
                : null,
            });
            if (firstMondayOfMonth) {
              const month = new Date(`${today}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
              await this.reports.fees(o.schoolId, today.slice(0, 7), `Fees, ${month}`);
            }
          } catch (e) {
            this.logger.warn(`Weekly report ${o.schoolId}: ${(e as Error).message}`);
          }
        }

        if (opts.send === false || o.user?.accountStatus !== 'ACTIVE') continue;
        const sub = o.school.subscription;
        const pro = !!sub && VIEW_TIERS.includes(sub.tier) && sub.billingPhase !== 'ADMIN_ACTION_REQUIRED';
        if (!pro && !firstMondayOfMonth) continue;
        const to = o.user?.email ?? o.email;
        const name = o.user?.firstName ?? o.firstName;

        const rows: Array<[string, string]> = [
          ['Students on the roll', `${h.students.now.toLocaleString('en-NG')}${vs(h.students.change)}`],
          ['Fees received this term', `${naira(h.money.collected)}${h.money.billed ? ` of ${naira(h.money.billed)} billed` : ''}`],
        ];
        if (pro) {
          rows.push(['Received in the last 7 days', naira(collectedWeek)]);
          if (h.attendance) rows.push(['Attendance last week', pct(h.attendance.rate)]);
          if (h.results.classes) rows.push(['Results out', `${h.results.released} of ${h.results.classes} classes`]);
          rows.push(['Owed across all terms', naira(h.money.owed)]);
        }
        await this.email.sendFeeNoticeEmail({
          schoolId: o.schoolId,
          schoolName: o.school.name,
          to,
          subject: pro ? `${o.school.name}: your Monday figures` : `${o.school.name}: this month's figures`,
          heading: h.term ? `${h.term.label}, ${h.term.ended ? 'term ended' : `week ${h.term.week}`}` : 'Your school this week',
          greeting: `Good morning ${name},`,
          message: pro
            ? `Here is ${o.school.name} as it stands this Monday${h.compareWith ? `, against the same point in ${h.compareWith.label}` : ''}.`
            : `Here is ${o.school.name} this month. On Pro you get these every Monday, with attendance, results and a view you can open on your phone any time.`,
          rows,
          note: pro && h.needs.length ? `Worth a word with the principal:\n${h.needs.map((n) => `• ${n.text}`).join('\n')}` : null,
          cta: pro ? { label: 'Open your proprietor view', path: '/dashboard/proprietor' } : null,
          tone: pro && h.needs.length ? 'warning' : 'info',
          label: `${o.school.name} · Proprietor`,
          footer: `You get this as the proprietor of ${o.school.name} on Schoolbud${pro ? ', every Monday' : ', on the first Monday of each month'}.`,
          fromPlatform: true,
        });
        emailed++;
        sent.push({ schoolId: o.schoolId, to, kind: pro ? 'WEEKLY' : 'MONTHLY' });
      } catch (e) {
        this.logger.warn(`Proprietor Monday failed for ${o.schoolId}: ${(e as Error).message}`);
      }
    }
    return { weekStart: weekStart.toISOString().slice(0, 10), recorded, emailed, sent };
  }
}
