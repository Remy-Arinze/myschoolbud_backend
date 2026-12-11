import { templateCells, weeklyLoad } from './subject-plan.service';

describe('weeklyLoad', () => {
  it('counts compulsory subjects in full', () => {
    expect(weeklyLoad([{ kind: 'COMPULSORY', periods: 5 }, { kind: 'COMPULSORY', periods: 4 }])).toBe(9);
  });

  it('counts one trade, one faith subject and one language per student', () => {
    const cells = [
      { kind: 'TRADE' as const, periods: 3 },
      { kind: 'TRADE' as const, periods: 2 },
      { kind: 'FAITH' as const, periods: 2 },
      { kind: 'FAITH' as const, periods: 2 },
      { kind: 'LANGUAGE' as const, periods: 2 },
    ];
    expect(weeklyLoad(cells)).toBe(3 + 2 + 2);
  });

  it('counts only the electives a student takes, the longest first', () => {
    const electives = [4, 4, 4, 3, 3, 3, 3].map((periods) => ({ kind: 'ELECTIVE' as const, periods }));
    expect(weeklyLoad(electives)).toBe(12);
    expect(weeklyLoad(electives, 4)).toBe(15);
  });
});

describe('templateCells', () => {
  const subjects = [
    { id: 'eng', offerings: [{ stream: 'JUNIOR' as const, kind: 'COMPULSORY' as const, periods: 5 }, { stream: 'SENIOR' as const, kind: 'COMPULSORY' as const, periods: 5 }] },
    { id: 'phy', offerings: [{ stream: 'SENIOR' as const, kind: 'ELECTIVE' as const, periods: 4 }] },
    { id: 'custom', offerings: null },
  ];

  it('places library subjects where the template puts them', () => {
    expect(templateCells({ id: 'ss1', stream: 'SENIOR' }, subjects).map((c) => [c.subjectId, c.kind, c.periods])).toEqual([
      ['eng', 'COMPULSORY', 5],
      ['phy', 'ELECTIVE', 4],
    ]);
    expect(templateCells({ id: 'jss1', stream: 'JUNIOR' }, subjects).map((c) => c.subjectId)).toEqual(['eng']);
  });

  it('leaves custom subjects and unknown levels for the school to place', () => {
    expect(templateCells({ id: 'x', stream: null }, subjects)).toEqual([]);
    expect(templateCells({ id: 'ss1', stream: 'SENIOR' }, subjects).some((c) => c.subjectId === 'custom')).toBe(false);
  });
});
