import { realignPlan } from './scheme-dates.service';

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const wk = (id: string, n: number, start: string | null, type: string | null = null) => ({
  id, weekNumber: n, calendarStartDate: start ? d(start) : null, calendarEndDate: start ? d(start) : null, assessmentType: type, _count: { deliveries: 0 },
});
const range = (n: number, s: string) => ({ weekNumber: n, start: d(s), end: d(s) });
const END = d('2027-03-31');

describe('re-dating a scheme onto the term', () => {
  it('does nothing when the dates already match', () => {
    const p = realignPlan([wk('a', 1, '2027-01-04'), wk('b', 2, '2027-01-11')], [range(1, '2027-01-04'), range(2, '2027-01-11')], END);
    expect(p.nothingToDo).toBe(true);
  });

  it('slides teaching weeks past a new holiday week and drops a catch-up week to make room', () => {
    const weeks = [wk('a', 1, '2027-01-04'), wk('b', 2, '2027-01-11'), wk('c', 3, '2027-01-18', 'CATCH_UP')];
    // Week of the 11th became a holiday: only two teaching weeks left
    const p = realignPlan(weeks, [range(1, '2027-01-04'), range(2, '2027-01-18')], END);
    expect(p.updates.find((u) => u.id === 'b')).toMatchObject({ weekNumber: 2, start: d('2027-01-18') });
    expect(p.remove).toEqual(['c']);
    expect(p.create).toEqual([]);
  });

  it('adds catch-up weeks when the term gets longer', () => {
    const p = realignPlan([wk('a', 1, '2027-01-04')], [range(1, '2027-01-04'), range(2, '2027-01-11')], END);
    expect(p.create).toEqual([{ weekNumber: 2, start: d('2027-01-11'), end: d('2027-01-11') }]);
  });

  it('leaves teaching weeks that no longer fit undated, never deleted', () => {
    const p = realignPlan([wk('a', 1, '2027-01-04'), wk('b', 2, '2027-01-11')], [range(1, '2027-01-04')], END);
    expect(p.remove).toEqual([]);
    expect(p.updates.find((u) => u.id === 'b')).toMatchObject({ weekNumber: 2, start: null, end: null });
  });

  it('keeps teaching weeks in order even if a catch-up week sat between them', () => {
    const weeks = [wk('a', 1, '2027-01-04'), wk('x', 2, '2027-01-11', 'CATCH_UP'), wk('b', 3, '2027-01-18')];
    const p = realignPlan(weeks, [range(1, '2027-01-04'), range(2, '2027-01-11'), range(3, '2027-01-18')], END);
    expect(p.updates.map((u) => [u.id, u.weekNumber])).toEqual([['a', 1], ['b', 2], ['x', 3]]);
  });
});
