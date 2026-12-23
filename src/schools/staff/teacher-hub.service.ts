import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AttendanceService } from '../../attendance/attendance.service';
import { HANDLED_DELIVERY, lagosToday, schemeProgress, type CoverageWeek } from '../scheme-of-work/scheme-coverage';

const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'] as const;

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

    // Progress by the scheme's own dated weeks, the same rule as the school-wide coverage screen
    const [weeks, deliveries] = schemes.length
      ? await Promise.all([
          this.prisma.schemeOfWorkWeek.findMany({
            where: { schemeOfWorkId: { in: schemes.map((s) => s.id) } },
            select: { id: true, schemeOfWorkId: true, weekNumber: true, calendarStartDate: true, calendarEndDate: true, assessmentType: true, topic: true },
            orderBy: { weekNumber: 'asc' },
          }),
          this.prisma.schemeOfWorkWeekDelivery.findMany({
            where: { classArmId: { in: armIds }, status: { in: [...HANDLED_DELIVERY] }, week: { schemeOfWorkId: { in: schemes.map((s) => s.id) } } },
            select: { weekId: true, classArmId: true },
          }),
        ])
      : [[], []];
    const weeksByScheme = new Map<string, CoverageWeek[]>();
    for (const w of weeks) (weeksByScheme.get(w.schemeOfWorkId) ?? weeksByScheme.set(w.schemeOfWorkId, []).get(w.schemeOfWorkId)!).push(w);
    const handledByArm = new Map<string, Set<string>>();
    for (const d of deliveries) if (d.classArmId) (handledByArm.get(d.classArmId) ?? handledByArm.set(d.classArmId, new Set()).get(d.classArmId)!).add(d.weekId);
    const today = lagosToday();

    const classes = taught
      .sort((a, b) => a.className.localeCompare(b.className) || a.subject.localeCompare(b.subject))
      .map((l) => {
        const sheet = sheets.find((s) => s.classArmId === l.armId && s.subjectId === l.subjectId);
        const scheme =
          schemes.find((s) => s.classArmId === l.armId && s.subjectId === l.subjectId && s.termId === l.termId) ??
          schemes.find((s) => !s.classArmId && s.classLevelId === l.levelId && s.subjectId === l.subjectId && s.termId === l.termId);
        const progress = scheme ? schemeProgress(weeksByScheme.get(scheme.id) ?? [], handledByArm.get(l.armId) ?? new Set(), today) : null;
        return {
          ...l,
          sheet: sheet ? { status: sheet.status, submittedAt: sheet.submittedAt, returnReason: sheet.returnReason } : null,
          // delivered: due weeks marked; expected: teaching weeks now over
          scheme: progress ? { weeks: progress.weeks, delivered: progress.due - progress.behind, expected: progress.due, behind: progress.behind } : null,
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
