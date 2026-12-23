import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AttendanceService } from '../../attendance/attendance.service';

const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'] as const;
const DONE = ['DELIVERED', 'COMBINED'] as const;

/**
 * A teacher's term at a glance, for their profile: their week on the timetable, each class and
 * subject they teach with its score sheet and scheme-of-work progress, and their form class's
 * registers.
 */
@Injectable()
export class TeacherHubService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly attendance: AttendanceService,
  ) {}

  async forTeacher(schoolId: string, teacherId: string) {
    const [teacher, terms, formArms] = await Promise.all([
      this.prisma.teacher.findFirst({ where: { id: teacherId, schoolId }, select: { id: true } }),
      this.prisma.term.findMany({
        where: { status: 'ACTIVE', academicSession: { schoolId } },
        select: { id: true, name: true, startDate: true, endDate: true, academicSession: { select: { schoolType: true } } },
      }),
      this.prisma.classArm.findMany({
        where: { classTeacherId: teacherId, isActive: true, classLevel: { schoolId } },
        select: { id: true, name: true, classLevel: { select: { name: true, type: true } } },
        orderBy: [{ classLevel: { level: 'asc' } }, { name: 'asc' }],
      }),
    ]);
    if (!teacher) throw new NotFoundException('Teacher not found');

    const termIds = terms.map((t) => t.id);
    const registers = Promise.all(
      formArms
        .filter((a) => a.classLevel.type !== 'TERTIARY')
        .map(async (a) => ({ arm: a, term: await this.attendance.classTerm(schoolId, a.id, a.classLevel.type) })),
    );

    const periods = termIds.length
      ? await this.prisma.timetablePeriod.findMany({
          where: { teacherId, termId: { in: termIds }, type: 'LESSON' },
          select: {
            dayOfWeek: true,
            startTime: true,
            endTime: true,
            termId: true,
            subjectId: true,
            classArmId: true,
            subject: { select: { name: true } },
            classArm: { select: { id: true, name: true, classLevelId: true, classLevel: { select: { name: true, type: true } } } },
          },
        })
      : [];

    // One line per class and subject taught
    type Line = {
      armId: string;
      className: string;
      section: string;
      levelId: string;
      termId: string;
      subjectId: string;
      subject: string;
      lessonsPerWeek: number;
    };
    const lines = new Map<string, Line>();
    for (const p of periods) {
      if (!p.classArm || !p.subjectId) continue;
      const key = `${p.classArm.id}:${p.subjectId}`;
      const line = lines.get(key);
      if (line) line.lessonsPerWeek++;
      else
        lines.set(key, {
          armId: p.classArm.id,
          className: `${p.classArm.classLevel.name} ${p.classArm.name}`.trim(),
          section: p.classArm.classLevel.type,
          levelId: p.classArm.classLevelId,
          termId: p.termId,
          subjectId: p.subjectId,
          subject: p.subject?.name ?? 'Subject',
          lessonsPerWeek: 1,
        });
    }
    const taught = [...lines.values()];
    const armIds = [...new Set(taught.map((l) => l.armId))];
    const subjectIds = [...new Set(taught.map((l) => l.subjectId))];
    const levelIds = [...new Set(taught.map((l) => l.levelId))];

    const [sheets, schemes] = taught.length
      ? await Promise.all([
          this.prisma.resultSheet.findMany({
            where: { termId: { in: termIds }, classArmId: { in: armIds }, subjectId: { in: subjectIds } },
            select: { classArmId: true, subjectId: true, status: true, submittedAt: true, returnReason: true },
          }),
          this.prisma.schemeOfWork.findMany({
            where: {
              schoolId,
              status: 'PUBLISHED',
              termId: { in: termIds },
              subjectId: { in: subjectIds },
              OR: [{ classArmId: { in: armIds } }, { classArmId: null, classLevelId: { in: levelIds } }],
            },
            select: { id: true, classArmId: true, classLevelId: true, subjectId: true, termId: true, _count: { select: { weeks: true } } },
          }),
        ])
      : [[], []];

    const deliveries = schemes.length
      ? await this.prisma.schemeOfWorkWeekDelivery.groupBy({
          by: ['classArmId', 'weekId'],
          where: { classArmId: { in: armIds }, status: { in: [...DONE] }, week: { schemeOfWorkId: { in: schemes.map((s) => s.id) } } },
        })
      : [];
    const weekScheme = deliveries.length
      ? new Map(
          (
            await this.prisma.schemeOfWorkWeek.findMany({
              where: { id: { in: [...new Set(deliveries.map((d) => d.weekId))] } },
              select: { id: true, schemeOfWorkId: true },
            })
          ).map((w) => [w.id, w.schemeOfWorkId]),
        )
      : new Map<string, string>();
    const deliveredCount = new Map<string, number>();
    for (const d of deliveries) {
      const key = `${d.classArmId}:${weekScheme.get(d.weekId)}`;
      deliveredCount.set(key, (deliveredCount.get(key) ?? 0) + 1);
    }

    const now = Date.now();
    const termById = new Map(terms.map((t) => [t.id, t]));
    const classes = taught
      .sort((a, b) => a.className.localeCompare(b.className) || a.subject.localeCompare(b.subject))
      .map((l) => {
        const sheet = sheets.find((s) => s.classArmId === l.armId && s.subjectId === l.subjectId);
        const scheme =
          schemes.find((s) => s.classArmId === l.armId && s.subjectId === l.subjectId && s.termId === l.termId) ??
          schemes.find((s) => !s.classArmId && s.classLevelId === l.levelId && s.subjectId === l.subjectId && s.termId === l.termId);
        const term = termById.get(l.termId);
        const weeks = scheme?._count.weeks ?? 0;
        const weekOfTerm = term && term.startDate.getTime() <= now ? Math.floor((now - term.startDate.getTime()) / (7 * 86_400_000)) + 1 : 0;
        return {
          ...l,
          sheet: sheet ? { status: sheet.status, submittedAt: sheet.submittedAt, returnReason: sheet.returnReason } : null,
          scheme: scheme
            ? { weeks, delivered: deliveredCount.get(`${l.armId}:${scheme.id}`) ?? 0, expected: Math.min(weeks, Math.max(0, weekOfTerm - 1)) }
            : null,
        };
      });

    const byDay: Record<string, Array<{ start: string; end: string; subject: string; className: string; armId: string | null }>> = {};
    for (const p of periods) {
      (byDay[p.dayOfWeek] ??= []).push({
        start: p.startTime,
        end: p.endTime,
        subject: p.subject?.name ?? 'Lesson',
        className: p.classArm ? `${p.classArm.classLevel.name} ${p.classArm.name}`.trim() : '',
        armId: p.classArm?.id ?? null,
      });
    }
    for (const d of Object.keys(byDay)) byDay[d].sort((a, b) => a.start.localeCompare(b.start));

    return {
      terms: terms.map((t) => ({ id: t.id, name: t.name, section: t.academicSession.schoolType, startDate: t.startDate, endDate: t.endDate })),
      timetable: {
        lessonsPerWeek: periods.length,
        days: DAYS.filter((d) => byDay[d]?.length).map((d) => ({ day: d, lessons: byDay[d] })),
      },
      classes,
      formClasses: (await registers).map(({ arm, term }) => ({
        armId: arm.id,
        className: `${arm.classLevel.name} ${arm.name}`.trim(),
        section: arm.classLevel.type,
        termRunning: !!term.term,
        schoolDay: term.schoolDay,
        todayTaken: term.todayTaken ?? false,
        registersTaken: term.registersTaken ?? 0,
        schoolDaysSoFar: term.schoolDaysSoFar ?? 0,
        inSchoolPercent: term.inSchoolPercent ?? null,
      })),
    };
  }
}

export type TeacherHub = Awaited<ReturnType<TeacherHubService['forTeacher']>>;
