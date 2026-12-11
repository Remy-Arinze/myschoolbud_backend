import { analyzeTeachingLoad, type Lesson, type LoadTeacher } from './teaching-load';

const policy = { max: 30, min: 18, nearFullPercent: 90 };

function teacher(id: string, subjectIds: string[], extra: Partial<LoadTeacher> = {}): LoadTeacher {
  return { id, name: id, max: null, min: null, overloadApprovedUpTo: null, subjectIds, ...extra };
}

let n = 0;
function lesson(subjectId: string, periods: number, teacherId: string | null, extra: Partial<Lesson> = {}): Lesson {
  n++;
  return {
    classArmId: `arm${n}`,
    classLevelId: 'jss1',
    className: `JSS 1 ${n}`,
    subjectId,
    subjectName: subjectId,
    periods,
    teacherId,
    origin: 'MANUAL',
    viaClassTeacher: false,
    ...extra,
  };
}

describe('analyzeTeachingLoad', () => {
  it('rates teachers against the school range and their own', () => {
    const a = analyzeTeachingLoad({
      policy,
      teachers: [teacher('over', ['m']), teacher('near', ['m']), teacher('ok', ['m']), teacher('low', ['m']), teacher('vp', ['m'], { max: 12, min: 6 })],
      lessons: [
        ...Array.from({ length: 7 }, () => lesson('m', 5, 'over')), // 35
        ...Array.from({ length: 6 }, () => lesson('m', 5, 'near')), // 30 >= 27
        ...Array.from({ length: 4 }, () => lesson('m', 5, 'ok')), // 20
        lesson('m', 5, 'low'), // 5
        lesson('m', 10, 'vp'), // 10 of own 12: near full (>= 11)? no -> healthy
      ],
    });
    const state = Object.fromEntries(a.teachers.map((t) => [t.teacherId, t.state]));
    expect(state).toEqual({ over: 'OVER', near: 'NEAR_FULL', ok: 'HEALTHY', low: 'UNDER', vp: 'HEALTHY' });
    expect(a.teachers.find((t) => t.teacherId === 'over')!.excess).toBe(5);
  });

  it('relieves an overload with a qualified teacher who has room, moving system-made work first', () => {
    const manual = lesson('m', 5, 'ada');
    const auto = lesson('m', 5, 'ada', { origin: 'AUTO' });
    const a = analyzeTeachingLoad({
      policy,
      teachers: [teacher('ada', ['m']), teacher('tunde', ['m']), teacher('bola', ['p'])],
      lessons: [manual, auto, ...Array.from({ length: 5 }, () => lesson('m', 5, 'ada')), lesson('m', 5, 'tunde')],
    });
    expect(a.moves).toHaveLength(1);
    expect(a.moves[0]).toMatchObject({ classArmId: auto.classArmId, fromTeacherId: 'ada', toTeacherId: 'tunde', overridesManual: false });
    expect(a.gaps).toHaveLength(0);
  });

  it('leaves an approved overload alone until it grows past what was approved', () => {
    const lessons = Array.from({ length: 7 }, () => lesson('m', 5, 'ada'));
    const teachers = [teacher('ada', ['m'], { overloadApprovedUpTo: 35 }), teacher('tunde', ['m'])];
    const ok = analyzeTeachingLoad({ policy, teachers, lessons });
    expect(ok.teachers[0].state).toBe('OVER_APPROVED');
    expect(ok.moves).toHaveLength(0);

    const grown = analyzeTeachingLoad({ policy, teachers, lessons: [...lessons, lesson('m', 5, 'ada')] });
    expect(grown.teachers[0].state).toBe('OVER');
    expect(grown.moves.length).toBeGreaterThan(0);
  });

  it('advises hiring when nobody qualified has room, and cross-training when someone else does', () => {
    // Physics: Chidi carries 40, nobody else teaches Physics.
    const physics = Array.from({ length: 8 }, () => lesson('phy', 5, 'chidi'));
    const hire = analyzeTeachingLoad({
      policy,
      teachers: [teacher('chidi', ['phy']), teacher('busy', ['m'])],
      lessons: [...physics, ...Array.from({ length: 6 }, () => lesson('m', 5, 'busy'))],
    });
    expect(hire.gaps).toEqual([
      expect.objectContaining({ subjectId: 'phy', shortfall: 10, advice: 'PART_TIME', overloadedTeacherIds: ['chidi'] }),
    ]);

    const cross = analyzeTeachingLoad({
      policy,
      teachers: [teacher('chidi', ['phy']), teacher('free', ['m'])],
      lessons: [...physics, lesson('m', 5, 'free')],
    });
    expect(cross.gaps[0]).toMatchObject({ advice: 'CROSS_TRAIN', crossTrainIds: ['free'] });
  });

  it('counts unstaffed lessons as a gap only beyond the room qualified teachers have', () => {
    const coverable = analyzeTeachingLoad({
      policy,
      teachers: [teacher('t', ['m'])],
      lessons: [lesson('m', 5, null), lesson('m', 5, 't')],
    });
    expect(coverable.summary.unstaffedLessons).toBe(5);
    expect(coverable.gaps).toHaveLength(0);

    const short = analyzeTeachingLoad({
      policy,
      teachers: [teacher('t', ['m'])],
      lessons: [...Array.from({ length: 13 }, () => lesson('m', 5, null)), lesson('m', 5, 't')],
    });
    // 65 unstaffed, 25 room: 40 short -> two full-time hires at 30.
    expect(short.gaps[0]).toMatchObject({ shortfall: 40, advice: 'HIRE', hires: 2 });
  });

  it('shares spare room across subjects instead of offering it to each one', () => {
    // One free teacher with 25 lessons of room; two subjects each 20 short.
    const a = analyzeTeachingLoad({
      policy,
      teachers: [teacher('free', ['x'], {}), teacher('busy', ['x'])],
      lessons: [
        lesson('x', 5, 'free'),
        ...Array.from({ length: 6 }, () => lesson('x', 5, 'busy')),
        ...Array.from({ length: 4 }, () => lesson('a', 5, null)),
        ...Array.from({ length: 4 }, () => lesson('b', 5, null)),
      ],
    });
    const advice = a.gaps.map((g) => g.advice).sort();
    expect(advice).toEqual(['CROSS_TRAIN', 'HIRE']); // 20 short is above the 18 minimum: a full post
    expect(a.summary.uncoveredLessons).toBe(20);
    expect(a.summary.teachersNeeded).toBe(1);
  });

  it('flags timetable drift', () => {
    const a = analyzeTeachingLoad({
      policy,
      teachers: [teacher('t', ['m'])],
      lessons: [lesson('m', 5, 't')],
      timetabled: new Map([['t', 4]]),
    });
    expect(a.summary.timetableDrift).toBe(1);
  });
});
