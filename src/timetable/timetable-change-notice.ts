/**
 * Turns "this class's timetable before and after" into short, specific notices:
 * one per teacher (across every class that changed) and one per class for its students.
 * Pure: no database, so it is easy to test and cheap to run after a save.
 */

export type NoticeRow = {
  dayOfWeek: string;
  startTime: string;
  type?: string | null;
  subjectId?: string | null;
  courseId?: string | null;
  teacherId?: string | null;
};

export type ClassChange = {
  classId?: string | null;
  classArmId?: string | null;
  label: string;
  before: NoticeRow[];
  after: NoticeRow[];
};

/** Why the timetables changed: it decides how the notice reads. */
export type ChangeReason = 'edit' | 'retime' | 'copy' | 'fill';

export type TeacherNotice = { teacherId: string; title: string; body: string };
export type ClassNotice = { classId?: string | null; classArmId?: string | null; title: string; body: string };

const DAY: Record<string, string> = {
  MONDAY: 'Monday', TUESDAY: 'Tuesday', WEDNESDAY: 'Wednesday', THURSDAY: 'Thursday',
  FRIDAY: 'Friday', SATURDAY: 'Saturday', SUNDAY: 'Sunday',
};
const DAY_ORDER = Object.keys(DAY);
const SHOWN = 2;

type Lesson = { day: string; start: string; subject: string; teacher: string | null };

function lessonsOf(rows: NoticeRow[]): Map<string, Lesson> {
  const out = new Map<string, Lesson>();
  for (const r of rows) {
    const subject = r.subjectId || r.courseId;
    if ((r.type && r.type !== 'LESSON') || !subject) continue;
    out.set(`${r.dayOfWeek}|${r.startTime}`, {
      day: r.dayOfWeek, start: r.startTime, subject, teacher: r.teacherId || null,
    });
  }
  return out;
}

const bySlot = (a: { day: string; start: string }, b: { day: string; start: string }) =>
  DAY_ORDER.indexOf(a.day) - DAY_ORDER.indexOf(b.day) || a.start.localeCompare(b.start);

const when = (l: { day: string; start: string }) => `${DAY[l.day] ?? l.day} ${l.start}`;

function andMore(lines: string[], total: number): string {
  const extra = total - lines.length;
  return lines.join('. ') + (extra > 0 ? `. And ${extra} more change${extra === 1 ? '' : 's'}.` : '.');
}

function listLabels(labels: string[]): string {
  if (labels.length <= 3) return labels.join(', ');
  return `${labels.slice(0, 3).join(', ')} and ${labels.length - 3} more`;
}

export function buildTimetableNotices(
  changes: ClassChange[],
  name: (subjectOrCourseId: string) => string,
  reason: ChangeReason,
): { teachers: TeacherNotice[]; classes: ClassNotice[] } {
  const classes: ClassNotice[] = [];
  // teacherId -> what they gained and lost, across every class
  const gained = new Map<string, Array<Lesson & { label: string }>>();
  const lost = new Map<string, Array<Lesson & { label: string }>>();
  const retimedFor = new Map<string, Set<string>>();
  const push = (m: Map<string, Array<Lesson & { label: string }>>, id: string, l: Lesson, label: string) => {
    if (!m.has(id)) m.set(id, []);
    m.get(id)!.push({ ...l, label });
  };

  for (const c of changes) {
    const before = lessonsOf(c.before);
    const after = lessonsOf(c.after);

    if (reason === 'retime') {
      const moved = c.before.some((r) => !c.after.some((a) => a.dayOfWeek === r.dayOfWeek && a.startTime === r.startTime));
      if (!moved || after.size === 0) continue;
      classes.push({
        classId: c.classId, classArmId: c.classArmId,
        title: 'Lesson times changed',
        body: `${c.label}: the school day changed, so some lesson times did too. Your lessons are in the same order.`,
      });
      for (const l of after.values()) {
        if (!l.teacher) continue;
        if (!retimedFor.has(l.teacher)) retimedFor.set(l.teacher, new Set());
        retimedFor.get(l.teacher)!.add(c.label);
      }
      continue;
    }

    // Slots whose subject or teacher is different now
    const slots = [...new Set([...before.keys(), ...after.keys()])];
    const changed = slots
      .map((k) => ({ k, was: before.get(k), now: after.get(k) }))
      .filter(({ was, now }) => was?.subject !== now?.subject || was?.teacher !== now?.teacher)
      .sort((a, b) => bySlot((a.now ?? a.was)!, (b.now ?? b.was)!));
    if (changed.length === 0) continue;

    for (const { was, now } of changed) {
      if (was?.teacher && (was.teacher !== now?.teacher || was.subject !== now?.subject)) push(lost, was.teacher, was, c.label);
      if (now?.teacher && (now.teacher !== was?.teacher || now.subject !== was?.subject)) push(gained, now.teacher, now, c.label);
    }

    if (before.size === 0) {
      classes.push({
        classId: c.classId, classArmId: c.classArmId,
        title: 'Your timetable is ready',
        body: `${c.label} has ${after.size} lesson${after.size === 1 ? '' : 's'} a week. Open your timetable to see them.`,
      });
      continue;
    }
    const lines = changed.slice(0, SHOWN).map(({ was, now }) => {
      const at = when((now ?? was)!);
      if (!now) return `${at}: ${name(was!.subject)} is now a free period`;
      if (!was) return `${at}: ${name(now.subject)} added`;
      if (was.subject === now.subject) return `${at}: ${name(now.subject)} has a new teacher`;
      return `${at}: now ${name(now.subject)} (was ${name(was.subject)})`;
    });
    classes.push({
      classId: c.classId, classArmId: c.classArmId,
      title: `${c.label} timetable changed`,
      body: andMore(lines, changed.length),
    });
  }

  const teachers: TeacherNotice[] = [];
  for (const [teacherId, labels] of retimedFor) {
    teachers.push({
      teacherId,
      title: 'Lesson times changed',
      body: `The school day changed, so some lesson times did too in ${listLabels([...labels])}. Your lessons are in the same order.`,
    });
  }
  for (const teacherId of new Set([...gained.keys(), ...lost.keys()])) {
    const g = (gained.get(teacherId) ?? []).sort(bySlot);
    const l = (lost.get(teacherId) ?? []).sort(bySlot);
    const items = [
      ...g.map((x) => `New: ${when(x)} ${name(x.subject)}, ${x.label}`),
      ...l.map((x) => `No longer yours: ${when(x)} ${name(x.subject)}, ${x.label}`),
    ];
    const onlyNew = l.length === 0;
    const labels = [...new Set(g.map((x) => x.label))];
    teachers.push({
      teacherId,
      title: 'Your timetable changed',
      body:
        onlyNew && reason !== 'edit' && g.length > SHOWN
          ? `You have ${g.length} new lesson${g.length === 1 ? '' : 's'} in ${listLabels(labels)}. Open your timetable to see them.`
          : andMore(items.slice(0, SHOWN), items.length),
    });
  }
  return { teachers, classes };
}
