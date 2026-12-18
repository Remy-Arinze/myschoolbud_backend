import { planAllocation, PlanInvoice } from './allocation-plan';

const bill = (id: string, lines: Array<[string, number, number?, boolean?, number?]>): PlanInvoice => {
  const ls = lines.map(([lid, amount, paid = 0, sb = false, share]) => ({
    id: lid,
    amountKobo: amount * 100,
    paidKobo: paid * 100,
    accepted: true,
    isSchoolbudLine: sb,
    shareKobo: share == null ? undefined : share * 100,
  }));
  return { id, balanceKobo: ls.reduce((a, l) => a + l.amountKobo - l.paidKobo, 0), lines: ls };
};

describe('planAllocation', () => {
  it('pays the Schoolbud line first, then the other fees in order', () => {
    const p = planAllocation([bill('a', [['tuition', 50_000], ['sb', 399, 0, true, 399]])], 10_000 * 100);
    expect(p.allocations).toEqual([
      { invoiceId: 'a', lineId: 'sb', kobo: 39_900 },
      { invoiceId: 'a', lineId: 'tuition', kobo: 960_100 },
    ]);
    expect(p.schoolbudShareKobo).toBe(39_900);
    expect(p.leftoverKobo).toBe(0);
  });

  it('a markup above our rate goes to the school: our share is capped at the rate', () => {
    const p = planAllocation([bill('a', [['sb', 1_000, 0, true, 399], ['tuition', 5_000]])], 700 * 100);
    expect(p.schoolbudShareKobo).toBe(39_900);
  });

  it('counts only the part of our share not already paid', () => {
    // 300 of a 1,000 line already paid (share 399): this payment brings Schoolbud the last 99
    const p = planAllocation([bill('a', [['sb', 1_000, 300, true, 399], ['tuition', 5_000]])], 2_000 * 100);
    expect(p.schoolbudShareKobo).toBe(9_900);
  });

  it('a small payment that does not reach the line in a later bill brings no share', () => {
    const p = planAllocation(
      [bill('first', [['t1', 1_000]]), bill('second', [['sb', 399, 0, true, 399], ['t2', 1_000]])],
      800 * 100,
    );
    expect(p.schoolbudShareKobo).toBe(0);
    expect(p.touchedInvoiceIds).toEqual(['first']);
  });

  it('skips declined optional lines and keeps the leftover as credit', () => {
    const b = bill('a', [['sb', 399, 0, true, 399], ['bus', 2_000], ['tuition', 1_000]]);
    b.lines[1].accepted = false;
    b.balanceKobo = (399 + 1_000) * 100;
    const p = planAllocation([b], 2_000 * 100);
    expect(p.allocations.map((a) => a.lineId)).toEqual(['sb', 'tuition']);
    expect(p.leftoverKobo).toBe(601 * 100);
  });

  it('never takes more than the bill balance (a discount reduced it)', () => {
    const b = bill('a', [['sb', 399, 0, true, 399], ['tuition', 10_000]]);
    b.balanceKobo = 300 * 100; // a waiver left only ₦300 owing
    const p = planAllocation([b], 5_000 * 100);
    expect(p.allocations).toEqual([{ invoiceId: 'a', lineId: 'sb', kobo: 30_000 }]);
    expect(p.schoolbudShareKobo).toBe(30_000);
  });

  it("keeps a late joiner's part apart: Schoolbud's for that student, not off the school's bill", () => {
    const b = bill('second', [['sb', 399, 0, true, 399], ['t', 1_000]]);
    b.lines[0].late = true;
    const p = planAllocation([bill('first', [['sb1', 399, 0, true, 399]]), b], 2_000 * 100);
    expect(p.schoolbudShareKobo).toBe(79_800);
    expect(p.schoolbudLateShareKobo).toBe(39_900);
  });
});

describe('planAllocation with a Bud line', () => {
  it('pays the Schoolbud line, then the Bud line, then the rest', () => {
    const plan = planAllocation(
      [
        {
          id: 'inv',
          balanceKobo: 1_039_900,
          lines: [
            { id: 'tuition', amountKobo: 1_000_000, paidKobo: 0, accepted: true, isSchoolbudLine: false },
            { id: 'bud', amountKobo: 40_000, paidKobo: 0, accepted: true, isSchoolbudLine: false, isBudLine: true },
            { id: 'sb', amountKobo: 39_900, paidKobo: 0, accepted: true, isSchoolbudLine: true, shareKobo: 39_900 },
          ],
        },
      ],
      60_000,
    );
    expect(plan.allocations.map((a) => [a.lineId, a.kobo])).toEqual([
      ['sb', 39_900],
      ['bud', 20_100],
    ]);
    expect(plan.schoolbudShareKobo).toBe(39_900);
    expect(plan.budShareKobo).toBe(20_100);
    expect(plan.budTakes).toEqual([{ lineId: 'bud', kobo: 20_100 }]);
  });
});
