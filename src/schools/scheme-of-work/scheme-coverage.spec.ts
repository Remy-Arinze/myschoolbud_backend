import { lagosToday, schemeProgress } from './scheme-coverage';
import { summarise } from './scheme-coverage.service';

const wk = (n: number, start: string, end: string, type: string | null = 'Quiz') => ({
  id: `w${n}`,
  weekNumber: n,
  calendarStartDate: new Date(`${start}T00:00:00+01:00`),
  calendarEndDate: new Date(`${end}T00:00:00+01:00`),
  assessmentType: type,
  topic: `Topic ${n}`,
});
const weeks = [
  wk(1, '2027-01-04', '2027-01-10'),
  wk(2, '2027-01-11', '2027-01-17'),
  wk(3, '2027-01-18', '2027-01-24'),
  wk(4, '2027-01-25', '2027-01-31', 'CATCH_UP'),
];

describe('scheme progress', () => {
  it('counts a week as due only once its last day is over', () => {
    const p = schemeProgress(weeks, new Set(), lagosToday(new Date('2027-01-17T12:00:00+01:00')));
    expect(p.due).toBe(1);
    expect(p.now).toEqual({ weekNumber: 2, topic: 'Topic 2', catchUp: false, done: false });
  });

  it('says how far behind and where they stopped', () => {
    const p = schemeProgress(weeks, new Set(['w1']), lagosToday(new Date('2027-01-26T09:00:00+01:00')));
    expect(p).toMatchObject({ weeks: 3, due: 3, done: 1, behind: 2, firstMissing: { weekNumber: 2, topic: 'Topic 2' } });
    expect(p.now?.catchUp).toBe(true);
  });

  it('never makes catch-up weeks due', () => {
    const p = schemeProgress(weeks, new Set(['w1', 'w2', 'w3']), lagosToday(new Date('2027-02-10T09:00:00+01:00')));
    expect(p).toMatchObject({ due: 3, behind: 0, now: null });
  });

  it('works out Lagos midnight late at night UTC', () => {
    expect(lagosToday(new Date('2027-01-17T23:30:00Z')).toISOString()).toBe('2027-01-17T23:00:00.000Z');
  });

  it('summarises on track, behind and missing schemes', () => {
    const row = (behind: number | null, state = 'PUBLISHED') =>
      ({ scheme: { id: state === 'NONE' ? null : 's', state }, progress: behind === null ? null : { due: 4, done: 4 - behind, behind } }) as any;
    expect(summarise([row(0), row(1), row(3), row(null, 'NONE'), row(null, 'PREPARING')])).toMatchObject({
      classSubjects: 5, noScheme: 1, preparing: 1, onTrack: 1, behind: 2, farBehind: 1, weeksDue: 12, weeksDone: 8,
    });
  });
});
