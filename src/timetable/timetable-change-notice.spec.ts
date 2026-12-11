import { buildTimetableNotices, type NoticeRow } from './timetable-change-notice';

const NAMES: Record<string, string> = { maths: 'Mathematics', eng: 'English', bio: 'Biology' };
const name = (id: string) => NAMES[id] ?? id;
const lesson = (day: string, start: string, subjectId: string | null, teacherId: string | null = null): NoticeRow => ({
  dayOfWeek: day, startTime: start, type: 'LESSON', subjectId, teacherId,
});

describe('buildTimetableNotices', () => {
  it('says exactly what moved, for the class and for both teachers', () => {
    const { classes, teachers } = buildTimetableNotices(
      [{
        classArmId: 'a1', label: 'JSS 1 A',
        before: [lesson('MONDAY', '08:00', 'eng', 'ada'), lesson('TUESDAY', '09:00', 'bio', 'obi')],
        after: [lesson('MONDAY', '08:00', 'maths', 'chidi'), lesson('TUESDAY', '09:00', 'bio', 'obi')],
      }],
      name,
      'edit',
    );
    expect(classes).toEqual([
      { classId: undefined, classArmId: 'a1', title: 'JSS 1 A timetable changed', body: 'Monday 08:00: now Mathematics (was English).' },
    ]);
    const byId = Object.fromEntries(teachers.map((t) => [t.teacherId, t.body]));
    expect(byId.chidi).toBe('New: Monday 08:00 Mathematics, JSS 1 A.');
    expect(byId.ada).toBe('No longer yours: Monday 08:00 English, JSS 1 A.');
    expect(byId.obi).toBeUndefined(); // nothing changed for Obi
  });

  it('stays quiet when nothing a person would notice changed', () => {
    const rows = [lesson('MONDAY', '08:00', 'eng', 'ada')];
    const res = buildTimetableNotices([{ classArmId: 'a1', label: 'JSS 1 A', before: rows, after: [...rows] }], name, 'edit');
    expect(res).toEqual({ teachers: [], classes: [] });
  });

  it('sums up long lists instead of listing everything', () => {
    const after = ['08:00', '09:00', '10:00', '11:00'].map((t) => lesson('WEDNESDAY', t, 'maths', 'chidi'));
    const { classes, teachers } = buildTimetableNotices(
      [{ classArmId: 'a1', label: 'JSS 1 A', before: [lesson('MONDAY', '08:00', 'eng')], after }],
      name,
      'edit',
    );
    expect(classes[0].body).toMatch(/And 3 more changes\.$/);
    expect(teachers[0].body).toMatch(/And 2 more changes\.$/);
  });

  it('announces a brand-new timetable as ready, with one summary per teacher', () => {
    const after = ['08:00', '09:00', '10:00'].map((t) => lesson('MONDAY', t, 'maths', 'chidi'));
    const { classes, teachers } = buildTimetableNotices(
      [
        { classArmId: 'a1', label: 'JSS 1 A', before: [], after },
        { classArmId: 'a2', label: 'JSS 1 B', before: [], after: [lesson('FRIDAY', '08:00', 'maths', 'chidi')] },
      ],
      name,
      'fill',
    );
    expect(classes.map((c) => c.title)).toEqual(['Your timetable is ready', 'Your timetable is ready']);
    expect(classes[0].body).toBe('JSS 1 A has 3 lessons a week. Open your timetable to see them.');
    expect(teachers).toEqual([
      { teacherId: 'chidi', title: 'Your timetable changed', body: 'You have 4 new lessons in JSS 1 A, JSS 1 B. Open your timetable to see them.' },
    ]);
  });

  it('explains a new school day once, without listing every moved lesson', () => {
    const { classes, teachers } = buildTimetableNotices(
      [{
        classArmId: 'a1', label: 'JSS 1 A',
        before: [lesson('MONDAY', '08:15', 'eng', 'ada'), lesson('MONDAY', '09:00', 'maths', 'chidi')],
        after: [lesson('MONDAY', '07:45', 'eng', 'ada'), lesson('MONDAY', '08:30', 'maths', 'chidi')],
      }],
      name,
      'retime',
    );
    expect(classes).toHaveLength(1);
    expect(classes[0].title).toBe('Lesson times changed');
    expect(teachers.map((t) => t.teacherId).sort()).toEqual(['ada', 'chidi']);
    expect(teachers[0].body).toContain('in JSS 1 A');
  });

  it('tells a teacher when only the teacher on a lesson changed', () => {
    const { classes, teachers } = buildTimetableNotices(
      [{
        classArmId: 'a1', label: 'JSS 1 A',
        before: [lesson('MONDAY', '08:00', 'eng', 'ada')],
        after: [lesson('MONDAY', '08:00', 'eng', 'obi')],
      }],
      name,
      'edit',
    );
    expect(classes[0].body).toBe('Monday 08:00: English has a new teacher.');
    expect(teachers.map((t) => t.teacherId).sort()).toEqual(['ada', 'obi']);
  });
});
