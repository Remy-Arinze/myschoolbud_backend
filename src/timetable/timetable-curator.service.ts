import { armSubjectIds } from './subject-tracks.service';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { SchoolRepository } from '../schools/domain/repositories/school.repository';
import { SchoolSettingsService } from '../school-settings/school-settings.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { DEFAULT_WORKING_DAYS, WorkingDay } from '../common/utils/instructional-day.util';
import { LOIS_AUTOFILL_PRO_MESSAGE } from './timetable-curator.constants';
import { analyzeTimetableGeneration, solveTimetable } from './timetable-curator.solver';
import { scheduleFromBellTemplates } from './timetable-schedule.util';
import type {
  CuratorAnalysis,
  CuratorApplyMode,
  CuratorBusySlot,
  CuratorDay,
  CuratorGeneratedPeriod,
  CuratorSchoolType,
  CuratorSubject,
  CuratorTeacher,
} from './timetable-curator.types';
import { BLOCK_PREFIX } from './timetable-curator.types';
import { TimetableService } from './timetable.service';
import { DayOfWeek, PeriodType } from './dto/create-timetable-period.dto';
import {
  resolveSchoolSubjectStream,
  streamFromClassLevel,
  subjectOfferedInStream,
} from '../common/utils/subject-level-stream.util';
import {
  pickUniqueClassQueryMatch,
  rankClassQueryMatches,
} from '../common/utils/class-query.util';

export type CuratePreviewResult = {
  classLabel: string;
  schoolType: CuratorSchoolType;
  classId?: string;
  classArmId?: string;
  classLevelId?: string;
  termId: string;
  hasExistingTimetable: boolean;
  periodCount: number;
  primaryClassTeacher: { id: string; name: string } | null;
  subjects: Array<{ id: string; name: string; teacherCount: number }>;
  subjectsWithoutTeachers: Array<{ id: string; name: string }>;
  periods: CuratorGeneratedPeriod[];
  analysis: CuratorAnalysis;
};

type BlockAnchor = {
  blockId: string;
  name: string;
  dayOfWeek: CuratorDay;
  startTime: string;
  endTime: string;
  classArmId: string;
};

function anchorsToFixed(anchors: BlockAnchor[]) {
  const seen = new Set<string>();
  return anchors
    .filter((a) => {
      const k = `${a.blockId}|${a.dayOfWeek}|${a.startTime}`;
      return !seen.has(k) && seen.add(k);
    })
    .map((a) => ({
      dayOfWeek: a.dayOfWeek,
      startTime: a.startTime,
      endTime: a.endTime,
      subjectId: `${BLOCK_PREFIX}${a.blockId}`,
      subjectName: a.name,
    }));
}

/** `block:<id>` (how Lois handles a block) back to a block lesson with no subject or teacher. */
function splitBlock(subjectId?: string | null, teacherId?: string | null) {
  if (subjectId?.startsWith(BLOCK_PREFIX)) {
    return { subjectId: null, teacherId: null, optionBlockId: subjectId.slice(BLOCK_PREFIX.length) };
  }
  return { subjectId: subjectId || null, teacherId: teacherId || null, optionBlockId: null };
}

@Injectable()
export class TimetableCuratorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly schoolRepository: SchoolRepository,
    private readonly schoolSettings: SchoolSettingsService,
    private readonly subscriptions: SubscriptionsService,
    private readonly timetableService: TimetableService,
  ) {}

  async assertAgoraAiAccess(schoolId: string): Promise<void> {
    const access = await this.subscriptions.checkToolAccess(schoolId, 'agora-ai');
    if (!access.hasAccess) {
      throw new ForbiddenException(
        access.reason === 'billing_period_ended'
          ? 'Lois Auto-Fill is paused because your school’s Schoolbud plan has ended. You can still build this timetable by dragging subjects onto the grid.'
          : LOIS_AUTOFILL_PRO_MESSAGE,
      );
    }
  }

  async preview(
    schoolId: string,
    dto: { termId: string; classId?: string; classArmId?: string; mode?: CuratorApplyMode },
  ): Promise<CuratePreviewResult> {
    await this.assertAgoraAiAccess(schoolId);
    const ctx = await this.loadContext(schoolId, dto);
    const existing = dto.mode === 'REPLACE' ? [] : ctx.existingPeriods;
    const teacherBusy = await this.loadTeacherBusy(dto.termId, ctx);
    const periods = solveTimetable({
      schoolType: ctx.schoolType,
      subjects: ctx.subjects,
      existingPeriods: existing,
      schedule: ctx.schedule,
      workingDays: ctx.workingDays,
      maxPeriodsPerTeacherPerDay: ctx.maxPeriodsPerTeacherPerDay,
      primaryClassTeacher: ctx.primaryClassTeacher,
      teacherBusy,
      fixedPeriods: anchorsToFixed(ctx.blockAnchors),
    });
    const analysis = analyzeTimetableGeneration(periods, {
      requiresTeacherAssignment: ctx.schoolType === 'SECONDARY',
      subjects: ctx.subjects,
    });
    return {
      classLabel: ctx.label,
      schoolType: ctx.schoolType,
      classId: ctx.classId,
      classArmId: ctx.classArmId,
      classLevelId: ctx.classLevelId,
      termId: dto.termId,
      hasExistingTimetable: ctx.existingPeriods.length > 0,
      periodCount: ctx.existingPeriods.length,
      primaryClassTeacher: ctx.primaryClassTeacher
        ? {
            id: ctx.primaryClassTeacher.id,
            name: `${ctx.primaryClassTeacher.firstName} ${ctx.primaryClassTeacher.lastName}`.trim(),
          }
        : null,
      subjects: ctx.subjects.map((s) => ({
        id: s.id,
        name: s.name,
        teacherCount: s.teachers?.length || 0,
      })),
      subjectsWithoutTeachers: ctx.subjects
        .filter((s) => ctx.schoolType === 'SECONDARY' && (!s.teachers || s.teachers.length === 0))
        .map((s) => ({ id: s.id, name: s.name })),
      periods,
      analysis,
    };
  }

  async apply(
    schoolId: string,
    dto: {
      termId: string;
      classId?: string;
      classArmId?: string;
      mode?: CuratorApplyMode;
      periods?: Array<{
        dayOfWeek: string;
        startTime: string;
        endTime: string;
        type?: string;
        subjectId?: string;
        courseId?: string;
        teacherId?: string;
      }>;
    },
  ): Promise<{ replaced: number; preview: CuratePreviewResult }> {
    await this.assertAgoraAiAccess(schoolId);
    const preview = dto.periods?.length
      ? await this.previewFromProvided(schoolId, dto)
      : await this.preview(schoolId, dto);

    const periods = (dto.periods?.length ? dto.periods : preview.periods).map((p) => ({
      dayOfWeek: p.dayOfWeek as DayOfWeek,
      startTime: p.startTime,
      endTime: p.endTime,
      type: ((p.type as PeriodType) || PeriodType.LESSON) as PeriodType,
      ...(() => {
        const b = splitBlock(p.subjectId, p.teacherId);
        return { subjectId: b.subjectId ?? undefined, teacherId: b.teacherId ?? undefined, optionBlockId: b.optionBlockId ?? undefined };
      })(),
      courseId: p.courseId,
    }));

    const replaced = await this.timetableService.replaceTimetable(
      schoolId,
      { termId: dto.termId, classId: preview.classId, classArmId: preview.classArmId, periods },
      'fill',
    );

    return { replaced: replaced.replaced, preview };
  }

  /** Lessons with a teacher in this term, in every class except `own`. */
  private async loadTeacherBusy(
    termId: string,
    own: { classId?: string; classArmId?: string } | null,
  ): Promise<CuratorBusySlot[]> {
    const raw = await this.prisma.timetablePeriod.findMany({
      where: {
        termId,
        type: PeriodType.LESSON as any,
        OR: [
          { teacherId: { not: null }, OR: [{ subjectId: { not: null } }, { courseId: { not: null } }] },
          { optionBlockId: { not: null } },
        ],
      },
      select: {
        teacherId: true, dayOfWeek: true, startTime: true, endTime: true, classId: true, classArmId: true,
        optionBlock: { select: { options: { select: { teacherId: true } } } },
      },
    });
    // A block lesson keeps every option's teacher busy
    const rows = raw.flatMap((r) =>
      r.optionBlock
        ? r.optionBlock.options.filter((o) => o.teacherId).map((o) => ({ ...r, teacherId: o.teacherId }))
        : [r],
    );
    const isOwn = (r: { classId: string | null; classArmId: string | null }) =>
      !!own && (own.classArmId ? r.classArmId === own.classArmId : !!own.classId && r.classId === own.classId);
    return rows
      .filter((r) => !isOwn(r))
      .map((r) => ({ teacherId: r.teacherId!, dayOfWeek: r.dayOfWeek, startTime: r.startTime, endTime: r.endTime, classId: r.classId, classArmId: r.classArmId }));
  }

  /**
   * Fill (or redo) every given class's timetable in one go. Classes are solved one after
   * another so each sees the teachers already used by the ones before it: nobody ends up
   * in two classes at once. All classes are saved in a single transaction.
   */
  async applyAll(
    schoolId: string,
    dto: { termId: string; mode?: CuratorApplyMode; targets: Array<{ classId?: string; classArmId?: string }> },
  ): Promise<{
    filled: Array<{ label: string; lessons: number; withoutTeacher: number }>;
    skipped: Array<{ label: string; reason: string }>;
  }> {
    await this.assertAgoraAiAccess(schoolId);
    const targets = (dto.targets ?? []).filter((t) => t.classId || t.classArmId).slice(0, 80);
    if (targets.length === 0) throw new BadRequestException('Choose at least one class.');
    const term = await this.timetableService.assertTermEditable(schoolId, dto.termId);
    const replace = dto.mode === 'REPLACE';

    // Load every class's context, a few at a time (each is several round trips)
    const contexts: Array<Awaited<ReturnType<TimetableCuratorService['loadContext']>> | { error: string; label: string }> = [];
    for (let i = 0; i < targets.length; i += 4) {
      const batch = await Promise.all(
        targets.slice(i, i + 4).map((t) =>
          this.loadContext(schoolId, { termId: dto.termId, ...t }).catch((e: Error) => ({
            error: e.message,
            label: t.classArmId ?? t.classId ?? 'class',
          })),
        ),
      );
      contexts.push(...batch);
    }

    const ownKey = (c: { classId?: string | null; classArmId?: string | null }) =>
      c.classArmId ? `arm:${c.classArmId}` : `class:${c.classId}`;
    const inBatch = new Set(contexts.filter((c): c is Exclude<typeof c, { error: string }> => !('error' in c)).map(ownKey));

    // Busy at the start: classes outside this run, plus (when only filling gaps) the lessons
    // already placed in the classes we're about to fill.
    const allBusy = await this.loadTeacherBusy(dto.termId, null);
    const busy: CuratorBusySlot[] = allBusy.filter((b: any) => !inBatch.has(ownKey(b)) || !replace);

    const writes: Array<{ label: string; before: any[]; where: any; data: any[] }> = [];
    const filled: Array<{ label: string; lessons: number; withoutTeacher: number }> = [];
    const skipped: Array<{ label: string; reason: string }> = [];

    // Arms with option blocks go first: a block needs every option's teacher free at once
    const hasBlocks = (c: (typeof contexts)[number]) =>
      !('error' in c) && c.subjects.some((x) => x.blockTeacherIds);
    contexts.sort((a, b) => Number(hasBlocks(b)) - Number(hasBlocks(a)));

    // Block times each level settles on as its arms are filled, so every arm lines up
    const runAnchors = new Map<string, BlockAnchor[]>();
    for (const ctx of contexts) {
      if ('error' in ctx) {
        skipped.push({ label: ctx.label, reason: ctx.error });
        continue;
      }
      const key = ownKey(ctx);
      const levelAnchors = runAnchors.get(ctx.classLevelId ?? '') ?? [];
      // Replacing: a sibling's old block times go too, unless an arm filled earlier in this run set them
      const anchors = [
        ...(replace ? ctx.blockAnchors.filter((a) => !inBatch.has(`arm:${a.classArmId}`)) : ctx.blockAnchors),
        ...levelAnchors,
      ];
      const periods = solveTimetable({
        schoolType: ctx.schoolType,
        subjects: ctx.subjects,
        existingPeriods: replace ? [] : ctx.existingPeriods,
        schedule: ctx.schedule,
        workingDays: ctx.workingDays,
        maxPeriodsPerTeacherPerDay: ctx.maxPeriodsPerTeacherPerDay,
        primaryClassTeacher: ctx.primaryClassTeacher,
        teacherBusy: busy.filter((b: any) => ownKey(b) !== key),
        fixedPeriods: anchorsToFixed(anchors),
      });
      if (ctx.classArmId && ctx.classLevelId) {
        const mine = periods
          .filter((p) => p.subjectId?.startsWith(BLOCK_PREFIX))
          .map((p) => ({
            blockId: p.subjectId!.slice(BLOCK_PREFIX.length),
            name: p.subjectName ?? '',
            dayOfWeek: p.dayOfWeek,
            startTime: p.startTime,
            endTime: p.endTime,
            classArmId: ctx.classArmId!,
          }));
        if (!runAnchors.has(ctx.classLevelId) && mine.length) runAnchors.set(ctx.classLevelId, mine);
        // The block's teachers are busy then, for other levels' classes
        for (const p of periods.filter((x) => x.subjectId?.startsWith(BLOCK_PREFIX))) {
          const teachers = ctx.subjects.find((x) => x.id === p.subjectId)?.blockTeacherIds ?? [];
          for (const teacherId of teachers) {
            busy.push({ teacherId, dayOfWeek: p.dayOfWeek, startTime: p.startTime, endTime: p.endTime, classArmId: ctx.classArmId, blockId: p.subjectId } as any);
          }
        }
      }
      // What this class now uses becomes busy for the classes after it
      for (const p of periods) {
        if (p.type === 'LESSON' && p.teacherId && (p.subjectId || p.courseId)) {
          busy.push({ teacherId: p.teacherId, dayOfWeek: p.dayOfWeek, startTime: p.startTime, endTime: p.endTime, ...(ctx.classArmId ? { classArmId: ctx.classArmId } : { classId: ctx.classId }) } as any);
        }
      }
      const lessons = periods.filter((p) => p.type === 'LESSON' && (p.subjectId || p.courseId));
      filled.push({
        label: ctx.label,
        lessons: lessons.length,
        withoutTeacher: lessons.filter((p) => ctx.schoolType === 'SECONDARY' && !p.teacherId && !p.subjectId?.startsWith(BLOCK_PREFIX)).length,
      });
      writes.push({
        label: ctx.label,
        before: ctx.existingPeriods,
        where: { termId: dto.termId, ...(ctx.classArmId ? { classArmId: ctx.classArmId } : { classId: ctx.classId }) },
        data: periods.map((p) => ({
          dayOfWeek: p.dayOfWeek,
          startTime: p.startTime,
          endTime: p.endTime,
          type: p.type || 'LESSON',
          ...splitBlock(p.subjectId, p.teacherId),
          courseId: p.courseId || null,
          classId: ctx.classArmId ? null : ctx.classId || null,
          classArmId: ctx.classArmId || null,
          termId: dto.termId,
        })),
      });
    }

    if (writes.length > 0) {
      await this.prisma.$transaction(
        writes.flatMap((w) => [
          this.prisma.timetablePeriod.deleteMany({ where: w.where }),
          this.prisma.timetablePeriod.createMany({ data: w.data }),
        ]),
      );
    }
    this.timetableService.announceChanges(
      schoolId,
      term,
      writes.map((w) => ({ classId: w.where.classId ?? null, classArmId: w.where.classArmId ?? null, label: w.label, before: w.before, after: w.data })),
      'fill',
    );
    return { filled, skipped };
  }

  async inspect(
    schoolId: string,
    dto: { termId?: string; classId?: string; classArmId?: string; classQuery?: string },
  ) {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) throw new BadRequestException('School not found');

    const term = await this.resolveTermId(schoolId, dto.termId);
    if ('error' in term) return term;
    const termId = term.termId;

    const resolved = await this.resolveClass(schoolId, dto);
    if ('error' in resolved) return resolved;

    const ctx = await this.loadContext(schoolId, { termId, classId: resolved.classId, classArmId: resolved.classArmId });
    const schemeCounts = await this.schemePresence(schoolId, ctx.classLevelId, termId, ctx.subjects.map((s) => s.id));

    return {
      classLabel: ctx.label,
      schoolType: ctx.schoolType,
      classId: ctx.classId,
      classArmId: ctx.classArmId,
      classLevelId: ctx.classLevelId,
      termId,
      hasExistingTimetable: ctx.existingPeriods.length > 0,
      periodCount: ctx.existingPeriods.filter((p) => p.subjectId || p.courseId).length,
      workingDays: ctx.workingDays,
      lessonSlotsPerDay: ctx.schedule.filter((p) => p.type === 'LESSON').length,
      primaryClassTeacher: ctx.primaryClassTeacher
        ? {
            id: ctx.primaryClassTeacher.id,
            name: `${ctx.primaryClassTeacher.firstName} ${ctx.primaryClassTeacher.lastName}`.trim(),
          }
        : null,
      subjects: ctx.subjects.map((s) => ({
        id: s.id,
        name: s.name,
        teacherCount: s.teachers?.length || 0,
        teachers: (s.teachers || []).map((t) => ({
          id: t.id,
          name: `${t.firstName} ${t.lastName}`.trim(),
          periodCount: t.periodCount || 0,
        })),
        hasScheme: schemeCounts.has(s.id),
      })),
      subjectsOnGrid: [
        ...new Map(
          ctx.existingPeriods
            .filter((p) => p.subjectId)
            .map((p) => [p.subjectId!, { id: p.subjectId!, name: p.subjectName || p.subjectId! }]),
        ).values(),
      ],
      subjectsWithoutTeachers: ctx.subjects
        .filter((s) => ctx.schoolType === 'SECONDARY' && (!s.teachers || s.teachers.length === 0))
        .map((s) => ({ id: s.id, name: s.name })),
      note:
        ctx.existingPeriods.length > 0
          ? 'A timetable already exists. Propose will fill empty slots only unless mode is REPLACE.'
          : 'No timetable for this class this term.',
    };
  }

  private async previewFromProvided(
    schoolId: string,
    dto: {
      termId: string;
      classId?: string;
      classArmId?: string;
      periods?: Array<{
        dayOfWeek: string;
        startTime: string;
        endTime: string;
        type?: string;
        subjectId?: string;
        courseId?: string;
        teacherId?: string;
      }>;
    },
  ): Promise<CuratePreviewResult> {
    const preview = await this.preview(schoolId, dto);
    if (dto.periods?.length) {
      preview.periods = dto.periods.map((p) => ({
        dayOfWeek: p.dayOfWeek as CuratorDay,
        startTime: p.startTime,
        endTime: p.endTime,
        type: (p.type as CuratorGeneratedPeriod['type']) || 'LESSON',
        subjectId: p.subjectId,
        courseId: p.courseId,
        teacherId: p.teacherId,
      }));
      preview.analysis = analyzeTimetableGeneration(preview.periods, {
        requiresTeacherAssignment: preview.schoolType === 'SECONDARY',
        subjects: (await this.loadContext(schoolId, dto)).subjects,
      });
    }
    return preview;
  }

  private async schemePresence(
    schoolId: string,
    classLevelId: string | undefined,
    termId: string,
    subjectIds: string[],
  ): Promise<Set<string>> {
    if (!classLevelId || subjectIds.length === 0) return new Set();
    const rows = await (this.prisma as any).schemeOfWork.findMany({
      where: {
        schoolId,
        classLevelId,
        termId,
        subjectId: { in: subjectIds },
        status: { in: ['DRAFT', 'APPROVED', 'PUBLISHED', 'GENERATING', 'QUEUED'] },
      },
      select: { subjectId: true },
    });
    return new Set(rows.map((r: { subjectId: string }) => r.subjectId));
  }

  private async resolveClass(
    schoolId: string,
    dto: { classId?: string; classArmId?: string; classQuery?: string },
  ): Promise<
    | { classId?: string; classArmId?: string; classLevelId?: string; label: string; type: CuratorSchoolType }
    | { error: string; matches?: Array<{ label: string; classId?: string; classArmId?: string }> }
  > {
    if (dto.classArmId) {
      const arm = await this.prisma.classArm.findFirst({
        where: { id: dto.classArmId, classLevel: { schoolId } },
        select: { id: true, name: true, classLevel: { select: { id: true, name: true, type: true } } },
      });
      if (!arm) return { error: 'Class arm not found in this school.' };
      return {
        classArmId: arm.id,
        classLevelId: arm.classLevel.id,
        label: `${arm.classLevel.name} ${arm.name}`.trim(),
        type: arm.classLevel.type as CuratorSchoolType,
      };
    }
    if (dto.classId) {
      const arm = await this.prisma.classArm.findFirst({
        where: { id: dto.classId, classLevel: { schoolId } },
        select: { id: true, name: true, classLevel: { select: { id: true, name: true, type: true } } },
      });
      if (arm) {
        return {
          classArmId: arm.id,
          classLevelId: arm.classLevel.id,
          label: `${arm.classLevel.name} ${arm.name}`.trim(),
          type: arm.classLevel.type as CuratorSchoolType,
        };
      }
      const klass = await this.prisma.class.findFirst({
        where: { id: dto.classId, schoolId },
        select: { id: true, name: true, type: true, classLevel: true },
      });
      if (!klass) return { error: 'Class not found in this school.' };
      const level = klass.classLevel
        ? await this.prisma.classLevel.findFirst({
            where: { schoolId, name: { equals: klass.classLevel, mode: 'insensitive' } },
            select: { id: true },
          })
        : null;
      return {
        classId: klass.id,
        classLevelId: level?.id,
        label: klass.name,
        type: (klass.type as CuratorSchoolType) || 'SECONDARY',
      };
    }
    const query = dto.classQuery?.trim();
    if (!query) return { error: 'classId, classArmId, or classQuery is required.' };

    const arms = await this.prisma.classArm.findMany({
      where: { isActive: true, classLevel: { schoolId, isActive: true } },
      take: 80,
      select: { id: true, name: true, classLevel: { select: { id: true, name: true, type: true } } },
    });
    const rankedArms = rankClassQueryMatches(
      arms,
      query,
      (arm) => `${arm.classLevel.name} ${arm.name}`.trim(),
      (arm) => arm.classLevel.name,
    );
    const uniqueArm = pickUniqueClassQueryMatch(rankedArms);
    if (uniqueArm) {
      return {
        classArmId: uniqueArm.id,
        classLevelId: uniqueArm.classLevel.id,
        label: `${uniqueArm.classLevel.name} ${uniqueArm.name}`.trim(),
        type: uniqueArm.classLevel.type as CuratorSchoolType,
      };
    }
    if (rankedArms.length > 1) {
      return {
        error: `Several classes matched "${query}". Pass classArmId from list_classes.`,
        matches: rankedArms.slice(0, 8).map((row) => ({
          label: `${row.item.classLevel.name} ${row.item.name}`.trim(),
          classArmId: row.item.id,
        })),
      };
    }

    const classes = await this.prisma.class.findMany({
      where: { schoolId, isActive: true },
      take: 40,
      select: { id: true, name: true, type: true, classLevel: true },
    });
    const rankedClasses = rankClassQueryMatches(
      classes,
      query,
      (c) => c.name,
      (c) => c.classLevel || c.name,
    );
    const uniqueClass = pickUniqueClassQueryMatch(rankedClasses);
    if (uniqueClass) {
      return {
        classId: uniqueClass.id,
        label: uniqueClass.name,
        type: (uniqueClass.type as CuratorSchoolType) || 'SECONDARY',
      };
    }
    if (rankedClasses.length > 1) {
      return {
        error: `Several classes matched "${query}".`,
        matches: rankedClasses.slice(0, 8).map((row) => ({
          label: row.item.name,
          classId: row.item.id,
        })),
      };
    }
    return { error: `No class matched "${query}".` };
  }

  private async loadContext(
    schoolId: string,
    dto: { termId: string; classId?: string; classArmId?: string },
  ): Promise<{
    label: string;
    schoolType: CuratorSchoolType;
    classId?: string;
    classArmId?: string;
    classLevelId?: string;
    workingDays: CuratorDay[];
    schedule: ReturnType<typeof scheduleFromBellTemplates>;
    maxPeriodsPerTeacherPerDay: number;
    subjects: CuratorSubject[];
    existingPeriods: CuratorGeneratedPeriod[];
    primaryClassTeacher: CuratorTeacher | null;
    /** Option block times already used by this level's other arms */
    blockAnchors: BlockAnchor[];
  }> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) throw new BadRequestException('School not found');

    const term = await this.prisma.term.findUnique({
      where: { id: dto.termId },
      include: { academicSession: true },
    });
    if (!term || term.academicSession.schoolId !== school.id) {
      throw new NotFoundException('Term not found');
    }

    const resolved = await this.resolveClass(schoolId, dto);
    if ('error' in resolved) {
      throw new BadRequestException(resolved.error);
    }

    const settings = await this.schoolSettings.getAllSettings(schoolId);
    const workingDays = (
      settings.workingDays?.length ? settings.workingDays : DEFAULT_WORKING_DAYS
    ) as WorkingDay[];
    const schoolType = resolved.type;
    const schedule = scheduleFromBellTemplates(
      schoolType,
      settings.bellScheduleTemplates as Array<{ schoolType: string; periods: unknown; isDefault?: boolean }>,
    );
    const maxPeriodsPerTeacherPerDay = settings.timetablePolicy?.maxPeriodsPerTeacherPerDay ?? 6;

    const subjects = await this.loadSubjects(schoolId, schoolType, resolved.classLevelId, dto.termId, {
      classArmId: resolved.classArmId,
      sessionId: term.academicSessionId,
    });
    if (subjects.length === 0) {
      throw new BadRequestException(
        'No subjects are available for this class. Add subjects before Auto-Fill.',
      );
    }

    // Option blocks: their subjects are taught inside the block, which runs at the same time in every arm
    let blockAnchors: BlockAnchor[] = [];
    if (schoolType === 'SECONDARY' && resolved.classArmId && resolved.classLevelId) {
      const [blocks, siblingRows] = await Promise.all([
        this.prisma.optionBlock.findMany({
          where: { schoolId, classLevelId: resolved.classLevelId },
          select: { id: true, name: true, periodsPerWeek: true, options: { select: { subjectId: true, teacherId: true } } },
        }),
        this.prisma.timetablePeriod.findMany({
          where: {
            termId: dto.termId,
            optionBlockId: { not: null },
            classArmId: { not: resolved.classArmId },
            classArm: { classLevelId: resolved.classLevelId },
          },
          select: { optionBlockId: true, dayOfWeek: true, startTime: true, endTime: true, classArmId: true },
        }),
      ]);
      if (blocks.length) {
        const inBlocks = new Set(blocks.flatMap((b) => b.options.map((o) => o.subjectId)));
        const kept = subjects.filter((x) => !inBlocks.has(x.id));
        subjects.length = 0;
        subjects.push(
          ...kept,
          ...blocks.map((b) => ({
            id: `${BLOCK_PREFIX}${b.id}`,
            name: b.name,
            weight: b.periodsPerWeek,
            maxPerWeek: b.periodsPerWeek,
            blockTeacherIds: [...new Set(b.options.map((o) => o.teacherId).filter((t): t is string => !!t))],
          })),
        );
        const names = new Map(blocks.map((b) => [b.id, b.name]));
        blockAnchors = siblingRows
          .filter((r) => names.has(r.optionBlockId!))
          .map((r) => ({
            blockId: r.optionBlockId!,
            name: names.get(r.optionBlockId!)!,
            dayOfWeek: r.dayOfWeek as CuratorDay,
            startTime: r.startTime,
            endTime: r.endTime,
            classArmId: r.classArmId!,
          }));
      }
    }

    const existingWhere: any = { termId: dto.termId };
    if (resolved.classArmId) existingWhere.classArmId = resolved.classArmId;
    else existingWhere.classId = resolved.classId;

    const existingRows = await this.prisma.timetablePeriod.findMany({
      where: existingWhere,
      include: {
        subject: { select: { id: true, name: true } },
        teacher: { select: { id: true, firstName: true, lastName: true } },
        optionBlock: { select: { id: true, name: true } },
      },
      orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
    });

    const existingPeriods: CuratorGeneratedPeriod[] = existingRows.map((p) => ({
      dayOfWeek: p.dayOfWeek as CuratorDay,
      startTime: p.startTime,
      endTime: p.endTime,
      type: (p.type as CuratorGeneratedPeriod['type']) || 'LESSON',
      subjectId: p.optionBlock ? `${BLOCK_PREFIX}${p.optionBlock.id}` : p.subjectId || undefined,
      subjectName: p.optionBlock?.name ?? (p.subject?.name || undefined),
      courseId: p.courseId || undefined,
      teacherId: p.teacherId || undefined,
      teacherName: p.teacher ? `${p.teacher.firstName} ${p.teacher.lastName}`.trim() : undefined,
    }));

    let primaryClassTeacher: CuratorTeacher | null = null;
    if (schoolType === 'PRIMARY') {
      if (resolved.classArmId) {
        const arm = await this.prisma.classArm.findUnique({
          where: { id: resolved.classArmId },
          select: { classTeacher: { select: { id: true, firstName: true, lastName: true } } },
        });
        if (arm?.classTeacher) {
          primaryClassTeacher = arm.classTeacher;
        }
      }
      if (!primaryClassTeacher) {
        const ct = await this.prisma.classTeacher.findFirst({
          where: {
            teacher: { schoolId },
            ...(resolved.classArmId ? { classArmId: resolved.classArmId } : {}),
            ...(resolved.classId ? { classId: resolved.classId } : {}),
            OR: [{ isPrimary: true }, { isFormTeacher: true }],
          },
          orderBy: { isPrimary: 'desc' },
          select: { teacher: { select: { id: true, firstName: true, lastName: true } } },
        });
        if (ct?.teacher) {
          primaryClassTeacher = {
            id: ct.teacher.id,
            firstName: ct.teacher.firstName,
            lastName: ct.teacher.lastName,
          };
        }
      }
    }

    return {
      label: resolved.label,
      schoolType,
      classId: resolved.classId,
      classArmId: resolved.classArmId,
      classLevelId: resolved.classLevelId,
      workingDays: workingDays as CuratorDay[],
      schedule,
      maxPeriodsPerTeacherPerDay,
      subjects,
      existingPeriods,
      primaryClassTeacher,
      blockAnchors,
    };
  }

  private async loadSubjects(
    schoolId: string,
    schoolType: CuratorSchoolType,
    classLevelId: string | undefined,
    termId: string,
    arm?: { classArmId?: string; sessionId?: string },
  ): Promise<CuratorSubject[]> {
    const where: any = {
      schoolId,
      isActive: true,
      OR: [{ schoolType }, { schoolType: null }],
    };
    if (classLevelId) {
      where.AND = [{ OR: [{ classLevelId }, { classLevelId: null }] }];
    }
    const rows = await this.prisma.subject.findMany({
      where,
      include: {
        classLevel: { select: { code: true, name: true } },
        agoraSubject: { select: { levelStreams: true } },
        subjectTeachers: {
          include: { teacher: { select: { id: true, firstName: true, lastName: true } } },
        },
      },
      orderBy: { name: 'asc' },
    });

    let filtered = rows;
    if (classLevelId && schoolType === 'SECONDARY') {
      const classLevel = await this.prisma.classLevel.findUnique({
        where: { id: classLevelId },
        select: { code: true, name: true },
      });
      const targetStream = streamFromClassLevel({
        code: classLevel?.code,
        name: classLevel?.name,
      });
      if (targetStream) {
        filtered = rows.filter((s) => {
          const inferred = resolveSchoolSubjectStream({
            agoraLevelStreams: s.agoraSubject?.levelStreams,
            levelStream: s.levelStream,
            classLevelCode: s.classLevel?.code,
            classLevelName: s.classLevel?.name,
            code: s.code,
          });
          return subjectOfferedInStream(inferred, targetStream);
        });
      }
    }

    // The level's plan says what the class takes; an arm on a track drops the other tracks' electives
    const planPeriods = new Map<string, number>();
    if (classLevelId) {
      const [plan, armRow] = await Promise.all([
        this.prisma.subjectPlanEntry.findMany({
          where: { schoolId, classLevelId },
          select: { subjectId: true, kind: true, periodsPerWeek: true },
        }),
        arm?.classArmId
          ? this.prisma.classArm.findUnique({ where: { id: arm.classArmId }, select: { track: { select: { subjectIds: true } } } })
          : Promise.resolve(null),
      ]);
      if (plan.length) {
        const takes = new Set(armSubjectIds(plan, armRow?.track?.subjectIds ?? null));
        filtered = filtered.filter((s) => takes.has(s.id));
        for (const p of plan) planPeriods.set(p.subjectId, p.periodsPerWeek);
      }
    }

    const teacherIds = [
      ...new Set(filtered.flatMap((s) => s.subjectTeachers.map((st) => st.teacher.id))),
    ];
    const periodCountMap = new Map<string, number>();
    if (teacherIds.length > 0 && schoolType === 'SECONDARY') {
      const counts = await this.prisma.timetablePeriod.groupBy({
        by: ['teacherId'],
        where: { termId, teacherId: { in: teacherIds } },
        _count: { id: true },
      });
      counts.forEach((c) => {
        if (c.teacherId) periodCountMap.set(c.teacherId, c._count.id);
      });
    }

    // Who teaches what in this class this session (Subjects, Who teaches).
    const assigned = new Map<string, CuratorTeacher>();
    if (arm?.classArmId && arm.sessionId) {
      const rows = await this.prisma.classTeacher.findMany({
        where: {
          classArmId: arm.classArmId,
          sessionId: arm.sessionId,
          subjectId: { in: filtered.map((s) => s.id) },
          teacher: { schoolId },
        },
        select: { subjectId: true, teacher: { select: { id: true, firstName: true, lastName: true } } },
      });
      for (const r of rows) if (r.subjectId) assigned.set(r.subjectId, r.teacher);
    }

    const weekCounts = new Map<string, number>();
    if (classLevelId) {
      const schemes = await (this.prisma as any).schemeOfWork.findMany({
        where: {
          schoolId,
          classLevelId,
          termId,
          subjectId: { in: filtered.map((s) => s.id) },
          status: { in: ['DRAFT', 'APPROVED', 'PUBLISHED', 'GENERATING'] },
        },
        select: { subjectId: true, _count: { select: { weeks: true } } },
      });
      schemes.forEach((s: { subjectId: string; _count: { weeks: number } }) => {
        weekCounts.set(s.subjectId, s._count.weeks);
      });
    }

    return filtered.map((s) => ({
      id: s.id,
      name: s.name,
      code: s.code || undefined,
      maxPerWeek: planPeriods.get(s.id),
      weight: planPeriods.get(s.id) ?? (weekCounts.get(s.id) ? Math.max(2, weekCounts.get(s.id)!) : undefined),
      teachers: s.subjectTeachers.map((st) => ({
        id: st.teacher.id,
        firstName: st.teacher.firstName,
        lastName: st.teacher.lastName,
        periodCount: periodCountMap.get(st.teacher.id) || 0,
      })),
      assignedTeacher: assigned.get(s.id) ?? null,
    }));
  }

  /**
   * Use a requested term only if it belongs to this school; otherwise the active term.
   * Invented or stale ids from the model must not fail generate.
   */
  async resolveTermId(
    schoolId: string,
    requested?: string,
  ): Promise<{ termId: string } | { error: string }> {
    if (requested) {
      const match = await this.prisma.term.findFirst({
        where: { id: requested, academicSession: { schoolId } },
        select: { id: true },
      });
      if (match) return { termId: match.id };
    }
    const session = await this.prisma.academicSession.findFirst({
      where: { schoolId, status: 'ACTIVE' },
      orderBy: { startDate: 'desc' },
      select: { terms: { where: { status: 'ACTIVE' }, take: 1, select: { id: true } } },
    });
    const termId = session?.terms[0]?.id;
    if (!termId) {
      return { error: 'No active term. Create a session and term first.' };
    }
    return { termId };
  }
}
