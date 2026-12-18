import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';

export interface TeacherBrief {
  id: string;
  name: string;
  photo: string | null;
}

export interface ClassSubjectRow {
  subjectId: string;
  name: string;
  /** COMPULSORY | ELECTIVE | TRADE | ... from the level's weekly plan */
  kind: string;
  /** Planned lessons a week */
  periods: number;
  /** Lessons on this term's timetable for this class */
  scheduled: number;
  teacher: TeacherBrief | null;
  /** Primary: no subject teacher of its own, so the class teacher takes it */
  viaClassTeacher: boolean;
  /** Secondary option block the subject runs in (the whole level splits by choice) */
  block: string | null;
}

export interface ClassTeaching {
  classArmId: string;
  className: string;
  section: 'PRIMARY' | 'SECONDARY';
  session: { id: string; name: string } | null;
  formTeacher: TeacherBrief | null;
  subjects: ClassSubjectRow[];
}

type Arm = { id: string; name: string; classLevelId: string; classTeacherId: string | null; classLevel: { name: string; type: string; schoolId: string } };

/**
 * Who teaches what in a class arm, read the same way as the who-teaches board: the level's
 * weekly plan, this session's assignments (older rows without a session as a fallback), the
 * class teacher covering Primary subjects with no teacher of their own, and option blocks.
 * Admin, teacher and student screens all read this, so they always agree.
 */
@Injectable()
export class ClassTeachingService {
  constructor(private readonly prisma: PrismaService) {}

  async forArm(schoolId: string, classArmId: string): Promise<ClassTeaching> {
    const arm = await this.prisma.classArm.findFirst({
      where: { id: classArmId, classLevel: { schoolId } },
      select: { id: true, name: true, classLevelId: true, classTeacherId: true, classLevel: { select: { name: true, type: true, schoolId: true } } },
    });
    if (!arm) throw new NotFoundException('Class not found');
    const [result] = await this.forArms(schoolId, [arm]);
    return result;
  }

  /** Several arms in one round of queries (a teacher's or a student's classes). */
  async forArms(schoolId: string, arms: Arm[]): Promise<ClassTeaching[]> {
    if (!arms.length) return [];
    const armIds = arms.map((a) => a.id);
    const levelIds = [...new Set(arms.map((a) => a.classLevelId))];
    const sections = [...new Set(arms.map((a) => a.classLevel.type))];

    const [sessions, plan, rows, primaryRows, blocks, lessons, teachers] = await Promise.all([
      this.prisma.academicSession.findMany({
        where: { schoolId, status: 'ACTIVE', schoolType: { in: sections } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, name: true, schoolType: true, terms: { where: { status: 'ACTIVE' }, select: { id: true } } },
      }),
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, classLevelId: { in: levelIds }, subject: { isActive: true } },
        select: { classLevelId: true, subjectId: true, kind: true, periodsPerWeek: true, subject: { select: { name: true } } },
      }),
      this.prisma.classTeacher.findMany({
        where: {
          classArmId: { in: armIds },
          subjectId: { not: null },
          OR: [{ sessionId: null }, { session: { status: 'ACTIVE' } }],
        },
        select: { classArmId: true, subjectId: true, sessionId: true, teacherId: true },
      }),
      // Class teachers recorded the older way: a primary-flagged row with no subject
      this.prisma.classTeacher.findMany({
        where: { classArmId: { in: armIds }, isPrimary: true, subjectId: null },
        orderBy: { createdAt: 'desc' },
        select: { classArmId: true, teacherId: true },
      }),
      this.prisma.optionBlock.findMany({
        where: { schoolId, classLevelId: { in: levelIds } },
        select: { name: true, classLevelId: true, periodsPerWeek: true, options: { select: { subjectId: true, teacherId: true } } },
      }),
      this.prisma.timetablePeriod.groupBy({
        by: ['classArmId', 'subjectId'],
        where: { classArmId: { in: armIds }, type: 'LESSON', subjectId: { not: null }, term: { status: 'ACTIVE' } },
        _count: { _all: true },
      }),
      // The school's teachers, in the same round (a few hundred at most) so names need no extra trip
      this.prisma.teacher.findMany({
        where: { schoolId },
        select: { id: true, firstName: true, lastName: true, profileImage: true },
      }),
    ]);

    const brief = new Map<string, TeacherBrief>(
      teachers.map((t) => [t.id, { id: t.id, name: `${t.firstName} ${t.lastName}`.trim(), photo: t.profileImage }]),
    );

    // One teacher per class and subject: a row for this session wins over an older one
    const cell = new Map<string, (typeof rows)[number]>();
    for (const r of rows) {
      const key = `${r.classArmId}:${r.subjectId}`;
      const seen = cell.get(key);
      if (!seen || (!seen.sessionId && r.sessionId)) cell.set(key, r);
    }
    const scheduled = new Map(lessons.map((l) => [`${l.classArmId}:${l.subjectId}`, l._count._all]));

    return arms.map((arm) => {
      const section = arm.classLevel.type as 'PRIMARY' | 'SECONDARY';
      const session = sessions.find((s) => s.schoolType === section) ?? null;
      const formTeacherId = arm.classTeacherId ?? primaryRows.find((r) => r.classArmId === arm.id)?.teacherId ?? null;
      const levelBlocks = blocks.filter((b) => b.classLevelId === arm.classLevelId);
      const blockOf = new Map<string, { name: string; teacherId: string | null; periods: number }>();
      for (const b of levelBlocks) for (const o of b.options) blockOf.set(o.subjectId, { name: b.name, teacherId: o.teacherId, periods: b.periodsPerWeek });

      const subjects: ClassSubjectRow[] = plan
        .filter((p) => p.classLevelId === arm.classLevelId)
        .map((p) => {
          const block = blockOf.get(p.subjectId);
          const own = cell.get(`${arm.id}:${p.subjectId}`)?.teacherId ?? block?.teacherId ?? null;
          const viaClassTeacher = section === 'PRIMARY' && !own && !!formTeacherId;
          const teacherId = own ?? (viaClassTeacher ? formTeacherId : null);
          return {
            subjectId: p.subjectId,
            name: p.subject.name,
            kind: p.kind,
            periods: block?.periods ?? p.periodsPerWeek,
            scheduled: scheduled.get(`${arm.id}:${p.subjectId}`) ?? 0,
            teacher: teacherId ? brief.get(teacherId) ?? null : null,
            viaClassTeacher,
            block: block?.name ?? null,
          };
        })
        .sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.name.localeCompare(b.name));

      return {
        classArmId: arm.id,
        className: `${arm.classLevel.name} ${arm.name}`.trim(),
        section,
        session: session ? { id: session.id, name: session.name } : null,
        formTeacher: formTeacherId ? brief.get(formTeacherId) ?? null : null,
        subjects,
      };
    });
  }
}

/** Compulsory subjects first, then the rest of the plan */
function kindRank(kind: string) {
  return kind === 'COMPULSORY' ? 0 : 1;
}
