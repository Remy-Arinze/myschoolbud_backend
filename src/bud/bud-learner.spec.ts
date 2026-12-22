import { ageOn, stageOf, packToText, BudContextPack } from './bud-context.service';

const NOW = new Date('2026-12-22T12:00:00Z');

function pack(learner: BudContextPack['learner']): BudContextPack {
  return {
    schoolName: 'Beulah High School',
    className: 'Primary 3 A',
    learner,
    today: [],
    nextDay: null,
    taught: [],
    dueSoon: [],
    scores: [],
    termLine: null,
    memory: null,
    history: [],
    schoolId: 's1',
  };
}

describe('Bud knows the learner age and stage', () => {
  it('counts whole years, and ignores a missing or impossible birth date', () => {
    expect(ageOn(new Date('2018-12-23'), NOW)).toBe(7);
    expect(ageOn(new Date('2018-12-22'), NOW)).toBe(8);
    expect(ageOn(null, NOW)).toBeNull();
    expect(ageOn(new Date('2026-01-01'), NOW)).toBeNull();
    expect(ageOn(new Date('1900-01-01'), NOW)).toBeNull();
  });

  it('reads the stage from the class level', () => {
    expect(stageOf({ type: 'PRIMARY', name: 'Primary 3' })).toBe('PRIMARY');
    expect(stageOf({ type: 'PRIMARY', name: 'Nursery 2' })).toBe('EARLY');
    expect(stageOf({ type: 'SECONDARY', name: 'JSS 1' })).toBe('JSS');
    expect(stageOf({ type: 'SECONDARY', name: 'SS 3' })).toBe('SS');
    expect(stageOf({ type: 'SECONDARY', name: 'SSS2' })).toBe('SS');
    expect(stageOf({ type: 'SECONDARY', name: 'JSS1' })).toBe('JSS');
    expect(stageOf({ name: 'Primary3' })).toBe('PRIMARY');
    expect(stageOf({ type: 'SECONDARY', name: 'Year 5', level: 5 })).toBe('SS');
    expect(stageOf({ type: 'SECONDARY', name: 'Year 2', level: 2 })).toBe('JSS');
    expect(stageOf({ type: 'TERTIARY', name: '100L' })).toBe('TERTIARY');
    expect(stageOf({ name: 'Primary 4' })).toBe('PRIMARY');
    expect(stageOf(null)).toBeNull();
  });

  it('tells the model how to pitch it for a primary pupil, and to watch closely for safety', () => {
    const text = packToText(pack({ age: 8, stage: 'PRIMARY' }));
    expect(text).toContain('Learner: 8 years old, primary stage.');
    expect(text).toContain('How to explain: Use short sentences');
    expect(text).toContain('This is a young child');
  });

  it('pitches senior secondary at exam depth, without the young-child safety line', () => {
    const text = packToText(pack({ age: 16, stage: 'SS' }));
    expect(text).toContain('WAEC/NECO');
    expect(text).not.toContain('young child');
  });

  it('says nothing about the learner when neither age nor stage is known', () => {
    expect(packToText(pack({ age: null, stage: null }))).not.toContain('Learner:');
  });
});
