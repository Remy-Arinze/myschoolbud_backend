import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../database/prisma.service';
import { streamFromClassLevel } from '../common/utils/subject-level-stream.util';
import { TEACHING_LOAD_CHANGED } from './teaching-load.events';

/** Plan kinds a student picks (one or more of); compulsory subjects need no choice. */
export const CHOICE_KINDS = ['ELECTIVE', 'TRADE', 'FAITH', 'LANGUAGE', 'OPTIONAL'] as const;
const ELECTIVE_FIELDS = ['SCIENCE', 'HUMANITIES', 'ARTS', 'BUSINESS'];
const MAX_TRACKS = 12;

type Elective = { id: string; name: string; field: string | null };

/** The usual SS tracks, picked by subject name so a school gets Biology/Chemistry/Physics, not every science. */
const PRESETS: Array<{ name: string; match: RegExp[]; fields: string[] }> = [
  {
    name: 'Science',
    match: [/^biology/i, /^chemistry/i, /^physics/i, /further math/i, /^agric/i],
    fields: ['SCIENCE'],
  },
  {
    name: 'Arts',
    match: [/literature/i, /^government/i, /history/i, /christian relig|^c\.?r\.?s|^crk/i, /islamic/i],
    fields: ['HUMANITIES', 'ARTS'],
  },
  {
    name: 'Commercial',
    match: [/accounting/i, /^commerce/i, /^economics/i, /marketing/i, /office practice|insurance/i],
    fields: ['BUSINESS'],
  },
];

/** Science / Arts / Commercial from the school's own electives (named matches first, then the field). */
export function presetTracks(electives: Elective[]): Array<{ name: string; subjectIds: string[] }> {
  return PRESETS.map((p) => {
    let picked = electives.filter((e) => p.match.some((re) => re.test(e.name)));
    if (picked.length < 2) {
      picked = [...picked, ...electives.filter((e) => e.field && p.fields.includes(e.field) && !picked.includes(e))].slice(0, 4);
    }
    return { name: p.name, subjectIds: picked.slice(0, 5).map((e) => e.id) };
  }).filter((t) => t.subjectIds.length > 0);
}

/** "SS 1 Science" or "Sci" belongs on the Science track; nothing obvious means no guess. */
export function guessTrackForArm(armName: string, tracks: Array<{ id: string; name: string }>): string | null {
  const n = armName.toLowerCase();
  const hit = tracks.find((t) => {
    const key = t.name.toLowerCase();
    return n.includes(key) || (key.length >= 3 && n.split(/[^a-z]+/).some((w) => w.length >= 3 && key.startsWith(w)));
  });
  return hit?.id ?? null;
}

/**
 * The subjects an arm takes: everything in its level's plan, except electives outside its track.
 * No track (or no plan) keeps every planned subject, as before.
 */
export function armSubjectIds(
  plan: Array<{ subjectId: string; kind: string }>,
  trackSubjectIds: string[] | null,
): string[] {
  return plan
    .filter((p) => p.kind !== 'ELECTIVE' || !trackSubjectIds || trackSubjectIds.includes(p.subjectId))
    .map((p) => p.subjectId);
}

export interface TrackInput {
  /** Existing id, or a temporary "new:..." id that arm assignments can point at. */
  id: string;
  name: string;
  subjectIds: string[];
}

@Injectable()
export class SubjectTracksService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  /** The school's electives: SS subjects planned as electives, or (no plan yet) SS subjects in an elective field. */
  private async electives(schoolId: string): Promise<Array<Elective & { levelIds: string[] }>> {
    const [subjects, plan] = await Promise.all([
      this.prisma.subject.findMany({
        where: { schoolId, schoolType: 'SECONDARY', isActive: true },
        select: { id: true, name: true, agoraSubject: { select: { field: true, levelStreams: true } } },
        orderBy: { name: 'asc' },
      }),
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, kind: 'ELECTIVE', classLevel: { type: 'SECONDARY' } },
        select: { subjectId: true, classLevelId: true },
      }),
    ]);
    const levelsBySubject = new Map<string, string[]>();
    for (const p of plan) levelsBySubject.set(p.subjectId, [...(levelsBySubject.get(p.subjectId) ?? []), p.classLevelId]);
    return subjects
      .filter((s) =>
        plan.length
          ? levelsBySubject.has(s.id)
          : !!s.agoraSubject?.field && ELECTIVE_FIELDS.includes(s.agoraSubject.field) &&
            (s.agoraSubject.levelStreams ?? []).includes('SENIOR'),
      )
      .map((s) => ({ id: s.id, name: s.name, field: s.agoraSubject?.field ?? null, levelIds: levelsBySubject.get(s.id) ?? [] }));
  }

  private async seniorLevels(schoolId: string) {
    const levels = await this.prisma.classLevel.findMany({
      where: { schoolId, type: 'SECONDARY', isActive: true },
      select: {
        id: true, name: true, code: true,
        classArms: {
          where: { isActive: true },
          select: { id: true, name: true, trackId: true, _count: { select: { enrollments: { where: { isActive: true } } } } },
          orderBy: { name: 'asc' },
        },
      },
      orderBy: { level: 'asc' },
    });
    return levels.filter((l) => streamFromClassLevel(l) === 'SENIOR');
  }

  /** Everything the Electives screen's track section needs. */
  async getTracks(schoolId: string) {
    const [tracks, electives, levels] = await Promise.all([
      this.prisma.subjectTrack.findMany({
        where: { schoolId },
        select: { id: true, name: true, subjectIds: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.electives(schoolId),
      this.seniorLevels(schoolId),
    ]);
    const blocks = await Promise.all(levels.map((l) => this.getBlocks(schoolId, l.id)));
    return {
      tracks,
      electives,
      levels: levels.map((l, i) => ({
        id: l.id,
        name: l.name,
        arms: l.classArms.map((a) => ({ id: a.id, name: a.name, trackId: a.trackId, students: a._count.enrollments })),
        blocks: blocks[i],
      })),
    };
  }

  /** First run: Science, Arts and Commercial from the school's electives, and a best guess for each SS arm. */
  async setUpPresets(schoolId: string) {
    const existing = await this.prisma.subjectTrack.count({ where: { schoolId } });
    if (existing > 0) return { created: 0, armsGuessed: 0 };
    const [electives, levels] = await Promise.all([this.electives(schoolId), this.seniorLevels(schoolId)]);
    const presets = presetTracks(electives);
    if (presets.length === 0) {
      throw new BadRequestException('Add SS elective subjects (or plan them on the Plan tab) before setting up tracks.');
    }
    const created = await this.prisma.$transaction(
      presets.map((p) => this.prisma.subjectTrack.create({ data: { schoolId, name: p.name, subjectIds: p.subjectIds }, select: { id: true, name: true } })),
    );
    const guesses = levels.flatMap((l) =>
      l.classArms
        .filter((a) => !a.trackId)
        .map((a) => ({ armId: a.id, trackId: guessTrackForArm(a.name, created) }))
        .filter((g) => g.trackId),
    );
    if (guesses.length) {
      await this.prisma.$transaction(
        guesses.map((g) => this.prisma.classArm.update({ where: { id: g.armId }, data: { trackId: g.trackId } })),
      );
    }
    this.events?.emit(TEACHING_LOAD_CHANGED, { schoolId });
    return { created: created.length, armsGuessed: guesses.length };
  }

  /**
   * Save the tracks and which arm follows which, in one transaction. Tracks not listed are kept
   * unless named in `removeIds`; their arms go back to "no track".
   */
  async saveTracks(
    schoolId: string,
    dto: { tracks: TrackInput[]; removeIds?: string[]; arms?: Array<{ armId: string; trackId: string | null }> },
  ) {
    const tracks = dto.tracks ?? [];
    if (tracks.length > MAX_TRACKS) throw new BadRequestException(`A school can have up to ${MAX_TRACKS} tracks.`);
    const names = tracks.map((t) => t.name.trim());
    if (names.some((n) => !n)) throw new BadRequestException('Every track needs a name.');
    if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) {
      throw new BadRequestException('Two tracks have the same name.');
    }

    const [ownTracks, ownSubjects, ownArms] = await Promise.all([
      this.prisma.subjectTrack.findMany({ where: { schoolId }, select: { id: true } }),
      this.prisma.subject.findMany({
        where: { schoolId, id: { in: [...new Set(tracks.flatMap((t) => t.subjectIds))] } },
        select: { id: true },
      }),
      this.prisma.classArm.findMany({
        where: { id: { in: (dto.arms ?? []).map((a) => a.armId) }, classLevel: { schoolId } },
        select: { id: true },
      }),
    ]);
    const ownTrack = new Set(ownTracks.map((t) => t.id));
    const ownSubject = new Set(ownSubjects.map((s) => s.id));
    const ownArm = new Set(ownArms.map((a) => a.id));
    for (const t of tracks) {
      if (!t.id.startsWith('new:') && !ownTrack.has(t.id)) throw new NotFoundException('Track not found');
    }
    for (const a of dto.arms ?? []) if (!ownArm.has(a.armId)) throw new NotFoundException('Class arm not found');
    const removeIds = (dto.removeIds ?? []).filter((id) => ownTrack.has(id));

    // Temporarily rename existing tracks so a swap of names never trips the unique name rule
    const ops: any[] = tracks
      .filter((t) => !t.id.startsWith('new:'))
      .map((t) => this.prisma.subjectTrack.update({ where: { id: t.id }, data: { name: `__${t.id}` } }));
    const newIds = new Map<string, string>();
    for (const t of tracks) {
      const subjectIds = [...new Set(t.subjectIds)].filter((id) => ownSubject.has(id));
      if (t.id.startsWith('new:')) {
        const id = `trk_${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;
        newIds.set(t.id, id);
        ops.push(this.prisma.subjectTrack.create({ data: { id, schoolId, name: t.name.trim(), subjectIds } }));
      } else {
        ops.push(this.prisma.subjectTrack.update({ where: { id: t.id }, data: { name: t.name.trim(), subjectIds } }));
      }
    }
    if (removeIds.length) ops.push(this.prisma.subjectTrack.deleteMany({ where: { schoolId, id: { in: removeIds } } }));
    for (const a of dto.arms ?? []) {
      const trackId = a.trackId ? newIds.get(a.trackId) ?? a.trackId : null;
      if (trackId && !ownTrack.has(trackId) && ![...newIds.values()].includes(trackId)) {
        throw new NotFoundException('Track not found');
      }
      if (trackId && removeIds.includes(trackId)) continue;
      ops.push(this.prisma.classArm.update({ where: { id: a.armId }, data: { trackId } }));
    }
    await this.prisma.$transaction(ops);
    this.events?.emit(TEACHING_LOAD_CHANGED, { schoolId });
    // The page refetches on its own; reading everything again here only adds round trips
    return { saved: tracks.length, removed: removeIds.length };
  }

  private async activeSession(schoolId: string) {
    const session = await this.prisma.academicSession.findFirst({
      where: { schoolId, status: 'ACTIVE', schoolType: 'SECONDARY' },
      select: { id: true, name: true },
      orderBy: { createdAt: 'desc' },
    });
    if (!session) throw new BadRequestException('Start a secondary session first.');
    return session;
  }

  /** One level's students with the electives each takes (their own choice, or their arm's track). */
  async getChoices(schoolId: string, classLevelId: string) {
    const [session, level, plan] = await Promise.all([
      this.activeSession(schoolId),
      this.prisma.classLevel.findFirst({
        where: { id: classLevelId, schoolId },
        select: {
          id: true, name: true,
          classArms: {
            where: { isActive: true },
            select: { id: true, name: true, track: { select: { id: true, name: true, subjectIds: true } } },
            orderBy: { name: 'asc' },
          },
        },
      }),
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, classLevelId, kind: { in: [...CHOICE_KINDS] } },
        select: { subjectId: true, kind: true, periodsPerWeek: true, subject: { select: { name: true } } },
      }),
    ]);
    if (!level) throw new NotFoundException('Class level not found');
    const [blocks, teachers] = await Promise.all([
      this.getBlocks(schoolId, classLevelId),
      this.prisma.teacher.findMany({
        where: { schoolId, OR: [{ schoolType: null }, { schoolType: 'SECONDARY' }] },
        select: { id: true, firstName: true, lastName: true, subjectTeachers: { select: { subjectId: true } } },
        orderBy: { firstName: 'asc' },
      }),
    ]);
    const armIds = level.classArms.map((a) => a.id);
    const enrollments = armIds.length
      ? await this.prisma.enrollment.findMany({
          where: { schoolId, isActive: true, classArmId: { in: armIds } },
          select: {
            classArmId: true,
            student: {
              select: {
                id: true, firstName: true, lastName: true, gender: true,
                subjectChoices: { where: { academicSessionId: session.id }, select: { subjectId: true } },
              },
            },
          },
        })
      : [];
    const seen = new Set<string>();
    const students = enrollments
      .filter((e) => !seen.has(e.student.id) && seen.add(e.student.id))
      .map((e) => ({
        id: e.student.id,
        name: `${e.student.firstName} ${e.student.lastName}`.trim(),
        gender: e.student.gender,
        armId: e.classArmId!,
        // null = following the arm's track
        choices: e.student.subjectChoices.length ? e.student.subjectChoices.map((c) => c.subjectId) : null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      session,
      level: { id: level.id, name: level.name },
      arms: level.classArms.map((a) => ({ id: a.id, name: a.name, track: a.track })),
      subjects: plan
        .map((p) => ({ id: p.subjectId, name: p.subject.name, kind: p.kind, periods: p.periodsPerWeek }))
        .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)),
      students,
      blocks,
      teachers: teachers.map((t) => ({
        id: t.id,
        name: `${t.firstName} ${t.lastName}`.trim(),
        subjectIds: t.subjectTeachers.map((x) => x.subjectId),
      })),
    };
  }

  /** A level's option blocks with each option's teacher. */
  async getBlocks(schoolId: string, classLevelId: string) {
    const rows = await this.prisma.optionBlock.findMany({
      where: { schoolId, classLevelId },
      select: {
        id: true, name: true, periodsPerWeek: true,
        options: {
          select: {
            subjectId: true, teacherId: true,
            subject: { select: { name: true } },
            teacher: { select: { firstName: true, lastName: true } },
          },
        },
      },
      orderBy: { name: 'asc' },
    });
    return rows.map((b) => ({
      id: b.id,
      name: b.name,
      periods: b.periodsPerWeek,
      options: b.options
        .map((o) => ({
          subjectId: o.subjectId,
          subjectName: o.subject.name,
          teacherId: o.teacherId,
          teacherName: o.teacher ? `${o.teacher.firstName} ${o.teacher.lastName}`.trim() : null,
        }))
        .sort((x, y) => x.subjectName.localeCompare(y.subjectName)),
    }));
  }

  /**
   * Replace a level's option blocks. A subject sits in at most one block; options must be
   * subjects the level's plan offers as a choice. Lessons already placed for a removed block
   * become free periods.
   */
  async saveBlocks(
    schoolId: string,
    classLevelId: string,
    blocks: Array<{ id: string; name: string; periods: number; options: Array<{ subjectId: string; teacherId?: string | null }> }>,
  ) {
    const [level, plan, existing] = await Promise.all([
      this.prisma.classLevel.findFirst({ where: { id: classLevelId, schoolId }, select: { id: true } }),
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, classLevelId, kind: { in: [...CHOICE_KINDS] } },
        select: { subjectId: true },
      }),
      this.prisma.optionBlock.findMany({ where: { schoolId, classLevelId }, select: { id: true } }),
    ]);
    if (!level) throw new NotFoundException('Class level not found');
    if (blocks.length > 10) throw new BadRequestException('A level can have at most 10 option blocks.');
    const offered = new Set(plan.map((p) => p.subjectId));
    const names = new Set<string>();
    const used = new Set<string>();
    for (const b of blocks) {
      const name = b.name.trim();
      if (!name) throw new BadRequestException('Every block needs a name.');
      if (names.has(name.toLowerCase())) throw new BadRequestException(`Two blocks are called "${name}".`);
      names.add(name.toLowerCase());
      if (b.periods < 1 || b.periods > 10) throw new BadRequestException(`${name}: lessons a week must be 1 to 10.`);
      if (b.options.length < 2) throw new BadRequestException(`${name} needs at least two subjects to choose between.`);
      const teachers = b.options.map((o) => o.teacherId).filter(Boolean);
      if (new Set(teachers).size !== teachers.length) {
        throw new BadRequestException(`${name}: one teacher can't take two groups that run at the same time.`);
      }
      for (const o of b.options) {
        if (!offered.has(o.subjectId)) throw new BadRequestException(`${name} has a subject this level doesn't offer as a choice.`);
        if (used.has(o.subjectId)) throw new BadRequestException('A subject can only be in one block.');
        used.add(o.subjectId);
      }
    }
    const teacherIds = [...new Set(blocks.flatMap((b) => b.options.map((o) => o.teacherId).filter((t): t is string => !!t)))];
    if (teacherIds.length) {
      const own = await this.prisma.teacher.count({ where: { schoolId, id: { in: teacherIds } } });
      if (own !== teacherIds.length) throw new NotFoundException('Teacher not found');
    }
    const existingIds = new Set(existing.map((e) => e.id));
    const keep = blocks.filter((b) => existingIds.has(b.id));
    const removed = existing.filter((e) => !blocks.some((b) => b.id === e.id)).map((e) => e.id);
    await this.prisma.$transaction([
      // Free the timetable slots of removed blocks, then drop them
      ...(removed.length
        ? [
            this.prisma.timetablePeriod.updateMany({ where: { optionBlockId: { in: removed } }, data: { optionBlockId: null } }),
            this.prisma.optionBlock.deleteMany({ where: { id: { in: removed } } }),
          ]
        : []),
      // Temporary names so renames that swap don't clash on the unique name
      ...keep.map((b) => this.prisma.optionBlock.update({ where: { id: b.id }, data: { name: `__tmp_${b.id}` } })),
      ...keep.map((b) =>
        this.prisma.optionBlock.update({
          where: { id: b.id },
          data: {
            name: b.name.trim(),
            periodsPerWeek: b.periods,
            options: {
              deleteMany: {},
              create: b.options.map((o) => ({ subjectId: o.subjectId, teacherId: o.teacherId || null })),
            },
          },
        }),
      ),
      ...blocks
        .filter((b) => !existingIds.has(b.id))
        .map((b) =>
          this.prisma.optionBlock.create({
            data: {
              schoolId,
              classLevelId,
              name: b.name.trim(),
              periodsPerWeek: b.periods,
              options: { create: b.options.map((o) => ({ subjectId: o.subjectId, teacherId: o.teacherId || null })) },
            },
          }),
        ),
    ]);
    this.events?.emit(TEACHING_LOAD_CHANGED, { schoolId });
    return { saved: blocks.length, removed: removed.length };
  }

  /** Set students' own choices; `subjectIds: null` puts a student back on their arm's track. One transaction. */
  async saveChoices(schoolId: string, items: Array<{ studentId: string; subjectIds: string[] | null }>) {
    if (!items?.length) return { saved: 0 };
    if (items.length > 1000) throw new BadRequestException('Too many students at once.');
    const session = await this.activeSession(schoolId);
    const studentIds = [...new Set(items.map((i) => i.studentId))];
    const subjectIds = [...new Set(items.flatMap((i) => i.subjectIds ?? []))];
    const [ownStudents, ownSubjects] = await Promise.all([
      this.prisma.enrollment.findMany({
        where: { schoolId, studentId: { in: studentIds }, isActive: true },
        select: { studentId: true },
      }),
      subjectIds.length
        ? this.prisma.subject.findMany({ where: { schoolId, id: { in: subjectIds } }, select: { id: true } })
        : [],
    ]);
    const ownStudent = new Set(ownStudents.map((s) => s.studentId));
    const ownSubject = new Set(ownSubjects.map((s) => s.id));
    if (studentIds.some((id) => !ownStudent.has(id))) throw new NotFoundException('Student not found');
    const rows = items.flatMap((i) =>
      (i.subjectIds ?? [])
        .filter((id, k, all) => ownSubject.has(id) && all.indexOf(id) === k)
        .map((subjectId) => ({ schoolId, studentId: i.studentId, academicSessionId: session.id, subjectId })),
    );
    await this.prisma.$transaction([
      this.prisma.studentSubjectChoice.deleteMany({ where: { schoolId, academicSessionId: session.id, studentId: { in: studentIds } } }),
      ...(rows.length ? [this.prisma.studentSubjectChoice.createMany({ data: rows, skipDuplicates: true })] : []),
    ]);
    return { saved: studentIds.length };
  }
}
