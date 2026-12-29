import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { authCache } from '../auth/auth-cache';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { PermissionResource, hasPrincipalAccess } from '../schools/dto/permission.dto';
import { ResultsService } from '../results/results.service';
import { AttendanceService } from '../attendance/attendance.service';
import { lagosHour } from '../attendance/school-days';

export type TodoArea = 'teaching' | 'results' | 'timetable' | 'scheme' | 'bursary' | 'admissions' | 'calendar' | 'billing' | 'attendance';

export interface TodoItem {
  key: string;
  area: TodoArea;
  /** urgent: blocks something now · normal: needs doing · info: worth knowing */
  tone: 'urgent' | 'normal' | 'info';
  title: string;
  detail?: string;
  href: string;
  section?: 'PRIMARY' | 'SECONDARY';
}

const DAY = 86_400_000;
const SECTION_NAME = { PRIMARY: 'Primary', SECONDARY: 'Secondary' } as const;
/** Results jobs about missing sheets only matter close to the end of term */
const RESULTS_WINDOW_DAYS = 21;
const TERM_NOTICE_DAYS = 14;
/** How early to flag subjects with no scheme for the next term */
const SCHEME_NOTICE_DAYS = 21;
const PLAN_NOTICE_DAYS = 7;
/** Registers are taken in the morning: from this hour (Lagos) an untaken one is worth chasing */
const REGISTER_CHASE_HOUR = 10;

type Section = keyof typeof SECTION_NAME;
type PopulatedArm = { id: string; name: string; classLevelId: string; classTeacherId: string | null; classLevel: { name: string }; hasLessons: boolean };
type ActiveTerm = { id: string; name: string; startDate: Date; endDate: Date; examStart: Date | null; sessionId: string; section: Section };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const names = (list: string[], max = 3) =>
  list.length <= max ? list.join(', ') : `${list.slice(0, max).join(', ')} and ${list.length - max} more`;

/**
 * The school admin's to-do list: one batched read across areas, trimmed to what this admin may see.
 * Each item links to the page where the job is done.
 */
@Injectable()
export class OverviewTodoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly results: ResultsService,
    private readonly attendance: AttendanceService,
  ) {}

  async todo(schoolId: string, user: UserWithContext): Promise<{ items: TodoItem[] }> {
    const now = new Date();
    const [can, terms, upcoming, subscription, queues, admissions] = await Promise.all([
      this.access(schoolId, user),
      this.prisma.term.findMany({
        where: { status: 'ACTIVE', academicSession: { schoolId, schoolType: { in: ['PRIMARY', 'SECONDARY'] } } },
        select: { id: true, name: true, startDate: true, endDate: true, examStart: true, academicSessionId: true, academicSession: { select: { schoolType: true } } },
      }),
      this.prisma.term.findMany({
        where: {
          status: 'DRAFT',
          startDate: { gte: now, lte: new Date(now.getTime() + TERM_NOTICE_DAYS * DAY) },
          academicSession: { schoolId, schoolType: { in: ['PRIMARY', 'SECONDARY'] } },
        },
        select: { name: true, startDate: true, academicSession: { select: { schoolType: true } } },
      }),
      this.prisma.subscription.findUnique({
        where: { schoolId },
        select: { tier: true, endDate: true, autoRenew: true, autoChargeFailures: true, billingPhase: true },
      }),
      Promise.all([
        this.prisma.payment.count({ where: { schoolId, status: 'PENDING', channel: { not: 'PAYSTACK' } } }),
        this.prisma.invoiceAdjustment.count({ where: { schoolId, status: 'PENDING' } }),
        this.prisma.feePriceChange.count({ where: { schoolId, status: 'PENDING' } }),
      ]),
      this.prisma.admissionApplication.count({ where: { schoolId, status: 'PENDING' } }),
    ]);

    const active: ActiveTerm[] = terms.map((t) => ({
      id: t.id,
      name: t.name,
      startDate: t.startDate,
      endDate: t.endDate,
      examStart: t.examStart,
      sessionId: t.academicSessionId,
      section: t.academicSession.schoolType as Section,
    }));

    const perTerm = await Promise.all(
      active.map(async (t) => {
        const needArms = can(PermissionResource.SUBJECTS) || can(PermissionResource.TIMETABLES);
        const armsP = needArms ? this.populatedArms(schoolId, t) : Promise.resolve([]);
        const [registers, teaching, timetable, schemes, results] = await Promise.all([
          can(PermissionResource.STUDENTS) && lagosHour(now) >= REGISTER_CHASE_HOUR ? this.untakenRegisters(schoolId, t) : [],
          can(PermissionResource.SUBJECTS) ? armsP.then((arms) => this.teachingGaps(schoolId, t, arms)) : [],
          can(PermissionResource.TIMETABLES) ? armsP.then((arms) => this.timetableGaps(t, arms)) : [],
          can(PermissionResource.SCHEME_OF_WORK) ? this.schemeDrafts(schoolId, t) : [],
          can(PermissionResource.GRADES) ? this.resultJobs(schoolId, t, user, now) : [],
        ]);
        return [...registers, ...results, ...teaching, ...timetable, ...schemes];
      }),
    );

    const items: TodoItem[] = perTerm.flat();
    if (can(PermissionResource.SCHEME_OF_WORK)) items.push(...(await this.schemeGaps(schoolId, active, now)));
    const multi = new Set(active.map((t) => t.section)).size > 1;

    // School year: terms ending or starting soon
    if (can(PermissionResource.SESSIONS)) {
      // Sections ending the same term on the same day read as one line
      const ending = new Map<string, ActiveTerm[]>();
      for (const t of active) {
        const days = Math.ceil((t.endDate.getTime() - now.getTime()) / DAY);
        if (days < 0 || days > TERM_NOTICE_DAYS) continue;
        const k = `${t.name}|${days}`;
        ending.set(k, [...(ending.get(k) ?? []), t]);
      }
      for (const [k, group] of ending) {
        const days = Number(k.split('|')[1]);
        const one = group.length === 1 && multi ? group[0] : null;
        items.push({
          key: `term-ends-${group.map((t) => t.id).join('-')}`,
          area: 'calendar',
          tone: 'info',
          section: one?.section,
          title: `${group[0].name}${one ? ` (${SECTION_NAME[one.section]})` : ''} ends ${days === 0 ? 'today' : `in ${plural(days, 'day')}`}`,
          detail: "Check the next term's dates and that results are on track.",
          href: '/dashboard/school/calendar',
        });
      }
      for (const t of upcoming) {
        const section = t.academicSession.schoolType as Section;
        const days = Math.max(0, Math.ceil((t.startDate.getTime() - now.getTime()) / DAY));
        items.push({
          key: `term-starts-${section}-${t.name}`,
          area: 'calendar',
          tone: 'info',
          section,
          title: `${t.name}${multi ? ` (${SECTION_NAME[section]})` : ''} starts ${days === 0 ? 'today' : `in ${plural(days, 'day')}`}`,
          detail: 'Confirm its dates, holidays and exam window.',
          href: '/dashboard/school/calendar',
        });
      }
    }

    // Bursary queues
    if (can(PermissionResource.BURSARY)) {
      const [proofs, adjustments, priceChanges] = queues;
      if (proofs > 0) {
        items.push({
          key: 'bursary-proofs',
          area: 'bursary',
          tone: 'normal',
          title: `${plural(proofs, 'payment proof')} to review`,
          detail: 'Confirm them so students get their receipts.',
          href: '/dashboard/school/bursary/payments?tab=review',
        });
      }
      if (adjustments + priceChanges > 0) {
        items.push({
          key: 'bursary-approvals',
          area: 'bursary',
          tone: 'normal',
          title: `${plural(adjustments + priceChanges, 'fee change')} waiting for approval`,
          detail: [adjustments && plural(adjustments, 'discount or waiver', 'discounts or waivers'), priceChanges && plural(priceChanges, 'price change')]
            .filter(Boolean)
            .join(' and '),
          href: '/dashboard/school/bursary/invoices?tab=approvals',
        });
      }
    }

    if (can(PermissionResource.ADMISSIONS) && admissions > 0) {
      items.push({
        key: 'admissions',
        area: 'admissions',
        tone: 'normal',
        title: `${plural(admissions, 'application')} waiting for a decision`,
        href: '/dashboard/school/applications',
      });
    }

    // Billing
    if (can(PermissionResource.SUBSCRIPTIONS) && subscription && subscription.tier !== 'FREE') {
      if (subscription.autoChargeFailures > 0) {
        items.push({
          key: 'billing-charge-failed',
          area: 'billing',
          tone: 'urgent',
          title: 'Auto-renew could not charge your card',
          detail: 'Pay now or update the card to keep your plan.',
          href: '/dashboard/school/subscription',
        });
      } else if (subscription.billingPhase !== 'OK') {
        items.push({
          key: 'billing-grace',
          area: 'billing',
          tone: 'urgent',
          title: 'Your plan has ended',
          detail: 'Renew to keep every feature working.',
          href: '/dashboard/school/subscription',
        });
      } else if (subscription.endDate && !subscription.autoRenew) {
        const days = Math.ceil((subscription.endDate.getTime() - now.getTime()) / DAY);
        if (days >= 0 && days <= PLAN_NOTICE_DAYS) {
          items.push({
            key: 'billing-ending',
            area: 'billing',
            tone: 'normal',
            title: `Your plan ends ${days === 0 ? 'today' : `in ${plural(days, 'day')}`}`,
            detail: 'Renew now, or turn on auto-renew.',
            href: '/dashboard/school/subscription',
          });
        }
      }
    }

    const rank = { urgent: 0, normal: 1, info: 2 };
    items.sort((a, b) => rank[a.tone] - rank[b.tone]);
    return { items };
  }

  /** What this admin may read. Principal-tier admins see everything, as in PermissionGuard. */
  private async access(schoolId: string, user: UserWithContext) {
    if (user.role === 'SUPER_ADMIN') return () => true;
    if (user.role !== 'SCHOOL_ADMIN') throw new ForbiddenException('Only school admins have a to-do list');
    const admin = await this.prisma.schoolAdmin.findFirst({
      where: { userId: user.id, schoolId },
      select: { id: true, accessTier: true },
    });
    if (!admin) throw new ForbiddenException('Admin profile not found');
    if (hasPrincipalAccess(admin)) return () => true;
    const held = await authCache.get(`perms:${admin.id}`, async () => {
      const rows = await this.prisma.staffPermission.findMany({
        where: { adminId: admin.id },
        select: { permission: { select: { resource: true, type: true } } },
      });
      return rows.map((r) => `${r.permission.resource}:${r.permission.type}`);
    });
    // Any level on a resource covers reading it
    return (resource: PermissionResource) => held.some((h) => h.startsWith(`${resource}:`));
  }

  /** This section's classes that have students this term, with whether they have lessons on the timetable. */
  private async populatedArms(schoolId: string, t: ActiveTerm): Promise<PopulatedArm[]> {
    const [arms, withLessons, withStudents] = await Promise.all([
      this.prisma.classArm.findMany({
        where: { isActive: true, classLevel: { schoolId, type: t.section, isActive: true } },
        select: { id: true, name: true, classLevelId: true, classTeacherId: true, classLevel: { select: { name: true } } },
      }),
      this.prisma.timetablePeriod.groupBy({ by: ['classArmId'], where: { termId: t.id, classArmId: { not: null } } }),
      this.prisma.enrollment.groupBy({
        by: ['classArmId'],
        where: { schoolId, classArmId: { not: null }, OR: [{ termId: t.id }, { termId: null, isActive: true }] },
      }),
    ]);
    const planned = new Set(withLessons.map((x) => x.classArmId));
    const populated = new Set(withStudents.map((x) => x.classArmId));
    return arms.filter((a) => populated.has(a.id)).map((a) => ({ ...a, hasLessons: planned.has(a.id) }));
  }

  /** Compulsory subjects with no teacher in a class (Secondary), or classes with no class teacher (Primary). */
  private async teachingGaps(schoolId: string, t: ActiveTerm, arms: PopulatedArm[]): Promise<TodoItem[]> {
    if (!arms.length) return [];
    const label = (a: (typeof arms)[number]) => `${a.classLevel.name} ${a.name}`.trim();

    if (t.section === 'PRIMARY') {
      const missing = arms.filter((a) => !a.classTeacherId);
      if (!missing.length) return [];
      return [{
        key: `teaching-${t.section}`,
        area: 'teaching',
        tone: 'normal',
        section: t.section,
        title: `${plural(missing.length, 'class', 'classes')} without a class teacher`,
        detail: names(missing.map(label)),
        href: '/dashboard/school/subjects?view=teachers',
      }];
    }

    const [plan, assigned] = await Promise.all([
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, kind: 'COMPULSORY', classLevelId: { in: [...new Set(arms.map((a) => a.classLevelId))] } },
        select: { classLevelId: true, subjectId: true },
      }),
      this.prisma.classTeacher.findMany({
        where: { classArmId: { in: arms.map((a) => a.id) }, sessionId: t.sessionId, subjectId: { not: null } },
        select: { classArmId: true, subjectId: true },
      }),
    ]);
    const has = new Set(assigned.map((x) => `${x.classArmId}:${x.subjectId}`));
    const gaps = arms
      .map((a) => ({ arm: a, count: plan.filter((p) => p.classLevelId === a.classLevelId && !has.has(`${a.id}:${p.subjectId}`)).length }))
      .filter((x) => x.count > 0);
    if (!gaps.length) return [];
    const total = gaps.reduce((s, x) => s + x.count, 0);
    return [{
      key: `teaching-${t.section}`,
      area: 'teaching',
      tone: 'urgent',
      section: t.section,
      title: `${plural(total, 'subject')} without a teacher in ${plural(gaps.length, 'class', 'classes')}`,
      detail: `Scores can't be entered until each has a teacher. ${names(gaps.map((x) => `${label(x.arm)} (${x.count})`))}`,
      href: '/dashboard/school/subjects?view=teachers',
    }];
  }

  /** Classes whose register has not been taken today (only on a school day). */
  private async untakenRegisters(schoolId: string, t: ActiveTerm): Promise<TodoItem[]> {
    const { count } = await this.attendance.untakenToday(schoolId, t.section);
    if (!count) return [];
    return [{
      key: `attendance-${t.section}`,
      area: 'attendance',
      tone: 'normal',
      section: t.section,
      title: `${plural(count, 'register')} not taken today`,
      detail: 'See which classes and who has been away.',
      href: `/dashboard/school/attendance?section=${t.section}`,
    }];
  }

  /** Classes with students but no lessons on this term's timetable. */
  private async timetableGaps(t: ActiveTerm, arms: PopulatedArm[]): Promise<TodoItem[]> {
    const empty = arms.filter((a) => !a.hasLessons);
    if (!empty.length) return [];
    return [{
      key: `timetable-${t.section}`,
      area: 'timetable',
      tone: 'normal',
      section: t.section,
      title: `${plural(empty.length, 'class', 'classes')} with no timetable this term`,
      detail: names(empty.map((a) => `${a.classLevel.name} ${a.name}`.trim())),
      href: '/dashboard/school/timetables',
    }];
  }

  /** Schemes of work drafted for this term but not yet approved. */
  private async schemeDrafts(schoolId: string, t: ActiveTerm): Promise<TodoItem[]> {
    // The term belongs to one section, so this counts that section's schemes only
    const where = { schoolId, termId: t.id };
    const [drafts, approved] = await Promise.all([
      this.prisma.schemeOfWork.count({ where: { ...where, status: 'DRAFT' } }),
      this.prisma.schemeOfWork.count({ where: { ...where, status: 'APPROVED' } }),
    ]);
    const href = '/dashboard/school/subjects?view=schemes&show=setup';
    const items: TodoItem[] = [];
    if (drafts) {
      items.push({
        key: `scheme-${t.section}`,
        area: 'scheme',
        tone: 'info',
        section: t.section,
        title: `${plural(drafts, 'scheme of work', 'schemes of work')} waiting for approval`,
        detail: 'Review and publish them so teachers can start marking weeks.',
        href,
      });
    }
    if (approved) {
      items.push({
        key: `scheme-approved-${t.section}`,
        area: 'scheme',
        tone: 'info',
        section: t.section,
        title: `${plural(approved, 'approved scheme', 'approved schemes')} not published yet`,
        detail: 'Teachers only see a scheme once it is published.',
        href,
      });
    }
    return items;
  }

  /**
   * Subjects on the school's subject plan with no scheme for the running term, or for a term
   * starting within three weeks, so schemes are ready before teaching starts.
   */
  private async schemeGaps(schoolId: string, active: ActiveTerm[], now: Date): Promise<TodoItem[]> {
    const soon = await this.prisma.term.findMany({
      where: {
        status: { not: 'ACTIVE' },
        startDate: { gte: now, lte: new Date(now.getTime() + SCHEME_NOTICE_DAYS * DAY) },
        academicSession: { schoolId, schoolType: { in: ['PRIMARY', 'SECONDARY'] } },
      },
      select: { id: true, name: true, startDate: true, academicSession: { select: { schoolType: true } } },
    });
    const terms = [
      // An active term that hasn't begun yet reads like an upcoming one
      ...active.map((t) => ({
        id: t.id,
        name: t.name,
        section: t.section,
        startsIn: t.startDate > now ? Math.ceil((t.startDate.getTime() - now.getTime()) / DAY) : (null as number | null),
      })),
      ...soon.map((t) => ({
        id: t.id,
        name: t.name,
        section: t.academicSession.schoolType as Section,
        startsIn: Math.max(0, Math.ceil((t.startDate.getTime() - now.getTime()) / DAY)),
      })),
    ];
    if (!terms.length) return [];
    const sections = [...new Set(terms.map((t) => t.section))];
    const termIds = terms.map((t) => t.id);
    // What each level takes: the subject plan, plus anything on that term's timetable (as Prepare schemes reads it)
    const [planned, lessons, arms, live] = await Promise.all([
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, classLevel: { type: { in: sections } } },
        select: { classLevelId: true, subjectId: true, classLevel: { select: { type: true } } },
      }),
      this.prisma.timetablePeriod.groupBy({
        by: ['termId', 'classArmId', 'subjectId'],
        where: { termId: { in: termIds }, type: 'LESSON', subjectId: { not: null }, classArmId: { not: null } },
      }),
      this.prisma.classArm.findMany({
        where: { classLevel: { schoolId, type: { in: sections } } },
        select: { id: true, classLevelId: true },
      }),
      this.prisma.schemeOfWork.findMany({
        where: { schoolId, termId: { in: termIds }, status: { notIn: ['ARCHIVED', 'FAILED', 'CANCELLED'] } },
        select: { termId: true, classLevelId: true, subjectId: true },
      }),
    ]);
    const levelOfArm = new Map(arms.map((a) => [a.id, a.classLevelId]));
    const has = new Set(live.map((l) => `${l.termId}:${l.classLevelId}:${l.subjectId}`));
    const items: TodoItem[] = [];
    for (const t of terms) {
      const needed = new Set(planned.filter((e) => e.classLevel.type === t.section).map((e) => `${e.classLevelId}:${e.subjectId}`));
      for (const l of lessons) {
        const level = l.classArmId ? levelOfArm.get(l.classArmId) : undefined;
        if (l.termId === t.id && level && l.subjectId) needed.add(`${level}:${l.subjectId}`);
      }
      const missing = [...needed].filter((k) => !has.has(`${t.id}:${k}`)).length;
      if (!missing) continue;
      items.push({
        key: `scheme-gaps-${t.id}`,
        area: 'scheme',
        tone: t.startsIn == null ? 'normal' : 'info',
        section: t.section,
        title: `${plural(missing, 'subject has', 'subjects have')} no scheme of work for ${t.name}`,
        detail:
          t.startsIn == null
            ? 'Teachers have no weekly plan to follow. Prepare them from last year’s schemes and the Schoolbud library.'
            : `${t.name} starts ${t.startsIn === 0 ? 'today' : `in ${plural(t.startsIn, 'day')}`}. Prepare them from last year’s schemes and the Schoolbud library.`,
        href: `/dashboard/school/subjects?view=schemes&show=setup&term=${t.id}`,
      });
    }
    return items;
  }

  /** Results: classes to check or release, sheets returned, and sheets missing near the end of term. */
  private async resultJobs(schoolId: string, t: ActiveTerm, user: UserWithContext, now: Date): Promise<TodoItem[]> {
    const { arms } = await this.results.overview(schoolId, t.id, user);
    const href = '/dashboard/school/results';
    const items: TodoItem[] = [];
    const withStudents = arms.filter((a) => a.students > 0 && a.subjects > 0);

    const checked = withStudents.filter((a) => a.status === 'CHECKED');
    if (checked.length) {
      items.push({
        key: `results-release-${t.section}`,
        area: 'results',
        tone: 'urgent',
        section: t.section,
        title: `${plural(checked.length, 'class', 'classes')} checked and ready to release`,
        detail: names(checked.map((a) => a.name)),
        href,
      });
    }

    const ready = withStudents.filter((a) => a.status === 'OPEN' && a.sheetsSubmitted >= a.subjects);
    if (ready.length) {
      items.push({
        key: `results-check-${t.section}`,
        area: 'results',
        tone: 'normal',
        section: t.section,
        title: `${plural(ready.length, 'class', 'classes')} with every subject in, waiting to be checked`,
        detail: names(ready.map((a) => a.name)),
        href,
      });
    }

    const returned = withStudents.reduce((s, a) => s + (a.status === 'OPEN' ? a.sheetsReturned : 0), 0);
    if (returned) {
      items.push({
        key: `results-returned-${t.section}`,
        area: 'results',
        tone: 'info',
        section: t.section,
        title: `${plural(returned, 'score sheet')} sent back to teachers for changes`,
        href,
      });
    }

    const windowOpens = t.examStart ?? new Date(t.endDate.getTime() - RESULTS_WINDOW_DAYS * DAY);
    if (now >= windowOpens) {
      const behind = withStudents.filter((a) => a.status === 'OPEN' && a.sheetsSubmitted < a.subjects);
      const missing = behind.reduce((s, a) => s + (a.subjects - a.sheetsSubmitted), 0);
      if (missing) {
        items.push({
          key: `results-missing-${t.section}`,
          area: 'results',
          tone: 'normal',
          section: t.section,
          title: `${plural(missing, 'score sheet')} not submitted yet`,
          detail: names(behind.map((a) => `${a.name}: ${a.subjects - a.sheetsSubmitted}`)),
          href,
        });
      }
    }
    return items;
  }
}
