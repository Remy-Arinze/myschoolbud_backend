import { analyzeTimetableGeneration, solveTimetable } from './timetable-curator.solver';
import type { CuratorSolveInput, CuratorSubject, CuratorTeacher } from './timetable-curator.types';

const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'] as const;

const SCHEDULE: CuratorSolveInput['schedule'] = [
  { startTime: '08:00', endTime: '08:15', type: 'ASSEMBLY' },
  { startTime: '08:15', endTime: '09:00', type: 'LESSON' },
  { startTime: '09:00', endTime: '09:45', type: 'LESSON' },
  { startTime: '09:45', endTime: '10:30', type: 'LESSON' },
  { startTime: '10:30', endTime: '11:00', type: 'BREAK' },
];

const classTeacher: CuratorTeacher = { id: 'ct-1', firstName: 'Ada', lastName: 'Okafor' };
const lightTeacher: CuratorTeacher = { id: 't-light', firstName: 'Bola', lastName: 'Ade', periodCount: 2 };
const heavyTeacher: CuratorTeacher = { id: 't-heavy', firstName: 'Chidi', lastName: 'Eze', periodCount: 20 };

const english: CuratorSubject = {
  id: 'eng',
  name: 'English Language',
  teachers: [lightTeacher, heavyTeacher],
};
const math: CuratorSubject = {
  id: 'math',
  name: 'Mathematics',
  teachers: [lightTeacher],
};
const french: CuratorSubject = { id: 'fr', name: 'French', teachers: [] };

function seededRandom(seed = 1): () => number {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

function baseInput(overrides: Partial<CuratorSolveInput> = {}): CuratorSolveInput {
  return {
    schoolType: 'SECONDARY',
    subjects: [english, math],
    existingPeriods: [],
    schedule: SCHEDULE,
    workingDays: [...DAYS],
    random: seededRandom(42),
    maxSameSubjectPerDay: 2,
    freePeriodsPerDay: 1,
    maxPeriodsPerTeacherPerDay: 6,
    ...overrides,
  };
}

describe('solveTimetable', () => {
  it('leaves Friday free after the school closes early', () => {
    const last = SCHEDULE.filter((p) => p.type === 'LESSON').at(-1)!;
    const schedule = SCHEDULE.map((p) =>
      p.startTime >= last.startTime ? { ...p, days: DAYS.filter((d) => d !== 'FRIDAY') } : p,
    );
    const periods = solveTimetable(baseInput({ schedule, freePeriodsPerDay: 0 }));
    expect(periods.some((p) => p.dayOfWeek === 'FRIDAY' && p.startTime === last.startTime)).toBe(false);
    expect(periods.some((p) => p.dayOfWeek === 'MONDAY' && p.startTime === last.startTime)).toBe(true);
  });

  it('never gives a subject more lessons than its plan', () => {
    const periods = solveTimetable(
      baseInput({ subjects: [{ ...english, maxPerWeek: 2 }, { ...math, maxPerWeek: 3 }], freePeriodsPerDay: 0 }),
    );
    expect(periods.filter((p) => p.subjectId === english.id)).toHaveLength(2);
    expect(periods.filter((p) => p.subjectId === math.id)).toHaveLength(3);
  });

  it('meets the plan when it fills the whole week, leaving no free periods', () => {
    const slots = SCHEDULE.filter((p) => p.type === 'LESSON').length * DAYS.length;
    const eng = Math.floor(slots / 2);
    for (let seed = 1; seed <= 5; seed++) {
      let x = seed;
      const random = () => ((x = (x * 9301 + 49297) % 233280) / 233280);
      const periods = solveTimetable(
        baseInput({
          subjects: [{ ...english, maxPerWeek: eng }, { ...math, maxPerWeek: slots - eng }],
          maxSameSubjectPerDay: 99,
          random,
        }),
      );
      expect(periods.filter((p) => p.subjectId === english.id)).toHaveLength(eng);
      expect(periods.filter((p) => p.subjectId === math.id)).toHaveLength(slots - eng);
    }
  });

  it('pins an option block to the times its sibling arms use', () => {
    const slot = SCHEDULE.filter((p) => p.type === 'LESSON')[2];
    const block = { id: 'block:b1', name: 'Block A', maxPerWeek: 2, blockTeacherIds: [] };
    const periods = solveTimetable(
      baseInput({
        subjects: [english, math, block],
        freePeriodsPerDay: 0,
        fixedPeriods: [{ dayOfWeek: 'TUESDAY', startTime: slot.startTime, endTime: slot.endTime, subjectId: 'block:b1', subjectName: 'Block A' }],
      }),
    );
    const placed = periods.filter((p) => p.subjectId === 'block:b1');
    expect(placed).toHaveLength(2);
    expect(placed.some((p) => p.dayOfWeek === 'TUESDAY' && p.startTime === slot.startTime)).toBe(true);
    expect(placed.every((p) => !p.teacherId && !p.hasTeacherWarning)).toBe(true);
  });

  it("keeps an option block off times when one of its teachers is busy", () => {
    const lessons = SCHEDULE.filter((p) => p.type === 'LESSON');
    const teacherBusy = DAYS.flatMap((d) =>
      lessons.slice(1).map((l) => ({ teacherId: 't-x', dayOfWeek: d, startTime: l.startTime, endTime: l.endTime })),
    );
    const block = { id: 'block:b1', name: 'Block A', maxPerWeek: 3, blockTeacherIds: ['t-x'] };
    const periods = solveTimetable(baseInput({ subjects: [english, math, block], freePeriodsPerDay: 0, teacherBusy }));
    const placed = periods.filter((p) => p.subjectId === 'block:b1');
    expect(placed.length).toBeGreaterThan(0);
    expect(placed.every((p) => p.startTime === lessons[0].startTime)).toBe(true);
  });

  it('assigns the class teacher on PRIMARY lesson slots', () => {
    const periods = solveTimetable(
      baseInput({
        schoolType: 'PRIMARY',
        primaryClassTeacher: classTeacher,
        subjects: [english, math],
      }),
    );
    const lessons = periods.filter((p) => p.type === 'LESSON' && p.subjectId);
    expect(lessons.length).toBeGreaterThan(0);
    expect(lessons.every((p) => p.teacherId === 'ct-1')).toBe(true);
    expect(periods.some((p) => p.type === 'ASSEMBLY')).toBe(true);
  });

  it('picks the least-loaded secondary teacher and warns when a subject has none', () => {
    const periods = solveTimetable(
      baseInput({
        subjects: [english, math, french],
        freePeriodsPerDay: 0,
      }),
    );
    const englishLessons = periods.filter((p) => p.subjectId === 'eng' && p.teacherId);
    const frenchLessons = periods.filter((p) => p.subjectId === 'fr');
    expect(englishLessons.length).toBeGreaterThan(0);
    expect(englishLessons.every((p) => p.teacherId === 't-light')).toBe(true);
    if (frenchLessons.length > 0) {
      expect(frenchLessons.some((p) => p.hasTeacherWarning)).toBe(true);
    }
  });

  it('does not overwrite existing subject assignments (fill-empty)', () => {
    const periods = solveTimetable(
      baseInput({
        existingPeriods: [
          {
            dayOfWeek: 'MONDAY',
            startTime: '08:15',
            endTime: '09:00',
            type: 'LESSON',
            subjectId: 'math',
            subjectName: 'Mathematics',
            teacherId: 't-light',
            teacherName: 'Bola Ade',
          },
        ],
      }),
    );
    const locked = periods.find(
      (p) => p.dayOfWeek === 'MONDAY' && p.startTime === '08:15' && p.endTime === '09:00',
    );
    expect(locked?.subjectId).toBe('math');
    expect(locked?.teacherId).toBe('t-light');
  });
});

describe('analyzeTimetableGeneration', () => {
  it('reports missing teachers', () => {
    const periods = solveTimetable(
      baseInput({
        subjects: [french],
        freePeriodsPerDay: 0,
      }),
    );
    const analysis = analyzeTimetableGeneration(periods, {
      requiresTeacherAssignment: true,
      subjects: [french],
    });
    expect(analysis.unassignedTeacher).toBeGreaterThan(0);
    expect(analysis.subjectsWithoutTeachers.some((s) => s.id === 'fr')).toBe(true);
    expect(analysis.warnings.length).toBeGreaterThan(0);
  });
});

describe('solveTimetable follows who teaches what', () => {
  it('gives every lesson of an assigned subject to the assigned teacher, not the least loaded', () => {
    const periods = solveTimetable(
      baseInput({ subjects: [{ ...english, assignedTeacher: heavyTeacher }, math] }),
    );
    const eng = periods.filter((p) => p.subjectId === 'eng');
    expect(eng.length).toBeGreaterThan(0);
    expect(new Set(eng.map((p) => p.teacherId))).toEqual(new Set(['t-heavy']));
  });

  it('uses a primary specialist over the class teacher for that subject only', () => {
    const periods = solveTimetable(
      baseInput({
        schoolType: 'PRIMARY',
        primaryClassTeacher: classTeacher,
        subjects: [{ ...french, assignedTeacher: lightTeacher }, math],
      }),
    );
    expect(new Set(periods.filter((p) => p.subjectId === 'fr').map((p) => p.teacherId))).toEqual(new Set(['t-light']));
    expect(new Set(periods.filter((p) => p.subjectId === 'math').map((p) => p.teacherId))).toEqual(new Set(['ct-1']));
  });

  it('warns rather than reassigns past the daily cap', () => {
    const periods = solveTimetable(
      baseInput({ subjects: [{ ...english, assignedTeacher: heavyTeacher }], maxPeriodsPerTeacherPerDay: 1, freePeriodsPerDay: 0, maxSameSubjectPerDay: 3 }),
    );
    const eng = periods.filter((p) => p.subjectId === 'eng');
    expect(eng.every((p) => p.teacherId === 't-heavy')).toBe(true);
    expect(eng.some((p) => p.hasTeacherWarning)).toBe(true);
  });
});

describe('solveTimetable keeps teachers out of two classes at once', () => {
  const allBusy = (teacherId: string) =>
    DAYS.flatMap((d) =>
      SCHEDULE.filter((p) => p.type === 'LESSON').map((p) => ({ teacherId, dayOfWeek: d, startTime: p.startTime, endTime: p.endTime })),
    );

  it('never uses a teacher at a time they teach elsewhere', () => {
    const busy = [{ teacherId: 't-light', dayOfWeek: 'MONDAY', startTime: '08:15', endTime: '09:00' }];
    for (let seed = 1; seed < 30; seed++) {
      const periods = solveTimetable(baseInput({ teacherBusy: busy, random: seededRandom(seed) }));
      const mon815 = periods.find((p) => p.dayOfWeek === 'MONDAY' && p.startTime === '08:15');
      expect(mon815?.teacherId).not.toBe('t-light');
    }
  });

  it('picks another subject when the only teacher of a subject is busy', () => {
    // Maths is only taught by t-light, who is busy all week; English has a free teacher
    const periods = solveTimetable(baseInput({ teacherBusy: allBusy('t-light') }));
    const lessons = periods.filter((p) => p.type === 'LESSON' && p.subjectId);
    expect(lessons.some((p) => p.subjectId === 'math')).toBe(false);
    expect(lessons.every((p) => p.teacherId !== 't-light')).toBe(true);
  });

  it('does not place an assigned subject when its teacher is busy', () => {
    const assigned = { ...math, assignedTeacher: lightTeacher };
    const periods = solveTimetable(baseInput({ subjects: [english, assigned], teacherBusy: allBusy('t-light') }));
    expect(periods.some((p) => p.subjectId === 'math')).toBe(false);
  });
});
