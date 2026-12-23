import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { SchemeOfWorkStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { HANDLED_DELIVERY, lagosToday, schemeProgress, type CoverageWeek } from './scheme-coverage';

const PREPARING: SchemeOfWorkStatus[] = ['QUEUED', 'VERIFYING', 'GENERATING', 'DRAFT', 'APPROVED'];

export type CoverageRow = {
  armId: string;
  className: string;
  levelId: string;
  subjectId: string;
  subject: string;
  teacher: { id: string; name: string } | null;
  lessonsPerWeek: number;
  /** NONE: no scheme for this term; PREPARING: being written or waiting to be published */
  scheme: { id: string; state: 'PUBLISHED' | 'PREPARING' } | { id: null; state: 'NONE' };
  progress: ReturnType<typeof schemeProgress> | null;
};

/**
 * Scheme-of-work coverage across the school for one term: every class and subject on the
 * timetable, how many teaching weeks are over, how many the teacher has marked, and this week's topic.
 */
@Injectable()
export class SchemeCoverageService {
  constructor(private readonly prisma: PrismaService) {}

  async coverage(schoolId: string, opts: { schoolType?: string; termId?: string }) {
    const section = opts.schoolType?.toUpperCase();
    if (section && !['PRIMARY', 'SECONDARY', 'TERTIARY'].includes(section)) throw new BadRequestException('Unknown section.');

    const term = opts.termId
      ? await this.prisma.term.findFirst({
          where: { id: opts.termId, academicSession: { schoolId } },
          select: { id: true, name: true, startDate: true, endDate: true, status: true, academicSession: { select: { name: true, schoolType: true } } },
        })
      : await this.prisma.term.findFirst({
          where: { status: 'ACTIVE', academicSession: { schoolId, ...(section ? { schoolType: section as any } : {}) } },
          orderBy: { startDate: 'desc' },
          select: { id: true, name: true, startDate: true, endDate: true, status: true, academicSession: { select: { name: true, schoolType: true } } },
        });
    if (opts.termId && !term) throw new NotFoundException('Term not found');
    if (!term) return { term: null, today: lagosToday(), rows: [] as CoverageRow[], summary: summarise([]) };
    const termSection = term.academicSession.schoolType;
    if (section && termSection && termSection !== section) throw new BadRequestException('That term belongs to another section.');

    // Round trip 1: who teaches what (the term's timetable, plain ids) and the term's schemes
    const [periods, schemes] = await Promise.all([
      this.prisma.timetablePeriod.findMany({
        where: {
          termId: term.id,
          type: 'LESSON',
          subjectId: { not: null },
          classArmId: { not: null },
          ...(section ? { classArm: { classLevel: { type: section as any } } } : {}),
        },
        select: { subjectId: true, teacherId: true, classArmId: true },
      }),
      this.prisma.schemeOfWork.findMany({
        where: { schoolId, termId: term.id, status: { in: ['PUBLISHED', ...PREPARING] } },
        select: { id: true, status: true, classArmId: true, classLevelId: true, subjectId: true, updatedAt: true },
        orderBy: { updatedAt: 'desc' },
      }),
    ]);
    if (!periods.length) return { term: termInfo(term), today: lagosToday(), rows: [] as CoverageRow[], summary: summarise([]) };

    const published = schemes.filter((s) => s.status === 'PUBLISHED');
    const armIds = [...new Set(periods.map((p) => p.classArmId!))];
    const publishedIds = published.map((s) => s.id);

    // Round trip 2: names, scheme weeks and delivery marks, all at once
    const [subjects, teachers, arms, weeks, deliveries] = await Promise.all([
      this.prisma.subject.findMany({ where: { id: { in: [...new Set(periods.map((p) => p.subjectId!))] } }, select: { id: true, name: true } }),
      this.prisma.teacher.findMany({
        where: { id: { in: [...new Set(periods.map((p) => p.teacherId).filter((x): x is string => !!x))] } },
        select: { id: true, firstName: true, lastName: true },
      }),
      this.prisma.classArm.findMany({ where: { id: { in: armIds } }, select: { id: true, name: true, classLevelId: true, classLevel: { select: { name: true, level: true } } } }),
      publishedIds.length
        ? this.prisma.schemeOfWorkWeek.findMany({
            where: { schemeOfWorkId: { in: publishedIds } },
            select: { id: true, schemeOfWorkId: true, weekNumber: true, calendarStartDate: true, calendarEndDate: true, assessmentType: true, topic: true },
            orderBy: { weekNumber: 'asc' },
          })
        : [],
      publishedIds.length
        ? this.prisma.schemeOfWorkWeekDelivery.findMany({
            where: { classArmId: { in: armIds }, status: { in: [...HANDLED_DELIVERY] }, week: { schemeOfWorkId: { in: publishedIds } } },
            select: { weekId: true, classArmId: true },
          })
        : [],
    ]);
    const subjectName = new Map(subjects.map((x) => [x.id, x.name]));
    const teacherName = new Map(teachers.map((t) => [t.id, `${t.firstName} ${t.lastName}`.trim()]));
    const armById = new Map(arms.map((a) => [a.id, a]));

    type Acc = Omit<CoverageRow, 'scheme' | 'progress' | 'teacher'> & { teachers: Map<string, { n: number; name: string }>; order: number };
    const acc = new Map<string, Acc>();
    for (const p of periods) {
      const arm = armById.get(p.classArmId!);
      if (!arm || !p.subjectId) continue;
      const key = `${arm.id}:${p.subjectId}`;
      let row = acc.get(key);
      if (!row) {
        row = {
          armId: arm.id,
          className: `${arm.classLevel.name} ${arm.name}`.trim(),
          levelId: arm.classLevelId,
          subjectId: p.subjectId,
          subject: subjectName.get(p.subjectId) ?? 'Subject',
          lessonsPerWeek: 0,
          teachers: new Map(),
          order: arm.classLevel.level ?? 0,
        };
        acc.set(key, row);
      }
      row.lessonsPerWeek++;
      if (p.teacherId && teacherName.has(p.teacherId)) {
        const t = row.teachers.get(p.teacherId) ?? { n: 0, name: teacherName.get(p.teacherId)! };
        t.n++;
        row.teachers.set(p.teacherId, t);
      }
    }
    const lines = [...acc.values()];
    const weeksByScheme = new Map<string, CoverageWeek[]>();
    for (const w of weeks) (weeksByScheme.get(w.schemeOfWorkId) ?? weeksByScheme.set(w.schemeOfWorkId, []).get(w.schemeOfWorkId)!).push(w);
    const handledByArm = new Map<string, Set<string>>();
    for (const d of deliveries) if (d.classArmId) (handledByArm.get(d.classArmId) ?? handledByArm.set(d.classArmId, new Set()).get(d.classArmId)!).add(d.weekId);

    // A scheme for the arm wins over one for the whole level; the published one over one being prepared
    const pick = (l: Acc, list: typeof schemes) =>
      list.find((s) => s.classArmId === l.armId && s.subjectId === l.subjectId) ??
      list.find((s) => !s.classArmId && s.classLevelId === l.levelId && s.subjectId === l.subjectId);

    const today = lagosToday();
    const rows: CoverageRow[] = lines
      .sort((a, b) => a.order - b.order || a.className.localeCompare(b.className, undefined, { numeric: true }) || a.subject.localeCompare(b.subject))
      .map((l) => {
        const live = pick(l, published);
        const prep = live ? null : pick(l, schemes);
        const top = [...l.teachers.entries()].sort((a, b) => b[1].n - a[1].n)[0];
        return {
          armId: l.armId,
          className: l.className,
          levelId: l.levelId,
          subjectId: l.subjectId,
          subject: l.subject,
          lessonsPerWeek: l.lessonsPerWeek,
          teacher: top ? { id: top[0], name: top[1].name } : null,
          scheme: live ? { id: live.id, state: 'PUBLISHED' as const } : prep ? { id: prep.id, state: 'PREPARING' as const } : { id: null, state: 'NONE' as const },
          progress: live ? schemeProgress(weeksByScheme.get(live.id) ?? [], handledByArm.get(l.armId) ?? new Set(), today) : null,
        };
      });

    return { term: termInfo(term), today, rows, summary: summarise(rows) };
  }
}

function termInfo(t: { id: string; name: string; startDate: Date; endDate: Date; status: string; academicSession: { name: string; schoolType: string | null } }) {
  const today = lagosToday();
  const started = t.startDate <= today;
  return {
    id: t.id,
    name: t.name,
    session: t.academicSession.name,
    section: t.academicSession.schoolType,
    startDate: t.startDate,
    endDate: t.endDate,
    status: t.status,
    ended: t.endDate.getTime() + 86_400_000 <= today.getTime(),
    weekOfTerm: started ? Math.floor((today.getTime() - t.startDate.getTime()) / (7 * 86_400_000)) + 1 : 0,
  };
}

export function summarise(rows: CoverageRow[]) {
  const live = rows.filter((r) => r.progress);
  return {
    classSubjects: rows.length,
    noScheme: rows.filter((r) => r.scheme.state === 'NONE').length,
    preparing: rows.filter((r) => r.scheme.state === 'PREPARING').length,
    onTrack: live.filter((r) => r.progress!.behind === 0).length,
    behind: live.filter((r) => r.progress!.behind > 0).length,
    /** Three or more weeks not marked */
    farBehind: live.filter((r) => r.progress!.behind >= 3).length,
    weeksDue: live.reduce((n, r) => n + r.progress!.due, 0),
    weeksDone: live.reduce((n, r) => n + r.progress!.due - r.progress!.behind, 0),
  };
}
