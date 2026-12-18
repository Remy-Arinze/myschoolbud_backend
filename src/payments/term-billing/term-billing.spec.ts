import { buildBillingPeriods, CalendarTerm, remainingFraction, runningPeriod, nextPeriod, yearSlug } from './term-periods';
import { billMoney, flatTermEquivalent, trueUp, yearUpfront } from './term-bill-math';

const D = (s: string) => new Date(`${s}T00:00:00Z`);
const DAY = 86_400_000;

function term(p: Partial<CalendarTerm> & { number: number; start: string; end: string }): CalendarTerm {
  return {
    termId: `${p.schoolType ?? 'X'}-${p.number}-${p.sessionName ?? '2026/2027'}`,
    number: p.number,
    name: `${p.number} term`,
    startDate: D(p.start),
    endDate: D(p.end),
    status: p.status ?? 'DRAFT',
    sessionName: p.sessionName ?? '2026/2027',
    schoolType: p.schoolType === undefined ? 'PRIMARY' : p.schoolType,
  };
}

describe('billing periods', () => {
  it('groups Primary and Secondary terms of the same year and number into one bill', () => {
    const periods = buildBillingPeriods(
      [
        term({ number: 2, start: '2027-01-11', end: '2027-04-02', schoolType: 'PRIMARY' }),
        term({ number: 2, start: '2027-01-13', end: '2027-04-09', schoolType: 'SECONDARY', sessionName: '2026-2027' }),
        term({ number: 1, start: '2026-09-07', end: '2026-12-18', schoolType: 'PRIMARY' }),
      ],
      21 * DAY,
    );
    expect(periods.map((p) => p.periodKey)).toEqual(['2026-2027#T1', '2026-2027#T2']);
    const t2 = periods[1];
    expect(t2.sections.sort()).toEqual(['PRIMARY', 'SECONDARY']);
    // counted 21 days after the LAST section starts
    expect(t2.countDay.toISOString().slice(0, 10)).toBe('2027-02-03');
    expect(t2.end.toISOString().slice(0, 10)).toBe('2027-04-09');
    expect(t2.multiplier).toBe(1);
    expect(t2.label).toBe('2nd term, 2026/2027');
  });

  it('bills tertiary semesters on their own at 1.5×', () => {
    const periods = buildBillingPeriods(
      [
        term({ number: 1, start: '2026-09-07', end: '2027-01-20', schoolType: 'TERTIARY' }),
        term({ number: 1, start: '2026-09-07', end: '2026-12-18', schoolType: 'SECONDARY' }),
      ],
      0,
    );
    const sem = periods.find((p) => p.isSemester)!;
    expect(sem.periodKey).toBe('2026-2027#S1');
    expect(sem.multiplier).toBe(1.5);
    expect(sem.termsPerYear).toBe(2);
    expect(sem.label).toBe('1st semester, 2026/2027');
    expect(periods).toHaveLength(2);
  });

  it('keeps older untyped years as their own section', () => {
    const [p] = buildBillingPeriods([term({ number: 3, start: '2027-04-26', end: '2027-07-23', schoolType: null })], 0);
    expect(p.sections).toEqual([null]);
    expect(p.periodKey).toBe('2026-2027#T3');
  });

  it('reads year labels the same however they are written', () => {
    expect(yearSlug('2026/2027')).toBe('2026-2027');
    expect(yearSlug('2026 - 2027 Session')).toBe('2026-2027');
    expect(yearSlug('2026/27')).toBe('2026-2027');
  });

  it('finds the running and next period, and how much of a term is left', () => {
    const periods = buildBillingPeriods(
      [
        term({ number: 1, start: '2026-09-01', end: '2026-12-10' }),
        term({ number: 2, start: '2027-01-10', end: '2027-04-10' }),
      ],
      0,
    );
    expect(runningPeriod(periods, D('2026-10-01'))?.termNumber).toBe(1);
    expect(runningPeriod(periods, D('2026-12-20'))).toBeNull();
    expect(nextPeriod(periods, D('2026-12-20'))?.termNumber).toBe(2);
    expect(remainingFraction({ start: D('2027-01-10'), end: D('2027-04-10') }, D('2027-01-01'))).toBe(1);
    expect(remainingFraction({ start: D('2027-01-01'), end: D('2027-01-11') }, D('2027-01-06'))).toBe(0.5);
    expect(remainingFraction({ start: D('2027-01-01'), end: D('2027-01-11') }, D('2027-02-01'))).toBe(0);
  });

  it('prefers the term the school actually started over the old term\'s dates', () => {
    const periods = buildBillingPeriods(
      [
        term({ number: 1, start: '2026-09-01', end: '2026-12-21', status: 'COMPLETED' }),
        term({ number: 2, start: '2027-01-11', end: '2027-04-02', status: 'ACTIVE' }),
      ],
      0,
    );
    expect(runningPeriod(periods, D('2026-12-17'))?.termNumber).toBe(2);
  });

  it('never treats a finished term as running', () => {
    const periods = buildBillingPeriods([term({ number: 1, start: '2026-09-01', end: '2026-12-21', status: 'COMPLETED' })], 0);
    expect(runningPeriod(periods, D('2026-12-17'))).toBeNull();
  });

  it('treats a term started early as running', () => {
    const periods = buildBillingPeriods([term({ number: 2, start: '2027-01-11', end: '2027-04-02', status: 'ACTIVE' })], 0);
    expect(runningPeriod(periods, D('2026-12-20'))?.termNumber).toBe(2);
  });
});

describe('bill money', () => {
  it('prices a whole term, a semester and part of a term', () => {
    expect(billMoney({ termTotal: 239_700 }).amountDue).toBe(239_700);
    expect(billMoney({ termTotal: 239_700, multiplier: 1.5 }).amountDue).toBe(359_550);
    expect(billMoney({ termTotal: 100_000, fraction: 0.4321 }).amountDue).toBe(43_210);
  });

  it('caps the first term after leaving a monthly plan', () => {
    const m = billMoney({ termTotal: 239_700, cap: 199_996 });
    expect(m).toEqual({ subtotal: 239_700, discount: 39_704, amountDue: 199_996 });
    expect(billMoney({ termTotal: 100_000, cap: 199_996 }).discount).toBe(0);
    expect(flatTermEquivalent(49_999, false)).toBe(199_996);
    expect(flatTermEquivalent(499_990, true)).toBe(166_663.33);
  });

  it('takes 15% off the whole year', () => {
    // 300 Pro students: ₦239,700 a term → ₦611,235 for the year paid upfront (plan doc)
    expect(yearUpfront({ termTotal: 239_700, terms: 3 }).amountDue).toBe(611_235);
    expect(yearUpfront({ termTotal: 239_700, terms: 2 }).amountDue).toBe(407_490);
  });

  it('only bills a true-up when the count grew by more than 10%', () => {
    expect(trueUp({ students: 330, yearStudents: 300, totalNow: 263_670, totalAtYear: 239_700 })).toBeNull();
    const up = trueUp({ students: 340, yearStudents: 300, totalNow: 271_660, totalAtYear: 239_700 })!;
    expect(up.subtotal).toBe(31_960);
    expect(up.amountDue).toBe(27_166);
  });
});
