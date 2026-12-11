import { BadRequestException, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../database/prisma.service';
import { DASHBOARD_CACHE_INVALIDATE } from '../common/redis/dashboard-cache.events';
import { TEACHING_LOAD_CHANGED } from './teaching-load.events';
import { analyzeTeachingLoad, type Lesson } from './teaching-load';

type SchoolKind = 'PRIMARY' | 'SECONDARY';

export interface TeachingChange {
  classArmId: string;
  subjectId: string;
  /** null takes the teacher off that class */
  teacherId: string | null;
  /** AUTO when the system proposed it (Suggest, Rebalance); default MANUAL. */
  origin?: 'MANUAL' | 'AUTO';
}

/** A teacher's own range and any accepted overload. null clears a value back to the default. */
export interface TeacherLoadSettings {
  maxPeriodsPerWeek?: number | null;
  minPeriodsPerWeek?: number | null;
  loadNote?: string | null;
  overloadApprovedUpTo?: number | null;
  overloadReason?: string | null;
}

/** The class teacher of an arm (primary schools: teaches every subject without a specialist). */
export interface ClassTeacherChange {
  classArmId: string;
  teacherId: string | null;
}

export interface BoardAssignment {
  classArmId: string;
  subjectId: string;
  teacherId: string;
  origin?: 'MANUAL' | 'AUTO';
}

/**
 * Weekly periods each teacher carries: for every class they teach a subject in, the periods
 * that subject has in that class's level plan. Subjects with no plan entry count as 0 (the
 * board flags them so the school can add them to the plan).
 */
export function teacherLoads(
  assignments: BoardAssignment[],
  armLevel: Map<string, string>,
  periodsFor: (classLevelId: string, subjectId: string) => number,
): Map<string, number> {
  const loads = new Map<string, number>();
  for (const a of assignments) {
    const level = armLevel.get(a.classArmId);
    if (!level) continue;
    loads.set(a.teacherId, (loads.get(a.teacherId) ?? 0) + periodsFor(level, a.subjectId));
  }
  return loads;
}

@Injectable()
export class TeachingBoardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
  ) {}

  /** Everything the who-teaches board needs, in one round of parallel queries. */
  async getBoard(schoolId: string, schoolType: SchoolKind) {
    const [levels, plan, subjects, teachers, assignments, policy, session, primaryRows, timetabledRows] = await Promise.all([
      this.prisma.classLevel.findMany({
        where: { schoolId, type: schoolType, isActive: true },
        select: {
          id: true,
          name: true,
          level: true,
          classArms: {
            where: { isActive: true },
            select: { id: true, name: true, classTeacherId: true },
            orderBy: { name: 'asc' },
          },
        },
        orderBy: { level: 'asc' },
      }),
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, classLevel: { type: schoolType } },
        select: { classLevelId: true, subjectId: true, kind: true, periodsPerWeek: true },
      }),
      this.prisma.subject.findMany({
        where: { schoolId, schoolType, isActive: true },
        select: { id: true, name: true, code: true, agoraSubject: { select: { field: true } } },
        orderBy: { name: 'asc' },
      }),
      this.prisma.teacher.findMany({
        where: { schoolId, OR: [{ schoolType }, { schoolType: null }] },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          profileImage: true,
          maxPeriodsPerWeek: true,
          minPeriodsPerWeek: true,
          loadNote: true,
          overloadApprovedUpTo: true,
          overloadReason: true,
          subjectTeachers: { select: { subjectId: true } },
        },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
      }),
      // This session's rows, plus older rows saved before assignments were tied to a session.
      this.prisma.classTeacher.findMany({
        where: {
          subjectId: { not: null },
          classArm: { classLevel: { schoolId, type: schoolType } },
          OR: [{ sessionId: null }, { session: { status: 'ACTIVE', schoolType } }],
        },
        select: { classArmId: true, subjectId: true, teacherId: true, sessionId: true, origin: true },
      }),
      this.prisma.timetablePolicy.findUnique({
        where: { schoolId },
        select: { maxPeriodsPerTeacherPerWeek: true, minPeriodsPerTeacherPerWeek: true, nearFullPercent: true },
      }),
      this.prisma.academicSession.findFirst({
        where: { schoolId, status: 'ACTIVE', schoolType },
        select: { id: true, name: true },
        orderBy: { createdAt: 'desc' },
      }),
      // Class teachers recorded the older way (a ClassTeacher row flagged primary, no subject).
      this.prisma.classTeacher.findMany({
        where: { isPrimary: true, subjectId: null, classArm: { classLevel: { schoolId, type: schoolType } } },
        select: { classArmId: true, teacherId: true },
        orderBy: { createdAt: 'desc' },
      }),
      // Lessons each teacher has on the running term's timetable (to spot drift from the plan).
      this.prisma.timetablePeriod.groupBy({
        by: ['teacherId'],
        where: {
          type: 'LESSON',
          teacherId: { not: null },
          term: { status: 'ACTIVE', academicSession: { schoolId, status: 'ACTIVE', schoolType } },
          classArm: { classLevel: { schoolId, type: schoolType } },
        },
        _count: { _all: true },
      }),
    ]);

    // Option blocks: a blocked subject is one group per level (its own teacher), not one per arm
    const [blocks, blockRows] = schoolType === 'SECONDARY'
      ? await Promise.all([
          this.prisma.optionBlock.findMany({
            where: { schoolId },
            select: {
              id: true, name: true, classLevelId: true, periodsPerWeek: true,
              options: { select: { subjectId: true, teacherId: true } },
            },
          }),
          this.prisma.timetablePeriod.findMany({
            where: {
              type: 'LESSON',
              optionBlockId: { not: null },
              term: { status: 'ACTIVE', academicSession: { schoolId, status: 'ACTIVE', schoolType } },
            },
            select: { optionBlockId: true, dayOfWeek: true, startTime: true },
          }),
        ])
      : [[], []];
    const blocked = new Set(blocks.flatMap((b) => b.options.map((o) => `${b.classLevelId}:${o.subjectId}`)));

    const classTeacherOf = new Map<string, string>();
    for (const r of primaryRows) if (r.classArmId && !classTeacherOf.has(r.classArmId)) classTeacherOf.set(r.classArmId, r.teacherId);
    for (const l of levels) for (const a of l.classArms) if (a.classTeacherId) classTeacherOf.set(a.id, a.classTeacherId);

    // One teacher per class and subject: a session row wins over a legacy one.
    const byCell = new Map<string, (typeof assignments)[number]>();
    for (const a of assignments) {
      const key = `${a.classArmId}:${a.subjectId}`;
      const seen = byCell.get(key);
      if (!seen || (!seen.sessionId && a.sessionId)) byCell.set(key, a);
    }
    const cells: BoardAssignment[] = [...byCell.values()].map((a) => ({
      classArmId: a.classArmId!,
      subjectId: a.subjectId!,
      teacherId: a.teacherId,
      origin: a.origin === 'AUTO' ? 'AUTO' : 'MANUAL',
    }));

    const defaultCap = policy?.maxPeriodsPerTeacherPerWeek ?? 30;
    const loadPolicy = {
      max: defaultCap,
      min: policy?.minPeriodsPerTeacherPerWeek ?? 18,
      nearFullPercent: policy?.nearFullPercent ?? 90,
    };

    // Every lesson a week (class x subject in its level's plan) and who takes it.
    const subjectName = new Map(subjects.map((s) => [s.id, s.name]));
    const cellTeacher = new Map(cells.map((c) => [`${c.classArmId}:${c.subjectId}`, c]));
    const lessons: Lesson[] = [];
    for (const l of levels) {
      for (const arm of l.classArms) {
        for (const p of plan) {
          if (p.classLevelId !== l.id || !subjectName.has(p.subjectId)) continue;
          if (blocked.has(`${l.id}:${p.subjectId}`)) continue;
          const cell = cellTeacher.get(`${arm.id}:${p.subjectId}`);
          const classTeacher = schoolType === 'PRIMARY' && !cell ? classTeacherOf.get(arm.id) ?? null : null;
          lessons.push({
            classArmId: arm.id,
            classLevelId: l.id,
            className: `${l.name} ${arm.name}`,
            subjectId: p.subjectId,
            subjectName: subjectName.get(p.subjectId)!,
            periods: p.periodsPerWeek,
            teacherId: cell?.teacherId ?? classTeacher,
            origin: cell?.origin ?? 'MANUAL',
            viaClassTeacher: !!classTeacher,
          });
        }
      }
    }
    for (const b of blocks) {
      const level = levels.find((l) => l.id === b.classLevelId);
      if (!level) continue;
      for (const o of b.options) {
        if (!subjectName.has(o.subjectId)) continue;
        lessons.push({
          classArmId: `block:${b.id}`,
          classLevelId: b.classLevelId,
          className: `${level.name} · ${b.name}`,
          subjectId: o.subjectId,
          subjectName: subjectName.get(o.subjectId)!,
          periods: b.periodsPerWeek,
          teacherId: o.teacherId,
          origin: 'MANUAL',
          viaClassTeacher: false,
        });
      }
    }
    // Block lessons on the timetable count once per block time for each option's teacher
    const timetabledMap = new Map(timetabledRows.map((r) => [r.teacherId!, r._count._all]));
    const blockTimes = new Map<string, number>();
    for (const k of new Set(blockRows.map((r) => `${r.optionBlockId}|${r.dayOfWeek}|${r.startTime}`))) {
      const id = k.split('|')[0];
      blockTimes.set(id, (blockTimes.get(id) ?? 0) + 1);
    }
    for (const b of blocks) {
      for (const o of b.options) {
        if (o.teacherId && blockTimes.get(b.id)) timetabledMap.set(o.teacherId, (timetabledMap.get(o.teacherId) ?? 0) + blockTimes.get(b.id)!);
      }
    }
    const analysis = analyzeTeachingLoad({
      policy: loadPolicy,
      teachers: teachers.map((t) => ({
        id: t.id,
        name: `${t.firstName} ${t.lastName}`.trim(),
        max: t.maxPeriodsPerWeek,
        min: t.minPeriodsPerWeek,
        overloadApprovedUpTo: t.overloadApprovedUpTo,
        subjectIds: t.subjectTeachers.map((st) => st.subjectId),
      })),
      lessons,
      timetabled: timetabledMap.size ? timetabledMap : null,
    });
    return {
      session,
      defaultCap,
      loadPolicy,
      analysis,
      levels: levels.map((l) => ({ id: l.id, name: l.name, arms: l.classArms.map((a) => ({ id: a.id, name: a.name })) })),
      classTeachers: [...classTeacherOf].map(([classArmId, teacherId]) => ({ classArmId, teacherId })),
      plan: plan.map((p) => ({ classLevelId: p.classLevelId, subjectId: p.subjectId, kind: p.kind, periods: p.periodsPerWeek })),
      subjects: subjects.map((s) => ({ id: s.id, name: s.name, code: s.code, field: s.agoraSubject?.field ?? null })),
      teachers: teachers.map((t) => ({
        id: t.id,
        name: `${t.firstName} ${t.lastName}`.trim(),
        photo: t.profileImage,
        cap: t.maxPeriodsPerWeek ?? defaultCap,
        min: Math.min(t.minPeriodsPerWeek ?? loadPolicy.min, t.maxPeriodsPerWeek ?? defaultCap),
        ownMax: t.maxPeriodsPerWeek,
        ownMin: t.minPeriodsPerWeek,
        loadNote: t.loadNote,
        overloadApprovedUpTo: t.overloadApprovedUpTo,
        overloadReason: t.overloadReason,
        subjectIds: t.subjectTeachers.map((st) => st.subjectId),
      })),
      assignments: cells,
      /** Option blocks: each option is one group for the whole level, with its own teacher */
      blocks: blocks.map((b) => ({
        id: b.id,
        name: b.name,
        classLevelId: b.classLevelId,
        periods: b.periodsPerWeek,
        options: b.options.map((o) => ({ subjectId: o.subjectId, teacherId: o.teacherId })),
      })),
    };
  }

  /**
   * Save many cells at once in a single SQL statement. Anything that doesn't belong to this
   * school (class, subject or teacher) is skipped. A teacher given a subject they weren't
   * marked for is recorded as able to teach it: the school decides who teaches what.
   */
  async applyChanges(
    schoolId: string,
    schoolType: SchoolKind,
    changes: TeachingChange[],
    classTeacherChanges: ClassTeacherChange[] = [],
  ) {
    changes = Array.isArray(changes) ? changes : [];
    if (changes.length === 0 && classTeacherChanges.length === 0) {
      return { saved: 0, removed: 0, newSubjectsForTeachers: 0, classTeachers: 0, skipped: 0 };
    }
    if (changes.length > 3000 || classTeacherChanges.length > 500) throw new BadRequestException('Too many changes at once.');

    // The client sends each cell's final state; keep the last one per cell.
    const cells = new Map<string, TeachingChange>();
    for (const c of changes) {
      if (!c?.classArmId || !c?.subjectId) throw new BadRequestException('Each change needs a class and a subject.');
      cells.set(`${c.classArmId}:${c.subjectId}`, c);
    }
    const list = [...cells.values()];

    const classTeacherQuery = classTeacherChanges.length ? this.classTeacherSql(schoolId, schoolType, classTeacherChanges) : null;
    if (list.length === 0) {
      const [ct] = await this.prisma.$queryRaw<{ updated: bigint }[]>(classTeacherQuery!);
      this.events.emit(DASHBOARD_CACHE_INVALIDATE, { schoolId });
      this.events.emit(TEACHING_LOAD_CHANGED, { schoolId });
      return { saved: 0, removed: 0, newSubjectsForTeachers: 0, classTeachers: Number(ct?.updated ?? 0), skipped: 0 };
    }

    const subjectQuery = Prisma.sql`
      WITH input AS (
        SELECT * FROM unnest(
          ${list.map(() => randomUUID())}::text[],
          ${list.map(() => randomUUID())}::text[],
          ${list.map((c) => c.classArmId)}::text[],
          ${list.map((c) => c.subjectId)}::text[],
          ${list.map((c) => c.teacherId ?? '')}::text[],
          ${list.map((c) => (c.origin === 'AUTO' ? 'AUTO' : 'MANUAL'))}::text[]
        ) AS i(row_id, skill_id, arm_id, subject_id, teacher_id, origin)
      ),
      sess AS (
        SELECT id FROM "AcademicSession"
        WHERE "schoolId" = ${schoolId} AND status = 'ACTIVE' AND "schoolType" = ${schoolType}
        ORDER BY "createdAt" DESC LIMIT 1
      ),
      valid AS (
        SELECT i.row_id, i.skill_id, i.arm_id, i.subject_id, NULLIF(i.teacher_id, '') AS teacher_id, i.origin
        FROM input i
        JOIN "ClassArm" a ON a.id = i.arm_id
        JOIN "ClassLevel" cl ON cl.id = a."classLevelId" AND cl."schoolId" = ${schoolId} AND cl.type = ${schoolType}
        JOIN "Subject" s ON s.id = i.subject_id AND s."schoolId" = ${schoolId}
        LEFT JOIN "Teacher" t ON t.id = NULLIF(i.teacher_id, '') AND t."schoolId" = ${schoolId}
        WHERE i.teacher_id = '' OR t.id IS NOT NULL
      ),
      removed AS (
        -- Cleared cells lose this session's row; every changed cell loses pre-session leftovers.
        DELETE FROM "ClassTeacher" c
        USING valid v
        WHERE c."classArmId" = v.arm_id AND c."subjectId" = v.subject_id
          AND (c."sessionId" IS NULL OR (v.teacher_id IS NULL AND c."sessionId" = (SELECT id FROM sess)))
        RETURNING 1
      ),
      saved AS (
        INSERT INTO "ClassTeacher" ("id", "classArmId", "teacherId", "subjectId", "sessionId", "isPrimary", "isFormTeacher", "origin", "createdAt", "updatedAt")
        SELECT v.row_id, v.arm_id, v.teacher_id, v.subject_id, (SELECT id FROM sess), false, false, v.origin, now(), now()
        FROM valid v
        WHERE v.teacher_id IS NOT NULL AND EXISTS (SELECT 1 FROM sess)
        ON CONFLICT ("classArmId", "subjectId", "sessionId") DO UPDATE
          SET "teacherId" = EXCLUDED."teacherId", "origin" = EXCLUDED."origin", "updatedAt" = now()
        RETURNING 1
      ),
      skills AS (
        INSERT INTO "SubjectTeacher" ("id", "subjectId", "teacherId", "createdAt", "updatedAt")
        SELECT DISTINCT ON (v.subject_id, v.teacher_id) v.skill_id, v.subject_id, v.teacher_id, now(), now()
        FROM valid v
        WHERE v.teacher_id IS NOT NULL AND EXISTS (SELECT 1 FROM sess)
        ON CONFLICT ("subjectId", "teacherId") DO NOTHING
        RETURNING 1
      )
      SELECT EXISTS (SELECT 1 FROM sess) AS has_session,
             (SELECT count(*) FROM saved) AS saved,
             (SELECT count(*) FROM removed) AS removed,
             (SELECT count(*) FROM skills) AS skills,
             (SELECT count(*) FROM valid) AS valid
    `;
    // Both kinds of change land together or not at all.
    const results = await this.prisma.$transaction([
      this.prisma.$queryRaw<{ has_session: boolean; saved: bigint; removed: bigint; skills: bigint; valid: bigint }[]>(subjectQuery),
      ...(classTeacherQuery ? [this.prisma.$queryRaw<{ updated: bigint }[]>(classTeacherQuery)] : []),
    ]);
    const rows = results[0] as { has_session: boolean; saved: bigint; removed: bigint; skills: bigint; valid: bigint }[];
    const ctRows = (results[1] ?? []) as { updated: bigint }[];
    if (classTeacherQuery) this.events.emit(DASHBOARD_CACHE_INVALIDATE, { schoolId });
    this.events.emit(TEACHING_LOAD_CHANGED, { schoolId });

    const r = rows[0];
    if (!r?.has_session && list.some((c) => c.teacherId)) {
      throw new BadRequestException('Start the academic session first: teaching assignments belong to a session.');
    }
    return {
      saved: Number(r?.saved ?? 0),
      removed: Number(r?.removed ?? 0),
      newSubjectsForTeachers: Number(r?.skills ?? 0),
      classTeachers: Number(ctRows[0]?.updated ?? 0),
      skipped: list.length - Number(r?.valid ?? 0),
    };
  }

  /**
   * A teacher's own range (part-time, vice principal...) and any overload the school accepts.
   * Advisory: these change what counts as healthy, never what can be assigned.
   */
  async updateTeacherLoad(schoolId: string, teacherId: string, settings: TeacherLoadSettings) {
    const data: Prisma.TeacherUpdateManyMutationInput = {};
    const num = (v: number | null | undefined) => (v === undefined ? undefined : v === null ? null : Math.round(v));
    const text = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() ? v.trim().slice(0, 200) : null);
    if (settings.maxPeriodsPerWeek !== undefined) data.maxPeriodsPerWeek = num(settings.maxPeriodsPerWeek);
    if (settings.minPeriodsPerWeek !== undefined) data.minPeriodsPerWeek = num(settings.minPeriodsPerWeek);
    if (settings.loadNote !== undefined) data.loadNote = text(settings.loadNote);
    if (settings.overloadApprovedUpTo !== undefined) data.overloadApprovedUpTo = num(settings.overloadApprovedUpTo);
    if (settings.overloadReason !== undefined) data.overloadReason = text(settings.overloadReason);
    if (data.overloadApprovedUpTo && !data.overloadReason && settings.overloadReason === undefined) {
      throw new BadRequestException('Say why this overload is accepted.');
    }
    const { count } = await this.prisma.teacher.updateMany({ where: { id: teacherId, schoolId }, data });
    if (!count) throw new BadRequestException('Teacher not found in this school.');
    this.events.emit(TEACHING_LOAD_CHANGED, { schoolId });
    return { updated: true };
  }

  /**
   * Set class teachers: the arm's own field (read first by the timetable) and the older
   * primary-flagged row (read by grades and Lois), replaced together so both agree.
   */
  private classTeacherSql(schoolId: string, schoolType: SchoolKind, changes: ClassTeacherChange[]) {
    const byArm = new Map<string, ClassTeacherChange>();
    for (const c of changes) {
      if (!c?.classArmId) throw new BadRequestException('Each class teacher change needs a class.');
      byArm.set(c.classArmId, c);
    }
    const list = [...byArm.values()];
    return Prisma.sql`
      WITH input AS (
        SELECT * FROM unnest(
          ${list.map(() => randomUUID())}::text[],
          ${list.map((c) => c.classArmId)}::text[],
          ${list.map((c) => c.teacherId ?? '')}::text[]
        ) AS i(row_id, arm_id, teacher_id)
      ),
      valid AS (
        SELECT i.row_id, i.arm_id, NULLIF(i.teacher_id, '') AS teacher_id
        FROM input i
        JOIN "ClassArm" a ON a.id = i.arm_id
        JOIN "ClassLevel" cl ON cl.id = a."classLevelId" AND cl."schoolId" = ${schoolId} AND cl.type = ${schoolType}
        LEFT JOIN "Teacher" t ON t.id = NULLIF(i.teacher_id, '') AND t."schoolId" = ${schoolId}
        WHERE i.teacher_id = '' OR t.id IS NOT NULL
      ),
      arms AS (
        UPDATE "ClassArm" a SET "classTeacherId" = v.teacher_id, "updatedAt" = now()
        FROM valid v WHERE a.id = v.arm_id
        RETURNING 1
      ),
      dropped AS (
        DELETE FROM "ClassTeacher" c USING valid v
        WHERE c."classArmId" = v.arm_id AND c."isPrimary" = true AND c."subjectId" IS NULL
        RETURNING 1
      ),
      added AS (
        INSERT INTO "ClassTeacher" ("id", "classArmId", "teacherId", "isPrimary", "isFormTeacher", "createdAt", "updatedAt")
        SELECT v.row_id, v.arm_id, v.teacher_id, true, false, now(), now()
        FROM valid v WHERE v.teacher_id IS NOT NULL
        RETURNING 1
      )
      SELECT (SELECT count(*) FROM arms) AS updated,
             (SELECT count(*) FROM dropped) AS dropped,
             (SELECT count(*) FROM added) AS added
    `;
  }
}
