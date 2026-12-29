import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient, SchemeApprovalMode, SchemeGenerationMode, SchemeOfWorkStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { schemeActiveKey } from '../../common/utils/topic-stable-key.util';
import { agoraGradeLevelCandidates } from './dto/nerdc-curriculum.dto';
import { SchemeSpineService } from './scheme-spine.service';
import { SchoolSettingsService } from '../../school-settings/school-settings.service';
import { assertStatusChange } from '../scheme-of-work/scheme-status';
import { isWaitingVersion, swapInVersion } from '../scheme-of-work/scheme-versions';
import {
  flattenContentWeek,
  flattenPackedWeekTopic,
  isCatchUpAssessment,
  packLibraryTopicsPreserveWeeks,
  restampContentWeeksOntoCalendar,
  type PackableTopic,
  type PackedWeek,
} from './scheme-calendar-packer.util';

/**
 * Prepare schemes: for every subject on every level's timetable this term, make the scheme from
 * the school's own scheme for the same term last year, else from the Schoolbud library. Copies only
 * (no AI credits); never replaces a scheme that already exists.
 */

export type PrepareState =
  /** A scheme already exists for this subject this term (any live status) */
  | 'HAS_SCHEME'
  /** Will be copied from the school's own scheme for the same term last year */
  | 'LAST_YEAR'
  /** Will be copied from the Schoolbud library template for this subject and grade */
  | 'LIBRARY'
  /** A library template might fit but the subject only loosely matches: the admin picks */
  | 'PICK_TEMPLATE'
  /** Nothing to copy from */
  | 'NONE';

export type PrepareRow = {
  classLevelId: string;
  levelName: string;
  subjectId: string;
  subjectName: string;
  state: PrepareState;
  schemeId?: string;
  schemeStatus?: SchemeOfWorkStatus;
  /** LAST_YEAR: the scheme to copy */
  sourceSchemeId?: string;
  /** LIBRARY / PICK_TEMPLATE: the template */
  agoraCurriculumId?: string;
  topics?: number;
  /** PICK_TEMPLATE: the library subject the match came from */
  templateName?: string;
  /** LAST_YEAR: e.g. "1st Term 2025/2026" */
  sourceTerm?: string;
  /** HAS_SCHEME: how many weeks it has */
  weeks?: number;
  /** A class of this level to open (this session's arm) */
  armId?: string;
  /** NONE: the same subject's library template from the level just below or above, to adapt */
  nearby?: { agoraCurriculumId: string; levelName: string; topics: number };
  /** HAS_SCHEME: teachers' suggestions not yet answered */
  openSuggestions?: number;
  /** HAS_SCHEME: an edited new version waiting to replace the live one */
  versionId?: string;
  versionStatus?: SchemeOfWorkStatus;
};

export type PreparePreview = {
  term: { id: string; name: string; number: number; section: string; session: string; startDate: string; endDate: string };
  /** The section's current and next term, to switch between */
  terms: { id: string; label: string }[];
  approvalMode: SchemeApprovalMode;
  /** Each subject taught this term and its lead (a Teacher id) */
  leads: { subjectId: string; subjectName: string; teacherId: string | null }[];
  /** Teachers who can be named leads */
  teachers: { id: string; name: string }[];
  lastYearTerm: { id: string; name: string; session: string } | null;
  teachingWeeks: number;
  rows: PrepareRow[];
  counts: Record<PrepareState, number>;
};

type RunOptions = {
  termId: string;
  section?: string;
  /** Only these rows ("classLevelId:subjectId"); may include a checked library match */
  only?: string[];
  /** Rows to fill from the nearby level's template, as drafts to adapt */
  adapt?: string[];
};

const LIVE: SchemeOfWorkStatus[] = [
  SchemeOfWorkStatus.QUEUED,
  SchemeOfWorkStatus.VERIFYING,
  SchemeOfWorkStatus.GENERATING,
  SchemeOfWorkStatus.DRAFT,
  SchemeOfWorkStatus.APPROVED,
  SchemeOfWorkStatus.PUBLISHED,
];

const key = (levelId: string, subjectId: string) => `${levelId}:${subjectId}`;
const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

/** Rows per createMany: keeps each statement well under Postgres's parameter limit */
const CHUNK = 500;
const chunks = <T>(list: T[], size = CHUNK) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

@Injectable()
export class SchemePrepareService {
  /** One run at a time per school, so two admins (or the timetable trigger) can't race */
  private readonly running = new Map<string, Promise<unknown>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly spine: SchemeSpineService,
    private readonly schoolSettings: SchoolSettingsService,
  ) {}

  /** What a run would do for this term. Writes nothing. */
  async preview(schoolId: string, opts: { termId?: string; section?: string }): Promise<PreparePreview> {
    return (await this.plan(schoolId, opts)).preview;
  }

  /** The term this is about: the one asked for, else the section's current (or next) term */
  private async pickTerm(schoolId: string, opts: { termId?: string; section?: string }) {
    const asked = opts.section?.toUpperCase();
    if (asked && !['PRIMARY', 'SECONDARY', 'TERTIARY'].includes(asked)) throw new BadRequestException('Unknown section.');
    const select = {
      id: true,
      name: true,
      number: true,
      status: true,
      startDate: true,
      endDate: true,
      academicSession: { select: { id: true, name: true, schoolId: true, schoolType: true, startDate: true } },
    } as const;
    // The current term and the one after it, so a school can prepare ahead
    const upcoming = asked
      ? await this.prisma.term.findMany({
          where: { endDate: { gte: new Date() }, academicSession: { schoolId, schoolType: asked as never } },
          orderBy: { startDate: 'asc' },
          take: 2,
          select,
        })
      : [];
    let term = opts.termId
      ? (upcoming.find((t) => t.id === opts.termId) ?? (await this.prisma.term.findUnique({ where: { id: opts.termId }, select })))
      : upcoming[0];
    if (!term || term.academicSession.schoolId !== schoolId) {
      throw new NotFoundException(opts.termId ? 'Term not found' : 'There is no current or upcoming term in this section. Add one under School year.');
    }
    const section = term.academicSession.schoolType;
    if (!section) throw new BadRequestException('This term’s session has no section (Primary or Secondary) set.');
    if (asked && asked !== section) throw new BadRequestException('That term belongs to another section.');
    if (section === 'TERTIARY') {
      throw new BadRequestException('Prepare schemes is for Primary and Secondary. Universities set up course schemes one by one.');
    }
    const now = Date.now();
    const terms = upcoming.map((t) => ({
      id: t.id,
      label: t.startDate.getTime() <= now ? 'This term' : `${t.name}${t.academicSession.id !== upcoming[0].academicSession.id ? ` ${t.academicSession.name}` : ''}`,
    }));
    term = term!;
    return { term, section, terms };
  }

  /** The preview plus what a run needs from working it out (week ranges, the term) */
  private async plan(schoolId: string, opts: { termId?: string; section?: string }) {
    const { term, section, terms } = await this.pickTerm(schoolId, opts);
    const termId = term.id;

    // Round 1: levels and their arms, the subject plan, this term's lessons, schemes that already
    // exist, last year's matching term, teaching weeks, the approval setting
    const [levels, arms, planned, periods, existing, lastYearTerm, weekRanges, policy] = await Promise.all([
      this.prisma.classLevel.findMany({
        where: { schoolId, type: section },
        select: { id: true, name: true, level: true },
        orderBy: { level: 'asc' },
      }),
      this.prisma.classArm.findMany({
        where: { isActive: true, classLevel: { schoolId, type: section } },
        select: { id: true, classLevelId: true, academicYear: true },
        orderBy: { name: 'asc' },
      }),
      // The school's subject plan: which subjects each level takes, whatever the term
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, classLevel: { type: section } },
        select: { classLevelId: true, subjectId: true },
      }),
      // Plus anything on this term's timetable that the plan leaves out
      this.prisma.timetablePeriod.findMany({
        where: { termId, type: 'LESSON', subjectId: { not: null }, classArm: { classLevel: { schoolId, type: section } } },
        select: { subjectId: true, classArm: { select: { classLevelId: true } } },
        distinct: ['classArmId', 'subjectId'],
      }),
      this.prisma.schemeOfWork.findMany({
        where: { schoolId, termId, status: { in: LIVE } },
        select: { id: true, subjectId: true, classLevelId: true, status: true, activeKey: true, replacesSchemeId: true, _count: { select: { weeks: true } } },
      }),
      this.prisma.term.findFirst({
        where: {
          number: term.number,
          academicSession: { schoolId, schoolType: section, startDate: { lt: term.academicSession.startDate } },
        },
        orderBy: { academicSession: { startDate: 'desc' } },
        select: { id: true, name: true, academicSession: { select: { name: true } } },
      }),
      this.spine.buildWeekRanges(schoolId, termId).catch(() => null),
      this.schoolSettings.getCurriculumPolicy(schoolId),
    ]);

    const pairs = new Map<string, { levelId: string; subjectId: string }>();
    for (const e of planned) pairs.set(key(e.classLevelId, e.subjectId), { levelId: e.classLevelId, subjectId: e.subjectId });
    for (const p of periods) {
      const levelId = p.classArm?.classLevelId;
      if (levelId && p.subjectId) pairs.set(key(levelId, p.subjectId), { levelId, subjectId: p.subjectId });
    }
    const subjectIds = [...new Set([...pairs.values()].map((p) => p.subjectId))];

    // Round 2: subject names, last year's schemes, the library's subjects
    const [subjects, lastYear, globals, teachers, openSuggestions] = await Promise.all([
      this.prisma.subject.findMany({
        where: { id: { in: subjectIds } },
        select: { id: true, name: true, code: true, agoraSubjectId: true, leadTeacherId: true },
      }),
      lastYearTerm
        ? this.prisma.schemeOfWork.findMany({
            where: { schoolId, termId: lastYearTerm.id, status: SchemeOfWorkStatus.PUBLISHED, subjectId: { in: subjectIds } },
            select: { id: true, subjectId: true, classLevelId: true, classArmId: true, updatedAt: true, _count: { select: { weeks: true } } },
            orderBy: { updatedAt: 'desc' },
          })
        : Promise.resolve([]),
      this.prisma.agoraSubject.findMany({ where: { isActive: true }, select: { id: true, name: true, code: true } }),
      // Teachers who can be named subject leads in this section
      this.prisma.teacher.findMany({
        where: { schoolId, OR: [{ schoolType: section }, { schoolType: null }] },
        select: { id: true, firstName: true, lastName: true },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
      }),
      existing.length
        ? this.prisma.schemeWeekSuggestion.groupBy({
            by: ['schemeId'],
            where: { schoolId, resolvedAt: null, schemeId: { in: existing.map((e) => e.id) } },
            _count: true,
          })
        : Promise.resolve([] as { schemeId: string; _count: number }[]),
    ]);
    const openBy = new Map(openSuggestions.map((o) => [o.schemeId, o._count]));
    const library = await this.libraryFor(subjects, globals, levels, term.number);

    // Last year's level-wide scheme wins over an arm-only one; newest first
    const lastYearBy = new Map<string, string>();
    for (const s of [...lastYear].sort((a, b) => Number(!!a.classArmId) - Number(!!b.classArmId))) {
      if (!s.classLevelId || !s._count.weeks) continue;
      const k = key(s.classLevelId, s.subjectId);
      if (!lastYearBy.has(k)) lastYearBy.set(k, s.id);
    }
    // The live scheme per level + subject, and any new version waiting to replace it
    const existingBy = new Map(existing.filter((e) => e.classLevelId && !isWaitingVersion(e)).map((e) => [key(e.classLevelId!, e.subjectId), e]));
    const versionOf = new Map(existing.filter((e) => isWaitingVersion(e)).map((e) => [e.replacesSchemeId!, e]));
    const levelById = new Map(levels.map((l) => [l.id, l]));
    const levelIndex = new Map(levels.map((l, i) => [l.id, i]));
    const subjectById = new Map(subjects.map((s) => [s.id, s]));
    // A class to link to per level: this session's arm if there is one
    const armByLevel = new Map<string, string>();
    for (const a of [...arms].sort((x, y) => Number(x.academicYear === term.academicSession.name) - Number(y.academicYear === term.academicSession.name))) {
      armByLevel.set(a.classLevelId, a.id); // this session's arms come last, so they win
    }
    const sourceTerm = lastYearTerm ? `${lastYearTerm.name} ${lastYearTerm.academicSession.name}` : undefined;

    const rows: PrepareRow[] = [];
    for (const { levelId, subjectId } of pairs.values()) {
      const level = levelById.get(levelId);
      const subject = subjectById.get(subjectId);
      if (!level || !subject) continue;
      const base = { classLevelId: levelId, levelName: level.name, subjectId, subjectName: subject.name, armId: armByLevel.get(levelId) };
      const has = existingBy.get(key(levelId, subjectId));
      const prev = lastYearBy.get(key(levelId, subjectId));
      const lib = library.get(key(levelId, subjectId));
      if (has) {
        const v = versionOf.get(has.id);
        rows.push({
          ...base,
          state: 'HAS_SCHEME',
          schemeId: has.id,
          schemeStatus: has.status,
          weeks: has._count.weeks,
          openSuggestions: (openBy.get(has.id) ?? 0) + (v ? (openBy.get(v.id) ?? 0) : 0),
          ...(v && { versionId: v.id, versionStatus: v.status }),
        });
      }
      else if (prev) rows.push({ ...base, state: 'LAST_YEAR', sourceSchemeId: prev, sourceTerm });
      else if (lib) {
        rows.push({ ...base, state: lib.exact ? 'LIBRARY' : 'PICK_TEMPLATE', agoraCurriculumId: lib.id, topics: lib.topics, templateName: lib.name });
      } else {
        // Nothing for this level: the nearest level's template (below first, as it's usually the closer fit)
        const i = levelIndex.get(levelId) ?? -1;
        const near = [levels[i - 1], levels[i + 1]]
          .filter(Boolean)
          .map((l) => ({ l, t: library.get(key(l.id, subjectId)) }))
          .find((x) => x.t?.exact);
        rows.push({
          ...base,
          state: 'NONE',
          ...(near && { nearby: { agoraCurriculumId: near.t!.id, levelName: near.l.name, topics: near.t!.topics } }),
        });
      }
    }
    rows.sort(
      (a, b) =>
        (levelById.get(a.classLevelId)?.level ?? 0) - (levelById.get(b.classLevelId)?.level ?? 0) ||
        a.subjectName.localeCompare(b.subjectName),
    );

    const counts = { HAS_SCHEME: 0, LAST_YEAR: 0, LIBRARY: 0, PICK_TEMPLATE: 0, NONE: 0 } as Record<PrepareState, number>;
    for (const r of rows) counts[r.state] += 1;

    const preview: PreparePreview = {
      term: {
        id: term.id,
        name: term.name,
        number: term.number,
        section,
        session: term.academicSession.name,
        startDate: term.startDate.toISOString(),
        endDate: term.endDate.toISOString(),
      },
      terms,
      approvalMode: policy.schemeApprovalMode,
      leads: subjects
        .map((sub) => ({ subjectId: sub.id, subjectName: sub.name, teacherId: sub.leadTeacherId }))
        .sort((a, b) => a.subjectName.localeCompare(b.subjectName)),
      teachers: teachers.map((t) => ({ id: t.id, name: `${t.firstName} ${t.lastName}`.trim() })),
      lastYearTerm: lastYearTerm ? { id: lastYearTerm.id, name: lastYearTerm.name, session: lastYearTerm.academicSession.name } : null,
      teachingWeeks: weekRanges?.ranges.length ?? 0,
      rows,
      counts,
    };
    return { preview, weekRanges };
  }

  /**
   * The Schoolbud library template for each level + subject. Exact matches only count as LIBRARY
   * (linked subject, or the same code or name); a name that merely contains the other is offered to pick.
   */
  private async libraryFor(
    subjects: { id: string; name: string; code: string | null; agoraSubjectId: string | null }[],
    globals: { id: string; name: string; code: string | null }[],
    levels: { id: string; name: string }[],
    termNumber: number,
  ) {
    const out = new Map<string, { id: string; topics: number; exact: boolean; name: string }>();
    if (!subjects.length || !levels.length) return out;

    const match = new Map<string, { agoraId: string; exact: boolean }>();
    for (const s of subjects) {
      if (s.agoraSubjectId) {
        match.set(s.id, { agoraId: s.agoraSubjectId, exact: true });
        continue;
      }
      const exact = globals.find((g) => (s.code && norm(g.code) === norm(s.code)) || norm(g.name) === norm(s.name));
      if (exact) {
        match.set(s.id, { agoraId: exact.id, exact: true });
        continue;
      }
      const loose = globals.find((g) => norm(g.name).includes(norm(s.name)) || norm(s.name).includes(norm(g.name)));
      if (loose) match.set(s.id, { agoraId: loose.id, exact: false });
    }
    if (!match.size) return out;
    const globalName = new Map(globals.map((g) => [g.id, g.name]));

    const gradesByLevel = new Map(levels.map((l) => [l.id, agoraGradeLevelCandidates(l.name)]));
    const grades = [...new Set([...gradesByLevel.values()].flat())];
    if (!grades.length) return out;

    const templates = await this.prisma.agoraCurriculum.findMany({
      where: {
        status: 'PUBLISHED',
        subjectId: { in: [...new Set([...match.values()].map((m) => m.agoraId))] },
        gradeLevel: { in: grades },
      },
      select: {
        id: true,
        subjectId: true,
        gradeLevel: true,
        version: true,
        _count: { select: { topics: { where: { term: termNumber, deprecatedAt: null } } } },
      },
      orderBy: { version: 'desc' },
    });

    for (const level of levels) {
      const levelGrades = gradesByLevel.get(level.id) ?? [];
      for (const s of subjects) {
        const m = match.get(s.id);
        if (!m) continue;
        const t = templates.find((c) => c.subjectId === m.agoraId && levelGrades.includes(c.gradeLevel) && c._count.topics > 0);
        if (t) out.set(key(level.id, s.id), { id: t.id, topics: t._count.topics, exact: m.exact, name: globalName.get(m.agoraId) ?? s.name });
      }
    }
    return out;
  }

  /**
   * Make every LAST_YEAR and LIBRARY scheme in the preview, or only the rows named in `only`
   * ("levelId:subjectId"), which may include a PICK_TEMPLATE row the admin has checked.
   */
  async run(schoolId: string, opts: RunOptions, userId: string) {
    const previous = this.running.get(schoolId);
    if (previous) await previous.catch(() => undefined);
    const job = this.doRun(schoolId, opts, userId);
    this.running.set(schoolId, job);
    try {
      return await job;
    } finally {
      if (this.running.get(schoolId) === job) this.running.delete(schoolId);
    }
  }

  private async doRun(schoolId: string, opts: RunOptions, userId: string) {
    const { preview, weekRanges } = await this.plan(schoolId, opts);
    const termId = preview.term.id;
    const only = opts.only?.length ? new Set(opts.only) : null;
    const adapt = new Set(opts.adapt ?? []);
    const todo: (PrepareRow & { adapting?: boolean })[] = preview.rows
      .filter((r) => {
        const k = key(r.classLevelId, r.subjectId);
        if (adapt.has(k)) return r.state === 'NONE' && !!r.nearby;
        return only ? only.has(k) && r.state !== 'HAS_SCHEME' && r.state !== 'NONE' : r.state === 'LAST_YEAR' || r.state === 'LIBRARY';
      })
      .map((r) =>
        // A checked library match is made like any library copy; a nearby level's template is a draft to adapt
        r.state === 'PICK_TEMPLATE'
          ? { ...r, state: 'LIBRARY' as const }
          : r.state === 'NONE'
            ? { ...r, state: 'LIBRARY' as const, agoraCurriculumId: r.nearby!.agoraCurriculumId, adapting: true }
            : r,
      );
    const runId = `prep_${randomUUID()}`;
    if (!todo.length) return { runId, created: 0, published: 0, drafts: 0 };
    if (!weekRanges) throw new BadRequestException('This term has no teaching weeks yet. Check its dates and holidays under School year.');
    const { term, ranges } = weekRanges;
    // Unchanged copies: live at once unless the school approves everything
    const status = preview.approvalMode === SchemeApprovalMode.ALL ? SchemeOfWorkStatus.DRAFT : SchemeOfWorkStatus.PUBLISHED;

    // Sources, one query each
    const sourceIds = todo.filter((r) => r.state === 'LAST_YEAR').map((r) => r.sourceSchemeId!);
    const templateIds = [...new Set(todo.filter((r) => r.state === 'LIBRARY').map((r) => r.agoraCurriculumId!))];
    const [sources, templates] = await Promise.all([
      this.prisma.schemeOfWork.findMany({
        where: { id: { in: sourceIds } },
        include: { weeks: { orderBy: { weekNumber: 'asc' }, include: { topics: { orderBy: { order: 'asc' } } } } },
      }),
      this.prisma.agoraCurriculum.findMany({
        where: { id: { in: templateIds } },
        include: { topics: { where: { term: term.number, deprecatedAt: null }, orderBy: { weekNumber: 'asc' } } },
      }),
    ]);
    const sourceById = new Map(sources.map((s) => [s.id, s]));
    const templateById = new Map(templates.map((t) => [t.id, t]));

    const now = new Date();
    const schemes: Prisma.SchemeOfWorkCreateManyInput[] = [];
    const weeks: Prisma.SchemeOfWorkWeekCreateManyInput[] = [];
    const topics: Prisma.SchemeOfWorkWeekTopicCreateManyInput[] = [];

    const addWeeks = (schemeId: string, packed: PackedWeek[], content: (w: PackedWeek) => ReturnType<typeof flattenContentWeek>, links: (w: PackedWeek) => Omit<Prisma.SchemeOfWorkWeekTopicCreateManyInput, 'schemeOfWorkWeekId'>[]) => {
      for (const w of packed) {
        const id = randomUUID();
        const flat = w.slotKind === 'CATCH_UP' ? flattenPackedWeekTopic(w) : content(w);
        weeks.push({
          id,
          schemeOfWorkId: schemeId,
          weekNumber: w.weekNumber,
          order: w.weekNumber,
          calendarStartDate: w.calendarStartDate ?? null,
          calendarEndDate: w.calendarEndDate ?? null,
          ...flat,
        });
        if (w.slotKind !== 'CATCH_UP') for (const l of links(w)) topics.push({ ...l, schemeOfWorkWeekId: id });
      }
    };

    for (const row of todo) {
      const id = randomUUID();
      const rowStatus = row.adapting ? SchemeOfWorkStatus.DRAFT : status;
      const common = {
        id,
        schoolId,
        classLevelId: row.classLevelId,
        subjectId: row.subjectId,
        termId,
        status: rowStatus,
        activeKey: schemeActiveKey(schoolId, row.subjectId, termId, row.classLevelId),
        prepareRunId: runId,
        generatedAt: now,
        ...(rowStatus === SchemeOfWorkStatus.PUBLISHED && { publishedAt: now, publishedBy: userId }),
      };

      if (row.state === 'LAST_YEAR') {
        const src = sourceById.get(row.sourceSchemeId!);
        if (!src) continue;
        const content = src.weeks.filter((w) => !isCatchUpAssessment(w.assessmentType));
        if (!content.length) continue;
        schemes.push({
          ...common,
          generationMode: src.generationMode,
          agoraCurriculumId: src.agoraCurriculumId,
          agoraCurriculumVersion: src.agoraCurriculumVersion,
          schoolCurriculumId: src.schoolCurriculumId,
          copiedFromSchemeId: src.id,
        });
        const packed = restampContentWeeksOntoCalendar(
          content.map((w) => ({ topic: w.topic })),
          ranges,
          { termEnd: term.endDate },
        );
        addWeeks(
          id,
          packed,
          (w) => {
            const s = content[w.weekNumber - 1];
            return flattenContentWeek({
              topic: s.topic,
              subTopics: s.subTopics,
              learningOutcomes: s.learningOutcomes,
              studentFriendlyOutcomes: s.studentFriendlyOutcomes,
              suggestedActivities: s.suggestedActivities,
              resources: s.resources,
              assessmentType: s.assessmentType,
            });
          },
          (w) =>
            (content[w.weekNumber - 1]?.topics ?? []).map((t, i) => ({
              agoraTopicId: t.agoraTopicId,
              schoolTopicId: t.schoolTopicId,
              stableKey: t.stableKey,
              order: i,
            })),
        );
      } else {
        const tpl = templateById.get(row.agoraCurriculumId!);
        if (!tpl?.topics.length) continue;
        schemes.push({
          ...common,
          generationMode: SchemeGenerationMode.AGORA_ONLY,
          agoraCurriculumId: tpl.id,
          agoraCurriculumVersion: tpl.version,
        });
        const packable: PackableTopic[] = tpl.topics.map((t) => ({
          stableKey: t.stableKey,
          agoraTopicId: t.id,
          title: t.title,
          topic: t.topic,
          description: t.description,
          subTopics: t.subTopics,
          learningOutcomes: t.learningOutcomes,
          studentFriendlyOutcomes: t.studentFriendlyOutcomes,
          suggestedActivities: t.suggestedActivities,
          resources: t.resources,
          assessmentType: t.assessmentType,
          weekNumber: t.weekNumber,
          order: t.order,
        }));
        const packed = packLibraryTopicsPreserveWeeks(packable, ranges, { termEnd: term.endDate });
        addWeeks(
          id,
          packed,
          (w) => flattenPackedWeekTopic(w),
          (w) =>
            w.topics.map((t, i) => ({
              agoraTopicId: t.agoraTopicId || null,
              schoolTopicId: t.schoolTopicId || null,
              stableKey: t.stableKey,
              order: i,
            })),
        );
      }
    }

    try {
      await this.prisma.$transaction([
        ...chunks(schemes).map((data) => this.prisma.schemeOfWork.createMany({ data })),
        ...chunks(weeks).map((data) => this.prisma.schemeOfWorkWeek.createMany({ data })),
        ...chunks(topics).map((data) => this.prisma.schemeOfWorkWeekTopic.createMany({ data })),
      ]);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('A scheme was set up for one of these subjects while preparing. Nothing was saved: run Prepare again.');
      }
      throw e;
    }

    const published = schemes.filter((s) => s.status === SchemeOfWorkStatus.PUBLISHED).length;
    return { runId, created: schemes.length, published, drafts: schemes.length - published };
  }

  /**
   * Approve or publish many schemes at once, by the same rules as one at a time. Ones that can't
   * move are skipped with the reason, not failed.
   */
  async setStatuses(schoolId: string, ids: string[], status: 'APPROVED' | 'PUBLISHED', userId: string) {
    const [schemes, policy] = await Promise.all([
      this.prisma.schemeOfWork.findMany({
        where: { schoolId, id: { in: ids } },
        select: { id: true, status: true, activeKey: true, replacesSchemeId: true, _count: { select: { weeks: true } } },
      }),
      this.schoolSettings.getCurriculumPolicy(schoolId),
    ]);
    const okIds: string[] = [];
    const skipped: { id: string; reason: string }[] = ids.filter((id) => !schemes.some((s) => s.id === id)).map((id) => ({ id, reason: 'Scheme not found.' }));
    for (const s of schemes) {
      try {
        assertStatusChange(s.status, status, s._count.weeks);
        if (status === 'PUBLISHED' && policy.schemeApprovalMode === SchemeApprovalMode.ALL && s.status !== SchemeOfWorkStatus.APPROVED) {
          throw new BadRequestException('Approve it before publishing.');
        }
        if (s.status !== status) okIds.push(s.id);
      } catch (e) {
        skipped.push({ id: s.id, reason: e instanceof Error ? e.message : 'Can’t change it.' });
      }
    }
    // New versions of live schemes are swapped in one by one (each carries its taught marks across)
    let swapped = 0;
    if (status === 'PUBLISHED') {
      for (const s of schemes.filter((x) => okIds.includes(x.id) && isWaitingVersion(x))) {
        await swapInVersion(this.prisma as unknown as PrismaClient, s.id, userId);
        swapped += 1;
        okIds.splice(okIds.indexOf(s.id), 1);
      }
    }
    const now = new Date();
    const res = okIds.length
      ? await this.prisma.schemeOfWork.updateMany({
          // Status in the where too, so a scheme changed meanwhile isn't overwritten
          where: { id: { in: okIds }, schoolId, status: { in: [SchemeOfWorkStatus.DRAFT, SchemeOfWorkStatus.APPROVED] } },
          data: status === 'PUBLISHED' ? { status, publishedAt: now, publishedBy: userId } : { status, approvedAt: now, approvedBy: userId },
        })
      : { count: 0 };
    return { changed: res.count + swapped, skipped };
  }

  /**
   * A blank draft to write by hand: one row per teaching week of the term, waiting for its topics.
   * Used when there is nothing to copy from.
   */
  async blank(schoolId: string, opts: { termId: string; classLevelId: string; subjectId: string }) {
    const [term, level, subject, { ranges }] = await Promise.all([
      this.prisma.term.findFirst({ where: { id: opts.termId, academicSession: { schoolId } }, select: { id: true } }),
      this.prisma.classLevel.findFirst({ where: { id: opts.classLevelId, schoolId }, select: { id: true } }),
      this.prisma.subject.findFirst({ where: { id: opts.subjectId, schoolId }, select: { id: true } }),
      this.spine.buildWeekRanges(schoolId, opts.termId),
    ]);
    if (!term || !level || !subject) throw new NotFoundException('Term, class or subject not found');
    try {
      const scheme = await this.prisma.schemeOfWork.create({
        data: {
          schoolId,
          classLevelId: level.id,
          subjectId: subject.id,
          termId: term.id,
          status: SchemeOfWorkStatus.DRAFT,
          generationMode: SchemeGenerationMode.SCHOOL_ONLY,
          activeKey: schemeActiveKey(schoolId, subject.id, term.id, level.id),
          generatedAt: new Date(),
          weeks: {
            create: ranges.map((r) => ({
              weekNumber: r.weekNumber,
              order: r.weekNumber,
              calendarStartDate: r.start,
              calendarEndDate: r.end,
              topic: `Week ${r.weekNumber}`,
              subTopics: [],
              learningOutcomes: [],
              studentFriendlyOutcomes: [],
              suggestedActivities: [],
              resources: [],
            })),
          },
        },
        select: { id: true },
      });
      return { schemeId: scheme.id, weeks: ranges.length };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('This subject already has a scheme for that term.');
      }
      throw e;
    }
  }

  /** Take back a run: removes its schemes that nobody has marked a week on yet. */
  async undo(schoolId: string, runId: string) {
    const made = await this.prisma.schemeOfWork.findMany({
      where: { schoolId, prepareRunId: runId },
      select: { id: true, _count: { select: { weeks: { where: { deliveries: { some: {} } } } } } },
    });
    if (!made.length) throw new NotFoundException('Nothing from that run is left');
    const removable = made.filter((s) => s._count.weeks === 0).map((s) => s.id);
    if (removable.length) await this.prisma.schemeOfWork.deleteMany({ where: { id: { in: removable } } });
    return { removed: removable.length, kept: made.length - removable.length };
  }
}
