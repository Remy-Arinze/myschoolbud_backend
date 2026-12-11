import { teacherLoads } from './teaching-board.service';

describe('teacherLoads', () => {
  const armLevel = new Map([
    ['jss1a', 'jss1'],
    ['jss1b', 'jss1'],
    ['ss1a', 'ss1'],
  ]);
  const plan: Record<string, number> = { 'jss1:maths': 5, 'ss1:maths': 5, 'ss1:physics': 4 };
  const periodsFor = (level: string, subject: string) => plan[`${level}:${subject}`] ?? 0;

  it('adds the plan periods for every class a teacher holds, across levels and subjects', () => {
    const loads = teacherLoads(
      [
        { classArmId: 'jss1a', subjectId: 'maths', teacherId: 't1' },
        { classArmId: 'jss1b', subjectId: 'maths', teacherId: 't1' },
        { classArmId: 'ss1a', subjectId: 'physics', teacherId: 't1' },
        { classArmId: 'ss1a', subjectId: 'maths', teacherId: 't2' },
      ],
      armLevel,
      periodsFor,
    );
    expect(loads.get('t1')).toBe(14);
    expect(loads.get('t2')).toBe(5);
  });

  it('counts a subject missing from the plan as 0 and ignores unknown classes', () => {
    const loads = teacherLoads(
      [
        { classArmId: 'jss1a', subjectId: 'music', teacherId: 't1' },
        { classArmId: 'gone', subjectId: 'maths', teacherId: 't1' },
      ],
      armLevel,
      periodsFor,
    );
    expect(loads.get('t1')).toBe(0);
  });
});
