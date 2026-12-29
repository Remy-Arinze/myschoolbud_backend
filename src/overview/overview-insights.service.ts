import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { authCache } from '../auth/auth-cache';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { PermissionResource, hasPrincipalAccess } from '../schools/dto/permission.dto';
import { FinanceInsightsService } from '../bursary/finance-insights.service';

type Section = 'PRIMARY' | 'SECONDARY';

export interface OverviewInsights {
  section: Section;
  term: { name: string; session: string } | null;
  students: {
    total: number;
    female: number;
    male: number;
    newThisTerm: number;
    byTerm: { label: string; students: number; current: boolean }[];
    classes: { name: string; students: number; female: number; male: number }[];
  } | null;
  /** Left out when the admin can't see results; null when nothing is released yet */
  academics?: {
    term: string;
    classesReleased: number;
    students: number;
    average: number;
    passRate: number;
    passMark: number;
    subjects: { name: string; average: number; takers: number }[];
    classes: { name: string; average: number; students: number }[];
  } | null;
  staffing: {
    teachers: number;
    studentsPerTeacher: number | null;
    classTeachers: { covered: number; total: number };
    /** Secondary: compulsory subjects that have a teacher, across classes with students */
    plan: { covered: number; total: number } | null;
    busiest: { name: string; periods: number; subjects: number }[];
  } | null;
  fees: {
    term: string;
    billed: number;
    collected: number;
    outstanding: number;
    rate: number;
    studentsOwing: number;
  } | null;
}

const num = (v: unknown) => Number(v ?? 0) || 0;
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const name = (p: { firstName: string; lastName: string }) => `${p.firstName} ${p.lastName}`.trim();

/**
 * The Overview's Insights tab: how the school is doing, per section. Each block is left out
 * when the admin can't see that area, and fees only show to people allowed into revenue figures.
 */
@Injectable()
export class OverviewInsightsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly finance: FinanceInsightsService,
  ) {}

  async insights(schoolId: string, user: UserWithContext, sectionParam?: string): Promise<OverviewInsights> {
    if (sectionParam && sectionParam !== 'PRIMARY' && sectionParam !== 'SECONDARY') {
      throw new BadRequestException('section must be PRIMARY or SECONDARY');
    }
    // Revenue access takes a few reads of its own: start it now
    const financeAccess = user.role === 'SCHOOL_ADMIN' ? this.finance.access(schoolId, user.id).then((a) => a.canView).catch(() => false) : Promise.resolve(false);
    const [can, terms, allArms] = await Promise.all([
      this.access(schoolId, user),
      this.prisma.term.findMany({
        // Terms that have started, plus a running term opened early (before its start date)
        where: { academicSession: { schoolId, schoolType: { in: ['PRIMARY', 'SECONDARY'] } }, OR: [{ startDate: { lte: new Date() } }, { status: 'ACTIVE' }] },
        orderBy: { startDate: 'desc' },
        take: 12,
        select: { id: true, name: true, number: true, status: true, startDate: true, academicSessionId: true, academicSession: { select: { name: true, schoolType: true } } },
      }),
      this.prisma.classArm.findMany({
        where: { isActive: true, classLevel: { schoolId, type: { in: ['PRIMARY', 'SECONDARY'] }, isActive: true } },
        orderBy: [{ classLevel: { level: 'asc' } }, { name: 'asc' }],
        select: { id: true, name: true, classLevelId: true, classTeacherId: true, classLevel: { select: { name: true, type: true } } },
      }),
    ]);
    const section: Section = (sectionParam as Section) ?? (terms.find((t) => t.status === 'ACTIVE')?.academicSession.schoolType as Section) ?? 'SECONDARY';
    const mine = terms.filter((t) => t.academicSession.schoolType === section);
    const current = mine.find((t) => t.status === 'ACTIVE') ?? mine[0] ?? null;

    const arms = allArms.filter((a) => a.classLevel.type === section);
    const armIds = arms.map((a) => a.id);
    const label = (a: (typeof arms)[number]) => `${a.classLevel.name} ${a.name}`.trim();

    // Who is in the section now: this term's enrolments, or open-ended active ones
    const enrolled =
      can(PermissionResource.STUDENTS) || can(PermissionResource.STAFF)
        ? await this.prisma.enrollment.findMany({
            where: {
              schoolId,
              classArmId: { in: armIds },
              isActive: true,
              ...(current ? { OR: [{ termId: current.id }, { termId: null }] } : {}),
            },
            select: { classArmId: true, createdAt: true, student: { select: { gender: true } } },
          })
        : [];

    const [students, academics, staffing, fees] = await Promise.all([
      can(PermissionResource.STUDENTS) ? this.studentsBlock(schoolId, arms, label, enrolled, mine, current) : null,
      can(PermissionResource.GRADES) ? this.academicsBlock(schoolId, armIds, label, arms, mine) : undefined,
      can(PermissionResource.STAFF) ? this.staffingBlock(schoolId, section, arms, enrolled, current) : null,
      financeAccess.then((ok) => (ok ? this.feesBlock(schoolId, terms) : null)),
    ]);

    return {
      section,
      term: current ? { name: current.name, session: current.academicSession.name } : null,
      students,
      academics,
      staffing,
      fees,
    };
  }

  // ------------------------------------------------------------------ students

  private async studentsBlock(
    schoolId: string,
    arms: { id: string; name: string; classLevel: { name: string } }[],
    label: (a: any) => string,
    enrolled: { classArmId: string | null; createdAt: Date; student: { gender: string | null } }[],
    mine: { id: string; name: string; number: number; startDate: Date; academicSession: { name: string } }[],
    current: { id: string; startDate: Date } | null,
  ): Promise<NonNullable<OverviewInsights['students']>> {
    const isF = (g: string | null) => /^f/i.test(g ?? '');
    const isM = (g: string | null) => /^m/i.test(g ?? '');
    const recent = [...mine].slice(0, 6).reverse();
    const perTerm = recent.length
      ? await this.prisma.enrollment.groupBy({
          by: ['termId'],
          where: { schoolId, termId: { in: recent.map((t) => t.id) }, classArmId: { in: arms.map((a) => a.id) } },
          _count: { _all: true },
        })
      : [];
    const termCount = new Map(perTerm.map((r) => [r.termId, r._count._all]));
    const short = (t: (typeof recent)[number]) => `${t.name.replace(/\s*term$/i, '')} ${t.academicSession.name.replace(/^\d{2}(\d{2})\s*\/\s*\d{2}(\d{2})$/, '$1/$2')}`;

    return {
      total: enrolled.length,
      female: enrolled.filter((e) => isF(e.student.gender)).length,
      male: enrolled.filter((e) => isM(e.student.gender)).length,
      newThisTerm: current ? enrolled.filter((e) => e.createdAt >= current.startDate).length : 0,
      byTerm: recent.map((t) => ({
        label: short(t),
        // The running term counts open-ended enrolments too
        students: t.id === current?.id ? enrolled.length : termCount.get(t.id) ?? 0,
        current: t.id === current?.id,
      })),
      classes: arms
        .map((a) => {
          const list = enrolled.filter((e) => e.classArmId === a.id);
          return { name: label(a), students: list.length, female: list.filter((e) => isF(e.student.gender)).length, male: list.filter((e) => isM(e.student.gender)).length };
        })
        .filter((c) => c.students > 0),
    };
  }

  // ------------------------------------------------------------------ academics

  /** From the latest term with released report cards: frozen snapshots, so figures match the cards. */
  private async academicsBlock(
    schoolId: string,
    armIds: string[],
    label: (a: any) => string,
    arms: { id: string; name: string; classLevel: { name: string } }[],
    mine: { id: string; name: string; academicSession: { name: string } }[],
  ): Promise<OverviewInsights['academics']> {
    if (!armIds.length || !mine.length) return null;
    const latest = await this.prisma.classResult.findFirst({
      where: { schoolId, status: 'RELEASED', classArmId: { in: armIds }, termId: { in: mine.map((t) => t.id) } },
      orderBy: { releasedAt: 'desc' },
      select: { termId: true },
    });
    if (!latest) return null;
    const [reports, policy] = await Promise.all([
      this.prisma.studentTermReport.findMany({
        where: { schoolId, termId: latest.termId, classArmId: { in: armIds }, snapshot: { not: Prisma.AnyNull } },
        select: { classArmId: true, snapshot: true },
      }),
      this.prisma.gradingPolicy.findUnique({ where: { schoolId }, select: { passMark: true } }),
    ]);
    const passMark = num(policy?.passMark ?? 40);
    const term = mine.find((t) => t.id === latest.termId)!;

    const averages: number[] = [];
    const subjects = new Map<string, { sum: number; n: number }>();
    const classes = new Map<string, { sum: number; n: number }>();
    for (const r of reports) {
      const s = r.snapshot as { average?: number | null; subjects?: { name: string; total: number | null }[] } | null;
      if (!s || s.average == null) continue;
      averages.push(num(s.average));
      const c = classes.get(r.classArmId) ?? { sum: 0, n: 0 };
      c.sum += num(s.average);
      c.n += 1;
      classes.set(r.classArmId, c);
      for (const sub of s.subjects ?? []) {
        if (sub.total == null) continue;
        const x = subjects.get(sub.name) ?? { sum: 0, n: 0 };
        x.sum += num(sub.total);
        x.n += 1;
        subjects.set(sub.name, x);
      }
    }
    if (!averages.length) return null;
    const armName = new Map(arms.map((a) => [a.id, label(a)]));

    return {
      term: `${term.name} ${term.academicSession.name}`,
      classesReleased: classes.size,
      students: averages.length,
      average: round2(averages.reduce((a, b) => a + b, 0) / averages.length),
      passRate: averages.filter((a) => a >= passMark).length / averages.length,
      passMark,
      subjects: [...subjects.entries()]
        .map(([n, x]) => ({ name: n, average: round1(x.sum / x.n), takers: x.n }))
        .sort((a, b) => b.average - a.average),
      classes: [...classes.entries()]
        .map(([id, x]) => ({ name: armName.get(id) ?? 'Class', average: round2(x.sum / x.n), students: x.n }))
        .sort((a, b) => b.average - a.average),
    };
  }

  // ------------------------------------------------------------------ staffing

  private async staffingBlock(
    schoolId: string,
    section: Section,
    arms: { id: string; classLevelId: string; classTeacherId: string | null }[],
    enrolled: { classArmId: string | null }[],
    current: { id: string; academicSessionId: string } | null,
  ): Promise<OverviewInsights['staffing']> {
    const populated = arms.filter((a) => enrolled.some((e) => e.classArmId === a.id));
    const [teachers, periods, assigned, plan] = await Promise.all([
      this.prisma.teacher.findMany({
        where: { schoolId, OR: [{ schoolType: section }, { schoolType: null }] },
        select: { id: true, firstName: true, lastName: true },
      }),
      current
        ? this.prisma.timetablePeriod.groupBy({
            by: ['teacherId'],
            where: { termId: current.id, teacherId: { not: null }, classArmId: { in: arms.map((a) => a.id) } },
            _count: { _all: true },
          })
        : [],
      current
        ? this.prisma.classTeacher.findMany({
            where: { classArmId: { in: populated.map((a) => a.id) }, sessionId: current.academicSessionId, subjectId: { not: null } },
            select: { teacherId: true, classArmId: true, subjectId: true },
          })
        : [],
      section === 'SECONDARY' && populated.length
        ? this.prisma.subjectPlanEntry.findMany({
            where: { schoolId, kind: 'COMPULSORY', classLevelId: { in: [...new Set(populated.map((a) => a.classLevelId))] } },
            select: { classLevelId: true, subjectId: true },
          })
        : Promise.resolve([] as { classLevelId: string; subjectId: string }[]),
    ]);

    const has = new Set(assigned.map((x) => `${x.classArmId}:${x.subjectId}`));
    const planTotal = populated.reduce((s, a) => s + plan.filter((p) => p.classLevelId === a.classLevelId).length, 0);
    const planCovered = populated.reduce((s, a) => s + plan.filter((p) => p.classLevelId === a.classLevelId && has.has(`${a.id}:${p.subjectId}`)).length, 0);

    const teacherName = new Map(teachers.map((t) => [t.id, name(t)]));
    const subjectsBy = new Map<string, Set<string>>();
    for (const a of assigned) {
      const set = subjectsBy.get(a.teacherId) ?? new Set<string>();
      set.add(`${a.classArmId}:${a.subjectId}`);
      subjectsBy.set(a.teacherId, set);
    }
    const periodsBy = new Map((periods as { teacherId: string | null; _count: { _all: number } }[]).map((p) => [p.teacherId as string, p._count._all] as const));
    const ids = new Set([...periodsBy.keys(), ...subjectsBy.keys()]);
    const busiest = [...ids]
      .filter((id) => teacherName.has(id))
      .map((id) => ({ name: teacherName.get(id)!, periods: periodsBy.get(id) ?? 0, subjects: subjectsBy.get(id)?.size ?? 0 }))
      .sort((a, b) => b.periods - a.periods || b.subjects - a.subjects)
      .slice(0, 5);

    return {
      teachers: teachers.length,
      studentsPerTeacher: teachers.length ? round1(enrolled.length / teachers.length) : null,
      classTeachers: { covered: populated.filter((a) => a.classTeacherId).length, total: populated.length },
      plan: section === 'SECONDARY' ? { covered: planCovered, total: planTotal } : null,
      busiest,
    };
  }

  // ------------------------------------------------------------------ fees

  /** Whole-school figures for the running term; only for the owner and people they let in. */
  private async feesBlock(
    schoolId: string,
    terms: { id: string; name: string; number: number; status: string; academicSessionId: string; academicSession: { name: string } }[],
  ): Promise<OverviewInsights['fees']> {
    const running = terms.filter((t) => t.status === 'ACTIVE');
    if (!running.length) return null;
    const invoices = await this.prisma.invoice.findMany({
      where: {
        schoolId,
        status: { not: 'VOID' },
        structure: {
          OR: [
            { termId: { in: running.map((t) => t.id) } },
            // Session-wide fees belong to the first term of their session
            ...running.filter((t) => t.number === 1).map((t) => ({ termId: null, academicSessionId: t.academicSessionId })),
          ],
        },
      },
      select: { studentId: true, totalAmount: true, adjustmentsTotal: true, amountPaid: true, balance: true },
    });
    const billed = invoices.reduce((s, i) => s + num(i.totalAmount) + num(i.adjustmentsTotal), 0);
    const collected = invoices.reduce((s, i) => s + num(i.amountPaid), 0);
    return {
      term: `${running[0].name} ${running[0].academicSession.name}`,
      billed,
      collected,
      outstanding: Math.max(0, billed - collected),
      rate: billed ? collected / billed : 0,
      studentsOwing: new Set(invoices.filter((i) => num(i.balance) > 0).map((i) => i.studentId)).size,
    };
  }

  // ------------------------------------------------------------------ access

  private async access(schoolId: string, user: UserWithContext) {
    if (user.role === 'SUPER_ADMIN') return () => true;
    if (user.role !== 'SCHOOL_ADMIN') throw new ForbiddenException('Only school admins can see school insights');
    const admin = await this.prisma.schoolAdmin.findFirst({ where: { userId: user.id, schoolId }, select: { id: true, accessTier: true } });
    if (!admin) throw new ForbiddenException('Admin profile not found');
    if (hasPrincipalAccess(admin)) return () => true;
    const held = await authCache.get(`perms:${admin.id}`, async () => {
      const rows = await this.prisma.staffPermission.findMany({
        where: { adminId: admin.id },
        select: { permission: { select: { resource: true, type: true } } },
      });
      return rows.map((r) => `${r.permission.resource}:${r.permission.type}`);
    });
    return (resource: PermissionResource) => held.some((h) => h.startsWith(`${resource}:`));
  }
}
