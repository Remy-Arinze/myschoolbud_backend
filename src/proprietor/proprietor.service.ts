import { ForbiddenException, Injectable } from '@nestjs/common';
import { SubscriptionTier } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { FinanceInsightsService } from '../bursary/finance-insights.service';

const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** Plans that include the proprietor view (decided 12/26: Pro and up; below Pro gets a monthly email) */
const VIEW_TIERS: SubscriptionTier[] = ['PRO', 'PRO_PLUS', 'CUSTOM'];
const PRESENT = ['PRESENT', 'LATE'];

/** Relative change, or null when there's nothing to compare against */
const change = (now: number, before: number | null) => (before && before > 0 ? (now - before) / before : null);

/**
 * The proprietor view: a place to watch, not to work. Every figure here is read-only and compares
 * itself with the same point last term. Only a proprietor Schoolbud confirmed (an ACTIVE ownership)
 * gets in, whatever their role or admin seat.
 */
@Injectable()
export class ProprietorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly insights: FinanceInsightsService,
  ) {}

  /** The schools this person owns, confirmed by Schoolbud */
  async schools(userId: string) {
    const owned = await this.prisma.schoolOwnership.findMany({
      where: { userId, status: 'ACTIVE' },
      orderBy: { approvedAt: 'asc' },
      select: { school: { select: { id: true, name: true, logo: true, subscription: { select: { tier: true, billingPhase: true } } } } },
    });
    return owned.map(({ school: s }) => ({ id: s.id, name: s.name, logo: s.logo, ...this.plan(s.subscription) }));
  }

  private plan(sub: { tier: SubscriptionTier; billingPhase: string | null } | null) {
    const tier = sub?.tier ?? 'FREE';
    return { tier, viewOpen: !!sub && VIEW_TIERS.includes(sub.tier) && sub.billingPhase !== 'ADMIN_ACTION_REQUIRED' };
  }

  /** The school, if this person is its confirmed proprietor */
  private async owned(schoolId: string, userId: string) {
    const own = await this.prisma.schoolOwnership.findFirst({
      where: { schoolId, userId, status: 'ACTIVE' },
      select: { school: { select: { id: true, name: true, logo: true, subscription: { select: { tier: true, billingPhase: true } } } } },
    });
    if (!own) throw new ForbiddenException('Only the school’s confirmed proprietor can see this.');
    const s = own.school;
    return { id: s.id, name: s.name, logo: s.logo, ...this.plan(s.subscription) };
  }

  // ------------------------------------------------------------------ home

  async home(schoolId: string, userId: string) {
    const school = await this.owned(schoolId, userId);
    if (!school.viewOpen) return { school, locked: true as const };
    const now = new Date();
    const f = await this.insights.figures(schoolId);
    const curIdx = f.terms.findIndex((t) => t.isCurrent);
    const cur = curIdx >= 0 ? f.terms[curIdx] : null;
    const prev = curIdx > 0 ? f.terms[curIdx - 1] : null;
    // "The same point last term": as far into last term as we are into this one
    const into = cur ? Math.max(0, Math.min(now.getTime(), new Date(cur.endDate).getTime()) - new Date(cur.startDate).getTime()) : 0;
    const then = prev ? new Date(new Date(prev.startDate).getTime() + into) : null;

    const [studentsNow, studentsThen, cashNow, cashThen, attNow, attThen, results] = await Promise.all([
      this.studentsOn(schoolId, now),
      then ? this.studentsOn(schoolId, then) : Promise.resolve(null),
      cur ? this.cashIn(schoolId, new Date(cur.startDate), now) : Promise.resolve(0),
      prev && then ? this.cashIn(schoolId, new Date(prev.startDate), then) : Promise.resolve(null),
      this.attendance(schoolId, new Date(now.getTime() - WEEK), now),
      then ? this.attendance(schoolId, new Date(then.getTime() - WEEK), then) : Promise.resolve(null),
      this.results(schoolId, cur?.termIds ?? [], prev?.termIds ?? []),
    ]);

    const money = {
      billed: cur?.billed ?? 0,
      collected: cashNow,
      collectedBefore: cashThen || null,
      change: change(cashNow, cashThen),
      rate: cur?.billed ? (cur.collected ?? 0) / cur.billed : null,
      owed: f.owed.total,
    };
    const attendance = attNow.marked
      ? { rate: attNow.rate, before: attThen?.marked ? attThen.rate : null, marked: attNow.marked }
      : null;
    const termEnded = !!cur && new Date(cur.endDate) < now;

    // What needs the proprietor: drawn from the figures until reports and requests arrive (build step 6)
    const needs: Array<{ kind: string; text: string; href: string }> = [];
    if (money.collectedBefore && money.change !== null && money.change < -0.1)
      needs.push({ kind: 'MONEY', text: `Fees collected are ${Math.round(-money.change * 100)}% behind the same point last term.`, href: '/dashboard/proprietor/money' });
    const late = f.owed.aging.find((a) => a.key === 'd90p');
    if (late && late.count > 0)
      needs.push({ kind: 'MONEY', text: `${late.count} bill${late.count === 1 ? ' is' : 's are'} over 90 days late.`, href: '/dashboard/proprietor/money' });
    if (attendance && attendance.before !== null && attendance.rate < attendance.before - 0.05)
      needs.push({ kind: 'ATTENDANCE', text: `Attendance this week is down to ${Math.round(attendance.rate * 100)}%.`, href: '/dashboard/proprietor' });
    if (termEnded && results.classes > 0 && results.released < results.classes)
      needs.push({ kind: 'RESULTS', text: `The term has ended; results are out for ${results.released} of ${results.classes} classes.`, href: '/dashboard/proprietor' });

    return {
      school,
      locked: false as const,
      term: cur ? { label: cur.label, startDate: cur.startDate, endDate: cur.endDate, week: Math.floor(into / WEEK) + 1, ended: termEnded } : null,
      compareWith: prev ? { label: prev.label, on: then } : null,
      // No one on the roll then means the school wasn't using Schoolbud yet: nothing to compare with
      students: { now: studentsNow, before: studentsThen || null, change: change(studentsNow, studentsThen) },
      money,
      attendance,
      results,
      needs,
    };
  }

  /** Students on the roll on a date: enrolled by then and not yet left */
  private async studentsOn(schoolId: string, on: Date) {
    const rows = await this.prisma.enrollment.findMany({
      where: { schoolId, enrollmentDate: { lte: on }, OR: [{ endedAt: null, isActive: true }, { endedAt: { gt: on } }] },
      select: { studentId: true },
      distinct: ['studentId'],
    });
    return rows.length;
  }

  private async cashIn(schoolId: string, from: Date, to: Date) {
    const r = await this.prisma.payment.aggregate({
      where: { schoolId, status: { in: ['CONFIRMED', 'SETTLED'] }, paidAt: { gte: from, lte: to } },
      _sum: { amount: true },
    });
    return Number(r._sum.amount ?? 0);
  }

  /** Share of register marks that were present or late, over a window */
  private async attendance(schoolId: string, from: Date, to: Date) {
    const rows = await this.prisma.attendance.groupBy({
      by: ['status'],
      where: { date: { gte: from, lte: to }, enrollment: { schoolId } },
      _count: { _all: true },
    });
    const marked = rows.reduce((a, r) => a + r._count._all, 0);
    const present = rows.filter((r) => PRESENT.includes(r.status)).reduce((a, r) => a + r._count._all, 0);
    return { marked, rate: marked ? present / marked : 0 };
  }

  /** Are results out: classes released this term out of the classes that have students, and last term's count */
  private async results(schoolId: string, termIds: string[], prevTermIds: string[]) {
    const [arms, released, prevReleased] = await Promise.all([
      this.prisma.enrollment.findMany({ where: { schoolId, isActive: true, classArmId: { not: null } }, select: { classArmId: true }, distinct: ['classArmId'] }),
      termIds.length ? this.prisma.classResult.count({ where: { schoolId, termId: { in: termIds }, status: 'RELEASED' } }) : Promise.resolve(0),
      prevTermIds.length ? this.prisma.classResult.count({ where: { schoolId, termId: { in: prevTermIds }, status: 'RELEASED' } }) : Promise.resolve(0),
    ]);
    return { released, classes: arms.length, previousReleased: prevReleased };
  }

  // ------------------------------------------------------------------ money

  async money(schoolId: string, userId: string) {
    const school = await this.owned(schoolId, userId);
    if (!school.viewOpen) return { school, locked: true as const };
    const now = new Date();
    const f = await this.insights.figures(schoolId);
    const curIdx = f.terms.findIndex((t) => t.isCurrent);
    const cur = curIdx >= 0 ? f.terms[curIdx] : null;
    const prev = curIdx > 0 ? f.terms[curIdx - 1] : null;

    const [curve, multi] = await Promise.all([this.curve(schoolId, cur, prev, now), this.owingSeveralTerms(schoolId)]);
    const { top: _names, ...owed } = f.owed; // the proprietor sees totals, not children's names
    return {
      school,
      locked: false as const,
      current: f.current,
      terms: f.terms.map(({ termIds: _t, ...t }) => t),
      fees: f.fees,
      classes: f.classes,
      channels: f.channels,
      owed,
      curve,
      severalTerms: multi,
    };
  }

  /** Cash in, week by week since the term began, for this term and last */
  private async curve(schoolId: string, cur: { startDate: Date; endDate: Date } | null, prev: { startDate: Date; endDate: Date } | null, now: Date) {
    if (!cur) return null;
    const weeksOf = (t: { startDate: Date; endDate: Date }, until: Date) =>
      Math.max(1, Math.min(16, Math.ceil((Math.min(until.getTime(), new Date(t.endDate).getTime()) - new Date(t.startDate).getTime()) / WEEK)));
    const series = async (t: { startDate: Date; endDate: Date }, until: Date) => {
      const start = new Date(t.startDate);
      const n = weeksOf(t, until);
      const end = new Date(Math.min(until.getTime(), start.getTime() + n * WEEK));
      const pays = await this.prisma.payment.findMany({
        where: { schoolId, status: { in: ['CONFIRMED', 'SETTLED'] }, paidAt: { gte: start, lte: end } },
        select: { amount: true, paidAt: true },
      });
      const weeks = Array.from({ length: n }, () => 0);
      for (const p of pays) weeks[Math.min(n - 1, Math.floor((p.paidAt.getTime() - start.getTime()) / WEEK))] += Number(p.amount);
      let run = 0;
      return weeks.map((w, i) => ({ week: i + 1, total: (run += w) }));
    };
    const [thisTerm, lastTerm] = await Promise.all([series(cur, now), prev ? series(prev, new Date(prev.endDate)) : Promise.resolve(null)]);
    return { thisTerm, lastTerm };
  }

  /** Students with unpaid bills from more than one term */
  private async owingSeveralTerms(schoolId: string) {
    const open = await this.prisma.invoice.findMany({
      where: { schoolId, status: { in: ['ISSUED', 'PARTIALLY_PAID'] }, balance: { gt: 0 } },
      select: { studentId: true, balance: true, structure: { select: { termId: true, academicSessionId: true } } },
    });
    const by = new Map<string, { terms: Set<string>; balance: number }>();
    for (const i of open) {
      const key = i.structure?.termId ?? (i.structure?.academicSessionId ? `s:${i.structure.academicSessionId}` : 'none');
      const o = by.get(i.studentId) ?? { terms: new Set<string>(), balance: 0 };
      o.terms.add(key);
      o.balance += Number(i.balance);
      by.set(i.studentId, o);
    }
    const many = [...by.values()].filter((o) => o.terms.size > 1);
    return { students: many.length, amount: many.reduce((a, o) => a + o.balance, 0) };
  }
}
