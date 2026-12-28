import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { SubscriptionTier } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { FinanceInsightsService } from '../bursary/finance-insights.service';
import { TeachingBoardService } from '../timetable/teaching-board.service';
import type { LoadAnalysis } from '../timetable/teaching-load';
import { SchoolRegistrationService } from '../schools/public/school-registration.service';
import type { RegisterSchoolDto } from '../schools/dto/register-school.dto';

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
    private readonly board: TeachingBoardService,
    private readonly registration: SchoolRegistrationService,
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
    const { owedAging: _a, ...figures } = await this.homeFigures(schoolId);
    return { school, locked: false as const, ...figures };
  }

  /** The home screen's figures, with no access check: the page and the Monday email both use them */
  async homeFigures(schoolId: string, now = new Date()) {
    const f = await this.insights.figures(schoolId);
    const curIdx = f.terms.findIndex((t) => t.isCurrent);
    const cur = curIdx >= 0 ? f.terms[curIdx] : null;
    const prev = curIdx > 0 ? f.terms[curIdx - 1] : null;
    // "The same point last term": as far into last term as we are into this one
    const into = cur ? Math.max(0, Math.min(now.getTime(), new Date(cur.endDate).getTime()) - new Date(cur.startDate).getTime()) : 0;
    const then = prev ? new Date(new Date(prev.startDate).getTime() + into) : null;

    const [studentsNow, studentsThen, cashNow, cashThen, attNow, attThen, results] = await Promise.all([
      this.studentsNow(schoolId),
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
      needs.push({ kind: 'RESULTS', text: `The term has ended; results are out for ${results.released} of ${results.classes} classes.`, href: '/dashboard/proprietor/academics' });

    return {
      owedAging: f.owed.aging,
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

  /** Students on the roll today */
  private async studentsNow(schoolId: string) {
    const rows = await this.prisma.enrollment.findMany({ where: { schoolId, isActive: true }, select: { studentId: true }, distinct: ['studentId'] });
    return rows.length;
  }

  /**
   * Students on the roll on a past date: enrolled by then and not yet left. Moving up a class closes the
   * old enrollment without an end date, so only endedAt (leaving the school) counts as gone.
   */
  private async studentsOn(schoolId: string, on: Date) {
    const rows = await this.prisma.enrollment.findMany({
      where: { schoolId, enrollmentDate: { lte: on }, OR: [{ endedAt: null }, { endedAt: { gt: on } }] },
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

  // ------------------------------------------------------------------ shared

  /** This term and last, as the insights screen groups them (sections' terms merged) */
  private async terms(schoolId: string) {
    const { terms, current } = await this.insights.periods(schoolId);
    const i = current ? terms.indexOf(current) : -1;
    const shape = (t: (typeof terms)[number]) => ({ label: `${t.name} ${t.sessionName}`, startDate: t.startDate, endDate: t.endDate, termIds: t.termIds });
    return { cur: i >= 0 ? shape(terms[i]) : null, prev: i > 0 ? shape(terms[i - 1]) : null };
  }

  /** Active class levels in order, with their arms */
  private levels(schoolId: string) {
    return this.prisma.classLevel.findMany({
      where: { schoolId, isActive: true },
      orderBy: [{ type: 'asc' }, { level: 'asc' }],
      select: { id: true, name: true, level: true, type: true },
    });
  }

  // ------------------------------------------------------------------ students

  async students(schoolId: string, userId: string) {
    const school = await this.owned(schoolId, userId);
    if (!school.viewOpen) return { school, locked: true as const };
    return { school, locked: false as const, ...(await this.studentsData(schoolId, userId)) };
  }

  /** The figures with no access check (automatic reports). userId: whose other schools count as theirs. */
  async studentsData(schoolId: string, userId: string) {
    const now = new Date();
    const { cur, prev } = await this.terms(schoolId);
    const from = cur ? new Date(cur.startDate) : new Date(now.getTime() - 90 * DAY);
    const into = cur ? Math.max(0, Math.min(now.getTime(), new Date(cur.endDate).getTime()) - from.getTime()) : 0;
    const then = prev ? new Date(new Date(prev.startDate).getTime() + into) : null;

    const [levels, nowRows, thenRows, students, applications, accepted, arrivals, left, transfersIn, transfersOut, owned] = await Promise.all([
      this.levels(schoolId),
      this.prisma.enrollment.findMany({ where: { schoolId, isActive: true }, select: { studentId: true, classArm: { select: { classLevelId: true } } } }),
      then
        ? this.prisma.enrollment.findMany({
            where: { schoolId, enrollmentDate: { lte: then }, OR: [{ endedAt: null }, { endedAt: { gt: then } }] },
            orderBy: { enrollmentDate: 'desc' },
            select: { studentId: true, classArm: { select: { classLevelId: true } } },
          })
        : Promise.resolve([]),
      this.prisma.student.groupBy({ by: ['gender'], where: { enrollments: { some: { schoolId, isActive: true } } }, _count: { _all: true } }),
      this.prisma.admissionApplication.count({ where: { schoolId, createdAt: { gte: from } } }),
      this.prisma.admissionApplication.count({ where: { schoolId, status: 'ACCEPTED', updatedAt: { gte: from } } }),
      this.prisma.enrollment.findMany({ where: { schoolId, enrollmentDate: { gte: from } }, select: { studentId: true }, distinct: ['studentId'] }),
      this.prisma.enrollment.groupBy({ by: ['endReason'], where: { schoolId, endedAt: { gte: from } }, _count: { _all: true } }),
      this.prisma.transfer.count({ where: { toSchoolId: schoolId, status: 'COMPLETED', completedAt: { gte: from } } }),
      this.prisma.transfer.findMany({ where: { fromSchoolId: schoolId, status: 'COMPLETED', completedAt: { gte: from } }, select: { toSchoolId: true } }),
      this.prisma.schoolOwnership.findMany({ where: { userId, status: 'ACTIVE' }, select: { schoolId: true } }),
    ]);

    // Students new to the school this term: no enrollment here before the term began
    const arrivedIds = arrivals.map((a) => a.studentId);
    const earlier = arrivedIds.length
      ? await this.prisma.enrollment.findMany({ where: { schoolId, studentId: { in: arrivedIds }, enrollmentDate: { lt: from } }, select: { studentId: true }, distinct: ['studentId'] })
      : [];
    const joined = arrivedIds.length - earlier.length;

    // One count per student, at their class level then and now
    const perLevel = (rows: Array<{ studentId: string; classArm: { classLevelId: string } | null }>) => {
      const seen = new Set<string>();
      const m = new Map<string, number>();
      for (const r of rows) {
        if (seen.has(r.studentId)) continue;
        seen.add(r.studentId);
        const k = r.classArm?.classLevelId ?? 'none';
        m.set(k, (m.get(k) ?? 0) + 1);
      }
      return { m, total: seen.size };
    };
    const a = perLevel(nowRows);
    const b = perLevel(thenRows);
    const byLevel = levels
      .map((l) => ({ name: l.name, section: l.type, now: a.m.get(l.id) ?? 0, before: then && b.total ? (b.m.get(l.id) ?? 0) : null }))
      .filter((l) => l.now || l.before);
    if (a.m.get('none')) byLevel.push({ name: 'No class yet', section: 'NONE', now: a.m.get('none')!, before: null });

    const ownedIds = new Set(owned.map((o) => o.schoolId));
    const REASON: Record<string, string> = { LEFT: 'Left', TRANSFERRED_OUT: 'Transferred out', GRADUATED: 'Graduated', EXPELLED: 'Expelled', DECEASED: 'Deceased', OTHER: 'Other' };
    return {
      term: cur ? { label: cur.label } : null,
      compareWith: prev ? { label: prev.label } : null,
      total: { now: a.total, before: then && b.total ? b.total : null, change: then && b.total ? change(a.total, b.total) : null },
      byLevel,
      gender: students.map((g) => ({ gender: g.gender, count: g._count._all })),
      thisTerm: {
        applications,
        accepted,
        joined,
        left: left.map((l) => ({ reason: REASON[l.endReason ?? ''] ?? 'Not given', count: l._count._all })).sort((x, y) => y.count - x.count),
        transfersIn,
        transfersOut: transfersOut.length,
        /** Moved to another school this proprietor owns */
        toYourSchools: transfersOut.filter((t) => t.toSchoolId && ownedIds.has(t.toSchoolId)).length,
      },
    };
  }

  // ------------------------------------------------------------------ academics

  async academics(schoolId: string, userId: string) {
    const school = await this.owned(schoolId, userId);
    if (!school.viewOpen) return { school, locked: true as const };
    return { school, locked: false as const, ...(await this.academicsData(schoolId, userId)) };
  }

  /** The figures with no access check (automatic reports). userId: whose other schools count as theirs. */
  async academicsData(schoolId: string, _userId?: string) {
    const { cur } = await this.terms(schoolId);

    // Release status this term, per class with students
    const [arms, classResults] = await Promise.all([
      this.prisma.classArm.findMany({
        where: { classLevel: { schoolId }, isActive: true, enrollments: { some: { isActive: true } } },
        select: { id: true, name: true, classLevel: { select: { name: true, level: true, type: true } } },
      }),
      cur ? this.prisma.classResult.findMany({ where: { schoolId, termId: { in: cur.termIds } }, select: { classArmId: true, status: true, releasedAt: true } }) : Promise.resolve([]),
    ]);
    const statusOf = new Map(classResults.map((r) => [r.classArmId, r]));
    const release = arms
      .sort((x, y) => `${x.classLevel.type}${String(x.classLevel.level).padStart(3, '0')}${x.name}`.localeCompare(`${y.classLevel.type}${String(y.classLevel.level).padStart(3, '0')}${y.name}`))
      .map((arm) => ({ name: `${arm.classLevel.name} ${arm.name}`.trim(), status: statusOf.get(arm.id)?.status ?? 'OPEN', releasedAt: statusOf.get(arm.id)?.releasedAt ?? null }));

    // The two latest terms with released report cards, sections merged by term and session
    const releasedTerms = await this.prisma.studentTermReport.findMany({
      where: { schoolId, releasedAt: { not: null } },
      select: { termId: true },
      distinct: ['termId'],
    });
    const termRows = releasedTerms.length
      ? await this.prisma.term.findMany({
          where: { id: { in: releasedTerms.map((t) => t.termId) } },
          select: { id: true, name: true, number: true, startDate: true, academicSession: { select: { name: true } } },
        })
      : [];
    const periods = new Map<string, { label: string; start: Date; ids: string[] }>();
    for (const t of termRows) {
      const k = `${t.academicSession.name}|${t.number}`;
      const p = periods.get(k) ?? { label: `${t.name} ${t.academicSession.name}`, start: t.startDate, ids: [] };
      p.ids.push(t.id);
      if (t.startDate < p.start) p.start = t.startDate;
      periods.set(k, p);
    }
    const [latest, before] = [...periods.values()].sort((x, y) => y.start.getTime() - x.start.getTime());
    const averages = async (ids: string[]) => {
      const reports = await this.prisma.studentTermReport.findMany({
        where: { schoolId, termId: { in: ids }, releasedAt: { not: null } },
        select: { snapshot: true, classArm: { select: { classLevel: { select: { id: true, name: true, level: true, type: true } } } } },
      });
      const overall = { sum: 0, n: 0 };
      const levels = new Map<string, { name: string; order: string; sum: number; n: number }>();
      const subjects = new Map<string, { sum: number; n: number }>();
      const cells = new Map<string, { level: string; subject: string; sum: number; n: number }>();
      for (const r of reports) {
        const snap = r.snapshot as { average?: number; subjects?: Array<{ name: string; total: number | null }> } | null;
        const lvl = r.classArm.classLevel;
        if (typeof snap?.average === 'number') {
          overall.sum += snap.average;
          overall.n++;
          const l = levels.get(lvl.id) ?? { name: lvl.name, order: `${lvl.type}${String(lvl.level).padStart(3, '0')}`, sum: 0, n: 0 };
          l.sum += snap.average;
          l.n++;
          levels.set(lvl.id, l);
        }
        for (const sub of snap?.subjects ?? []) {
          if (typeof sub.total !== 'number') continue;
          const s = subjects.get(sub.name) ?? { sum: 0, n: 0 };
          s.sum += sub.total;
          s.n++;
          subjects.set(sub.name, s);
          const ck = `${lvl.id}|${sub.name}`;
          const c = cells.get(ck) ?? { level: lvl.name, subject: sub.name, sum: 0, n: 0 };
          c.sum += sub.total;
          c.n++;
          cells.set(ck, c);
        }
      }
      return { overall: overall.n ? overall.sum / overall.n : null, students: overall.n, levels, subjects, cells };
    };
    const [a, b] = await Promise.all([latest ? averages(latest.ids) : null, before ? averages(before.ids) : null]);
    const round = (v: number) => Math.round(v * 10) / 10;

    // Biggest rises and falls: one subject in one class level, with at least 3 students both terms
    const moves =
      a && b
        ? [...a.cells.entries()]
            .map(([k, c]) => {
              const p = b.cells.get(k);
              return p && c.n >= 3 && p.n >= 3 ? { level: c.level, subject: c.subject, now: round(c.sum / c.n), before: round(p.sum / p.n), diff: round(c.sum / c.n - p.sum / p.n) } : null;
            })
            .filter((x): x is NonNullable<typeof x> => !!x && Math.abs(x.diff) >= 1)
            .sort((x, y) => y.diff - x.diff)
        : [];

    return {
      term: cur ? { label: cur.label } : null,
      release,
      latest: latest && a
        ? {
            label: latest.label,
            students: a.students,
            average: a.overall === null ? null : round(a.overall),
            previous: before && b ? { label: before.label, average: b.overall === null ? null : round(b.overall) } : null,
            byLevel: [...a.levels.entries()]
              .sort((x, y) => x[1].order.localeCompare(y[1].order))
              .map(([id, l]) => {
                const p = b?.levels.get(id);
                return { name: l.name, average: round(l.sum / l.n), before: p ? round(p.sum / p.n) : null, students: l.n };
              }),
            bySubject: [...a.subjects.entries()]
              .map(([name, s]) => {
                const p = b?.subjects.get(name);
                return { name, average: round(s.sum / s.n), before: p ? round(p.sum / p.n) : null };
              })
              .sort((x, y) => y.average - x.average),
            rises: moves.filter((m) => m.diff > 0).slice(0, 5),
            falls: moves.filter((m) => m.diff < 0).reverse().slice(0, 5),
          }
        : null,
    };
  }

  // ------------------------------------------------------------------ staff

  async staff(schoolId: string, userId: string) {
    const school = await this.owned(schoolId, userId);
    if (!school.viewOpen) return { school, locked: true as const };
    return { school, locked: false as const, ...(await this.staffData(schoolId, userId)) };
  }

  /** The figures with no access check (automatic reports). userId: whose other schools count as theirs. */
  async staffData(schoolId: string, _userId?: string) {
    const [teachers, temporary, admins, studentsNow, kinds, armsNoTeacher] = await Promise.all([
      this.prisma.teacher.count({ where: { schoolId } }),
      this.prisma.teacher.count({ where: { schoolId, isTemporary: true } }),
      this.prisma.schoolAdmin.count({ where: { schoolId } }),
      this.studentsNow(schoolId),
      Promise.all((['SECONDARY', 'PRIMARY'] as const).map(async (k) => ((await this.prisma.classLevel.count({ where: { schoolId, type: k, isActive: true } })) ? k : null))),
      this.prisma.classArm.findMany({
        where: {
          classLevel: { schoolId },
          isActive: true,
          classTeacherId: null,
          enrollments: { some: { isActive: true } },
          classTeachers: { none: { OR: [{ isPrimary: true }, { isFormTeacher: true }] } },
        },
        select: { name: true, classLevel: { select: { name: true, level: true, type: true } } },
      }),
    ]);
    // The teaching-load board: lessons a week nobody can teach, and which subjects need people
    const sections = await Promise.all(
      kinds
        .filter((k): k is 'SECONDARY' | 'PRIMARY' => !!k)
        .map(async (kind) => {
          try {
            const b = await this.board.getBoard(schoolId, kind);
            const an = b.analysis as LoadAnalysis;
            return {
              kind,
              unstaffedLessons: an.summary.unstaffedLessons,
              uncoveredLessons: an.summary.uncoveredLessons,
              teachersNeeded: an.summary.teachersNeeded,
              overloaded: an.summary.over,
              gaps: an.gaps
                .filter((g) => g.shortfall > 0 || g.unstaffed > 0)
                .sort((x, y) => y.shortfall - x.shortfall)
                .slice(0, 8)
                .map((g) => ({ subject: g.subjectName, unstaffed: g.unstaffed, shortfall: g.shortfall, hires: g.hires })),
            };
          } catch {
            return null; // a section without a subject plan has no load figures yet
          }
        }),
    );
    return {
      teachers,
      temporary,
      admins,
      students: studentsNow,
      studentsPerTeacher: teachers ? Math.round((studentsNow / teachers) * 10) / 10 : null,
      classesWithoutTeacher: armsNoTeacher
        .sort((x, y) => `${x.classLevel.type}${String(x.classLevel.level).padStart(3, '0')}`.localeCompare(`${y.classLevel.type}${String(y.classLevel.level).padStart(3, '0')}`))
        .map((a) => `${a.classLevel.name} ${a.name}`.trim()),
      sections: sections.filter((x): x is NonNullable<typeof x> => !!x),
    };
  }

  // ------------------------------------------------------------------ several schools

  /**
   * Every school side by side, and totals. Only schools whose plan includes the view count
   * (decided 12/26: across several schools, only Pro and up show); the rest are listed apart.
   */
  async overview(userId: string) {
    const schools = await this.schools(userId);
    if (!schools.length) throw new ForbiddenException('Only a confirmed proprietor can see this.');
    const open = schools.filter((s) => s.viewOpen);
    const now = new Date();
    const rows = await Promise.all(
      open.map(async (school) => {
        try {
          const { owedAging: _a, needs, ...f } = await this.homeFigures(school.id, now);
          return { school, needs: needs.length, ...f };
        } catch {
          return { school, failed: true as const };
        }
      }),
    );
    const ok = rows.filter((r): r is Extract<(typeof rows)[number], { students: unknown }> => 'students' in r);
    const sum = (f: (r: (typeof ok)[number]) => number) => ok.reduce((a, r) => a + f(r), 0);
    const marks = sum((r) => r.attendance?.marked ?? 0);
    const before = ok.every((r) => r.money.collectedBefore !== null) ? sum((r) => r.money.collectedBefore ?? 0) : null;
    const studentsBefore = ok.every((r) => r.students.before !== null) ? sum((r) => r.students.before ?? 0) : null;
    const collected = sum((r) => r.money.collected);
    const students = sum((r) => r.students.now);
    return {
      totals: {
        schools: ok.length,
        students,
        studentsChange: studentsBefore ? (students - studentsBefore) / studentsBefore : null,
        billed: sum((r) => r.money.billed),
        collected,
        collectedChange: before ? (collected - before) / before : null,
        owed: sum((r) => r.money.owed),
        attendance: marks ? sum((r) => (r.attendance ? r.attendance.rate * r.attendance.marked : 0)) / marks : null,
        released: sum((r) => r.results.released),
        classes: sum((r) => r.results.classes),
        needs: sum((r) => r.needs),
      },
      schools: rows,
      notIncluded: schools.filter((s) => !s.viewOpen),
    };
  }

  /**
   * A confirmed proprietor adds a school. The person who runs it gets the school's first login, as at
   * sign-up; the proprietor owns it from the start, and one review covers the school's documents and
   * their proof of owning it.
   */
  async addSchool(userId: string, dto: Omit<RegisterSchoolDto, 'proprietor'>) {
    const [owned, me] = await Promise.all([
      this.prisma.schoolOwnership.count({ where: { userId, status: 'ACTIVE' } }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true, email: true, phone: true } }),
    ]);
    if (!owned || !me) throw new ForbiddenException('Only a confirmed proprietor can add a school here. New owners register at sign-up.');
    if (!dto.registrantRole || dto.registrantRole === 'PROPRIETOR') throw new BadRequestException('Choose who runs the school: principal, head teacher or administrator.');
    if (dto.owner.email.toLowerCase().trim() === (me.email ?? '').toLowerCase()) {
      throw new BadRequestException('Name the person who runs the school day to day; they get their own login.');
    }
    const r = await this.registration.registerSchool(
      { ...dto, proprietor: { firstName: me.firstName, lastName: me.lastName, email: me.email!, phone: me.phone ?? undefined } } as RegisterSchoolDto,
      { proprietorUserId: userId },
    );
    const school = await this.prisma.school.findFirst({ where: { name: r.schoolName }, orderBy: { createdAt: 'desc' }, select: { id: true, name: true } });
    return { school, runnerEmail: r.email };
  }
}
