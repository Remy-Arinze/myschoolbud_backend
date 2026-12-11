/**
 * Teaching load: one definition used by the board, alerts, digests and Lois.
 *
 * Advisory only. Nothing here blocks an assignment: it measures each teacher against the
 * range the school set, proposes moves that would relieve overloaded teachers, and says when
 * the only real fix is another teacher (hiring, part-time cover, or cross-training).
 *
 * Pure functions, no database: easy to test and cheap to run on every board load.
 */

export type LoadState = 'UNDER' | 'HEALTHY' | 'NEAR_FULL' | 'OVER' | 'OVER_APPROVED';

export interface LoadPolicy {
  /** School default maximum lessons a week. */
  max: number;
  /** School default minimum: below it a teacher counts as under-used. */
  min: number;
  /** Share of the max (0-100) at which a teacher counts as near full. */
  nearFullPercent: number;
}

export interface LoadTeacher {
  id: string;
  name: string;
  /** Own max/min; null means the school default. */
  max: number | null;
  min: number | null;
  /** An admin accepted an overload up to this many lessons. */
  overloadApprovedUpTo: number | null;
  /** Subjects they can teach. */
  subjectIds: string[];
}

export interface Lesson {
  classArmId: string;
  classLevelId: string;
  /** "JSS 2 B" */
  className: string;
  subjectId: string;
  subjectName: string;
  periods: number;
  teacherId: string | null;
  /** MANUAL: a person chose this teacher. AUTO: the system did. */
  origin: 'MANUAL' | 'AUTO';
  /** Primary: no specialist, so the class teacher takes it (not movable on its own). */
  viaClassTeacher: boolean;
}

export interface TeacherLoad {
  teacherId: string;
  planned: number;
  /** Lessons on the current term's timetable, when there is one. */
  timetabled: number | null;
  min: number;
  max: number;
  state: LoadState;
  /** Lessons above the max (0 when within it). */
  excess: number;
  /** Lessons they could still take before reaching the max. */
  room: number;
}

export interface SuggestedMove {
  classArmId: string;
  className: string;
  subjectId: string;
  subjectName: string;
  periods: number;
  fromTeacherId: string;
  toTeacherId: string;
  /** A person chose the current teacher: applying this overrides a human decision. */
  overridesManual: boolean;
}

export interface StaffingGap {
  subjectId: string;
  subjectName: string;
  /** Lessons a week nobody qualified has room for (unstaffed, or overload nobody can take). */
  shortfall: number;
  /** Lessons with no teacher at all. */
  unstaffed: number;
  /** Overloaded teachers carrying this subject who can't be relieved. */
  overloadedTeacherIds: string[];
  /** Plain advice: hire, part-time cover, or cross-train someone with room. */
  advice: 'HIRE' | 'PART_TIME' | 'CROSS_TRAIN';
  /** Full-time hires that would cover the shortfall at the school's max. */
  hires: number;
  /** Teachers not marked for this subject who have room (candidates to cross-train). */
  crossTrainIds: string[];
}

export interface LoadAnalysis {
  policy: LoadPolicy;
  teachers: TeacherLoad[];
  moves: SuggestedMove[];
  gaps: StaffingGap[];
  summary: {
    over: number;
    overApproved: number;
    nearFull: number;
    under: number;
    healthy: number;
    unstaffedLessons: number;
    /** Teachers whose timetable doesn't match what they're assigned. */
    timetableDrift: number;
    /** Lessons a week only new staff can cover (after moves and cross-training). */
    uncoveredLessons: number;
    /** Roughly how many full-time teachers that is, at the school's max. */
    teachersNeeded: number;
  };
}

function stateFor(load: number, min: number, max: number, nearFullPercent: number, approvedUpTo: number | null): LoadState {
  if (load > max) return approvedUpTo !== null && load <= approvedUpTo ? 'OVER_APPROVED' : 'OVER';
  if (load >= Math.ceil((max * nearFullPercent) / 100)) return 'NEAR_FULL';
  if (load < min) return 'UNDER';
  return 'HEALTHY';
}

export function analyzeTeachingLoad(input: {
  policy: LoadPolicy;
  teachers: LoadTeacher[];
  lessons: Lesson[];
  timetabled?: Map<string, number> | null;
}): LoadAnalysis {
  const { policy, teachers, lessons } = input;
  const byId = new Map(teachers.map((t) => [t.id, t]));
  const maxOf = (t: LoadTeacher) => t.max ?? policy.max;
  const minOf = (t: LoadTeacher) => Math.min(t.min ?? policy.min, maxOf(t));

  const planned = new Map<string, number>();
  for (const l of lessons) if (l.teacherId && byId.has(l.teacherId)) planned.set(l.teacherId, (planned.get(l.teacherId) ?? 0) + l.periods);

  // ---- Suggested moves: relieve each overload with qualified teachers who have room. ----
  const load = new Map(planned);
  const moves: SuggestedMove[] = [];
  const canTeach = (t: LoadTeacher, subjectId: string) => t.subjectIds.includes(subjectId);
  const overloaded = teachers
    .filter((t) => (load.get(t.id) ?? 0) > maxOf(t))
    // An approved overload is respected unless the load has grown past what was approved.
    .filter((t) => t.overloadApprovedUpTo === null || (load.get(t.id) ?? 0) > t.overloadApprovedUpTo)
    .sort((a, b) => (load.get(b.id) ?? 0) - maxOf(b) - ((load.get(a.id) ?? 0) - maxOf(a)));

  // Whole-level continuity: who already teaches a subject somewhere in a level.
  const teachesInLevel = new Set<string>();
  for (const l of lessons) if (l.teacherId) teachesInLevel.add(`${l.teacherId}:${l.classLevelId}:${l.subjectId}`);

  for (const t of overloaded) {
    // System-made assignments move first, then the biggest lessons, so fewer classes change.
    const theirs = lessons
      .filter((l) => l.teacherId === t.id && !l.viaClassTeacher)
      .sort((a, b) => (a.origin === b.origin ? b.periods - a.periods : a.origin === 'AUTO' ? -1 : 1));
    for (const lesson of theirs) {
      const excess = (load.get(t.id) ?? 0) - maxOf(t);
      if (excess <= 0) break;
      const candidates = teachers.filter(
        (c) => c.id !== t.id && canTeach(c, lesson.subjectId) && (load.get(c.id) ?? 0) + lesson.periods <= maxOf(c),
      );
      if (candidates.length === 0) continue;
      const score = (c: LoadTeacher) =>
        // Prefer: already teaches this subject in this level, under-used, then most room.
        (teachesInLevel.has(`${c.id}:${lesson.classLevelId}:${lesson.subjectId}`) ? -1000 : 0) +
        ((load.get(c.id) ?? 0) < minOf(c) ? -500 : 0) +
        (load.get(c.id) ?? 0) / maxOf(c);
      const to = candidates.sort((a, b) => score(a) - score(b))[0];
      moves.push({
        classArmId: lesson.classArmId,
        className: lesson.className,
        subjectId: lesson.subjectId,
        subjectName: lesson.subjectName,
        periods: lesson.periods,
        fromTeacherId: t.id,
        toTeacherId: to.id,
        overridesManual: lesson.origin === 'MANUAL',
      });
      load.set(t.id, (load.get(t.id) ?? 0) - lesson.periods);
      load.set(to.id, (load.get(to.id) ?? 0) + lesson.periods);
      teachesInLevel.add(`${to.id}:${lesson.classLevelId}:${lesson.subjectId}`);
    }
  }

  // ---- Staffing gaps: what moves can't fix. ----
  // After the moves, any overload left, plus lessons nobody teaches, is demand the current
  // staff can't absorb. Attribute it per subject and compare with qualified spare room.
  const subjectName = new Map(lessons.map((l) => [l.subjectId, l.subjectName]));
  const demand = new Map<string, { unstaffed: number; overload: number; teachers: Set<string> }>();
  const bucket = (s: string) => {
    if (!demand.has(s)) demand.set(s, { unstaffed: 0, overload: 0, teachers: new Set() });
    return demand.get(s)!;
  };
  for (const l of lessons) if (!l.teacherId) bucket(l.subjectId).unstaffed += l.periods;
  for (const t of overloaded) {
    let left = (load.get(t.id) ?? 0) - maxOf(t);
    if (left <= 0) continue;
    // Spread what's left over the subjects they still carry, biggest first.
    const carried = new Map<string, number>();
    for (const l of lessons) {
      if (l.teacherId !== t.id) continue;
      const moved = moves.some((m) => m.classArmId === l.classArmId && m.subjectId === l.subjectId);
      if (!moved) carried.set(l.subjectId, (carried.get(l.subjectId) ?? 0) + l.periods);
    }
    for (const [s, p] of [...carried].sort((a, b) => b[1] - a[1])) {
      if (left <= 0) break;
      const take = Math.min(left, p);
      bucket(s).overload += take;
      bucket(s).teachers.add(t.id);
      left -= take;
    }
  }

  // Spare room is shared: once a teacher's free lessons are counted towards one subject they
  // can't also cover another. Hand it out biggest need first.
  const spareLeft = new Map(teachers.map((t) => [t.id, Math.max(0, maxOf(t) - (load.get(t.id) ?? 0))]));
  const take = (ids: string[], want: number) => {
    let got = 0;
    for (const id of ids) {
      if (got >= want) break;
      const n = Math.min(spareLeft.get(id) ?? 0, want - got);
      if (n > 0) {
        spareLeft.set(id, (spareLeft.get(id) ?? 0) - n);
        got += n;
      }
    }
    return got;
  };
  const leastLoaded = (a: LoadTeacher, b: LoadTeacher) => (load.get(a.id) ?? 0) / maxOf(a) - (load.get(b.id) ?? 0) / maxOf(b);

  const gaps: StaffingGap[] = [];
  const needs = [...demand]
    .map(([subjectId, d]) => ({ subjectId, d, need: d.unstaffed + d.overload }))
    .filter((x) => x.need > 0)
    .sort((a, b) => b.need - a.need);
  for (const { subjectId, d, need } of needs) {
    // Qualified teachers with room absorb what they can (that's what Suggest/Rebalance would do).
    const qualified = teachers.filter((t) => canTeach(t, subjectId) && !d.teachers.has(t.id)).sort(leastLoaded).map((t) => t.id);
    const shortfall = need - take(qualified, need);
    if (shortfall <= 0) continue;
    // Could teachers with room cover it if they also taught this subject?
    const crossTrainIds = teachers
      .filter((t) => !canTeach(t, subjectId) && (spareLeft.get(t.id) ?? 0) > 0)
      .sort(leastLoaded)
      .map((t) => t.id);
    const free = crossTrainIds.reduce((n, id) => n + (spareLeft.get(id) ?? 0), 0);
    const crossTrain = free >= shortfall;
    const named = crossTrain ? crossTrainIds.slice(0, 3) : [];
    if (crossTrain) take(crossTrainIds, shortfall);
    gaps.push({
      subjectId,
      subjectName: subjectName.get(subjectId) ?? '',
      shortfall,
      unstaffed: d.unstaffed,
      overloadedTeacherIds: [...d.teachers],
      advice: crossTrain ? 'CROSS_TRAIN' : shortfall < policy.min ? 'PART_TIME' : 'HIRE',
      hires: Math.max(1, Math.ceil(shortfall / policy.max)),
      crossTrainIds: named,
    });
  }
  gaps.sort((a, b) => b.shortfall - a.shortfall);
  // Lessons a week only new staff can cover, and roughly how many full-time teachers that is.
  const uncovered = gaps.filter((g) => g.advice !== 'CROSS_TRAIN').reduce((n, g) => n + g.shortfall, 0);

  // ---- Per-teacher state (on the saved plan, before any suggested move). ----
  const timetabled = input.timetabled ?? null;
  const rows: TeacherLoad[] = teachers.map((t) => {
    const p = planned.get(t.id) ?? 0;
    const max = maxOf(t);
    const min = minOf(t);
    return {
      teacherId: t.id,
      planned: p,
      timetabled: timetabled ? timetabled.get(t.id) ?? 0 : null,
      min,
      max,
      state: stateFor(p, min, max, policy.nearFullPercent, t.overloadApprovedUpTo),
      excess: Math.max(0, p - max),
      room: Math.max(0, max - p),
    };
  });

  const count = (s: LoadState) => rows.filter((r) => r.state === s).length;
  return {
    policy,
    teachers: rows,
    moves,
    gaps,
    summary: {
      over: count('OVER'),
      overApproved: count('OVER_APPROVED'),
      nearFull: count('NEAR_FULL'),
      under: count('UNDER'),
      healthy: count('HEALTHY'),
      unstaffedLessons: lessons.filter((l) => !l.teacherId).reduce((n, l) => n + l.periods, 0),
      timetableDrift: timetabled ? rows.filter((r) => (r.timetabled ?? 0) > 0 && r.timetabled !== r.planned).length : 0,
      uncoveredLessons: uncovered,
      teachersNeeded: uncovered > 0 ? Math.ceil(uncovered / policy.max) : 0,
    },
  };
}
