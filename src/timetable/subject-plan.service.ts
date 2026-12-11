import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { TEACHING_LOAD_CHANGED } from './teaching-load.events';
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { streamFromClassLevel } from '../common/utils/subject-level-stream.util';
import { scheduleFromBellTemplates } from './timetable-schedule.util';

export const PLAN_KINDS = ['COMPULSORY', 'ELECTIVE', 'TRADE', 'FAITH', 'LANGUAGE', 'OPTIONAL'] as const;
export type PlanKind = (typeof PLAN_KINDS)[number];
type PlanStream = 'PRIMARY' | 'JUNIOR' | 'SENIOR';
type SchoolKind = 'PRIMARY' | 'SECONDARY';

export interface PlanCell {
  classLevelId: string;
  subjectId: string;
  kind: PlanKind;
  periods: number;
  doubles: number;
}

export interface PlanChange {
  classLevelId: string;
  subjectId: string;
  /** Leave out (or set remove) to take the subject off that level */
  kind?: PlanKind;
  periods?: number;
  doubles?: number;
  remove?: boolean;
}

type LibraryOffering = { stream: PlanStream; kind: PlanKind; periods: number };

const MAX_PERIODS = 20;

/**
 * Lesson periods a student sits in a week for each level. Electives in one level usually run
 * side by side, so a level's load counts compulsory subjects in full and only the electives a
 * student actually takes (assumed: the school's minimum, 3 for SS) at the average elective size.
 */
export function weeklyLoad(cells: Pick<PlanCell, 'kind' | 'periods'>[], electivesTaken = 3) {
  const fixed = cells
    .filter((c) => c.kind === 'COMPULSORY')
    .reduce((n, c) => n + c.periods, 0);
  // One trade, one faith subject and one language per student, whichever is longest.
  const onePer = (kind: PlanKind) => Math.max(0, ...cells.filter((c) => c.kind === kind).map((c) => c.periods));
  const electives = cells.filter((c) => c.kind === 'ELECTIVE').map((c) => c.periods).sort((a, b) => b - a);
  const electiveLoad = electives.slice(0, electivesTaken).reduce((n, p) => n + p, 0);
  return fixed + onePer('TRADE') + onePer('FAITH') + onePer('LANGUAGE') + electiveLoad;
}

/** Starting plan for one level from the national template, for the school's own linked subjects. */
export function templateCells(
  level: { id: string; stream: PlanStream | null },
  subjects: { id: string; offerings: LibraryOffering[] | null }[],
): PlanCell[] {
  if (!level.stream) return [];
  const cells: PlanCell[] = [];
  for (const s of subjects) {
    const offer = s.offerings?.find((o) => o.stream === level.stream);
    if (!offer) continue;
    cells.push({
      classLevelId: level.id,
      subjectId: s.id,
      kind: offer.kind,
      periods: Math.min(MAX_PERIODS, Math.max(1, offer.periods)),
      doubles: 0,
    });
  }
  return cells;
}

@Injectable()
export class SubjectPlanService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  /** Everything the Plan screen needs, in one wave of parallel queries. */
  async getPlan(schoolId: string, schoolType: SchoolKind) {
    const [levels, subjects, entries, bellTemplates, school] = await Promise.all([
      this.prisma.classLevel.findMany({
        where: { schoolId, type: schoolType, isActive: true },
        select: { id: true, name: true, code: true, level: true },
        orderBy: { level: 'asc' },
      }),
      this.prisma.subject.findMany({
        where: { schoolId, schoolType, isActive: true },
        select: {
          id: true,
          name: true,
          code: true,
          levelStream: true,
          isAgoraStandard: true,
          agoraSubject: { select: { field: true, offerings: true } },
        },
        orderBy: { name: 'asc' },
      }),
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, classLevel: { type: schoolType } },
        select: { classLevelId: true, subjectId: true, kind: true, periodsPerWeek: true, doublesPerWeek: true },
      }),
      this.prisma.bellScheduleTemplate.findMany({
        where: { schoolId, schoolType },
        select: { schoolType: true, periods: true, isDefault: true },
      }),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { workingDays: true } }),
    ]);

    const lessonsPerDay = scheduleFromBellTemplates(schoolType, bellTemplates).filter(
      (p) => (p.type ?? 'LESSON') === 'LESSON',
    ).length;
    const days = school?.workingDays?.length || 5;

    return {
      week: { days, lessonsPerDay, lessonSlots: days * lessonsPerDay },
      levels: levels.map((l) => ({
        ...l,
        stream: (schoolType === 'PRIMARY' ? 'PRIMARY' : streamFromClassLevel(l)) as PlanStream | null,
      })),
      subjects: subjects.map((s) => ({
        id: s.id,
        name: s.name,
        code: s.code,
        levelStream: s.levelStream,
        isLibrary: s.isAgoraStandard,
        field: s.agoraSubject?.field ?? null,
        offerings: (s.agoraSubject?.offerings as LibraryOffering[] | null) ?? null,
      })),
      entries: entries.map<PlanCell>((e) => ({
        classLevelId: e.classLevelId,
        subjectId: e.subjectId,
        kind: e.kind as PlanKind,
        periods: e.periodsPerWeek,
        doubles: e.doublesPerWeek,
      })),
    };
  }

  /**
   * Apply many cell edits at once: one SQL statement removes, adds and updates, and only touches
   * levels and subjects that belong to this school. One trip to the database however many cells change.
   */
  async applyChanges(schoolId: string, changes: PlanChange[]) {
    if (!Array.isArray(changes) || changes.length === 0) return { saved: 0, removed: 0 };
    if (changes.length > 2000) throw new BadRequestException('Too many changes at once.');

    const upserts: PlanCell[] = [];
    const removals: { classLevelId: string; subjectId: string }[] = [];
    const seen = new Set<string>();
    for (const c of changes) {
      if (!c?.classLevelId || !c?.subjectId) throw new BadRequestException('Each change needs a level and a subject.');
      const key = `${c.classLevelId}:${c.subjectId}`;
      if (seen.has(key)) continue; // the client sends the final state per cell; first wins
      seen.add(key);
      if (c.remove || !c.periods) {
        removals.push({ classLevelId: c.classLevelId, subjectId: c.subjectId });
        continue;
      }
      const kind = (c.kind ?? 'COMPULSORY') as PlanKind;
      if (!PLAN_KINDS.includes(kind)) throw new BadRequestException(`Unknown subject type: ${kind}`);
      const periods = Math.round(Number(c.periods));
      if (!Number.isFinite(periods) || periods < 1 || periods > MAX_PERIODS) {
        throw new BadRequestException(`Periods a week must be between 1 and ${MAX_PERIODS}.`);
      }
      const doubles = Math.max(0, Math.min(Math.floor(periods / 2), Math.round(Number(c.doubles ?? 0)) || 0));
      upserts.push({ classLevelId: c.classLevelId, subjectId: c.subjectId, kind, periods, doubles });
    }
    return this.writeCells(schoolId, upserts, removals);
  }

  /** Fill levels that have no plan yet from the national template. Levels with a plan are left alone. */
  async startFromTemplate(schoolId: string, schoolType: SchoolKind, classLevelIds?: string[]) {
    const plan = await this.getPlan(schoolId, schoolType);
    const planned = new Set(plan.entries.map((e) => e.classLevelId));
    const targets = plan.levels.filter(
      (l) => !planned.has(l.id) && (!classLevelIds?.length || classLevelIds.includes(l.id)),
    );
    const cells = targets.flatMap((l) => templateCells(l, plan.subjects));
    const result = await this.writeCells(schoolId, cells, []);
    return { ...result, levels: targets.length };
  }

  private async writeCells(
    schoolId: string,
    upserts: PlanCell[],
    removals: { classLevelId: string; subjectId: string }[],
  ) {
    if (upserts.length === 0 && removals.length === 0) return { saved: 0, removed: 0 };
    const ids = upserts.map(() => randomUUID());
    const rows = await this.prisma.$queryRaw<{ saved: bigint; removed: bigint }[]>(Prisma.sql`
      WITH removed AS (
        DELETE FROM "SubjectPlanEntry" e
        USING unnest(${removals.map((r) => r.classLevelId)}::text[], ${removals.map((r) => r.subjectId)}::text[]) AS r(level_id, subject_id)
        WHERE e."schoolId" = ${schoolId} AND e."classLevelId" = r.level_id AND e."subjectId" = r.subject_id
        RETURNING 1
      ),
      saved AS (
        INSERT INTO "SubjectPlanEntry" ("id", "schoolId", "classLevelId", "subjectId", "kind", "periodsPerWeek", "doublesPerWeek", "createdAt", "updatedAt")
        SELECT u.id, ${schoolId}, u.level_id, u.subject_id, u.kind, u.periods, u.doubles, now(), now()
        FROM unnest(
          ${ids}::text[],
          ${upserts.map((u) => u.classLevelId)}::text[],
          ${upserts.map((u) => u.subjectId)}::text[],
          ${upserts.map((u) => u.kind)}::text[],
          ${upserts.map((u) => u.periods)}::int[],
          ${upserts.map((u) => u.doubles)}::int[]
        ) AS u(id, level_id, subject_id, kind, periods, doubles)
        JOIN "ClassLevel" cl ON cl."id" = u.level_id AND cl."schoolId" = ${schoolId}
        JOIN "Subject" s ON s."id" = u.subject_id AND s."schoolId" = ${schoolId}
        ON CONFLICT ("classLevelId", "subjectId") DO UPDATE
          SET "kind" = EXCLUDED."kind",
              "periodsPerWeek" = EXCLUDED."periodsPerWeek",
              "doublesPerWeek" = EXCLUDED."doublesPerWeek",
              "updatedAt" = now()
        RETURNING 1
      )
      SELECT (SELECT count(*) FROM saved) AS saved, (SELECT count(*) FROM removed) AS removed
    `);
    // Periods changed, so every load did too.
    this.events?.emit(TEACHING_LOAD_CHANGED, { schoolId });
    return { saved: Number(rows[0]?.saved ?? 0), removed: Number(rows[0]?.removed ?? 0) };
  }
}
