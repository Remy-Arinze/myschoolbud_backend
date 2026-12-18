import { cleanBands, quoteTerm, quoteYearUpfront } from './term-quote';
import { countryCode, defaultCurrency } from './country';

const BANDS = [
  { from: 501, discountPercent: 20 },
  { from: 1001, discountPercent: 35 },
];
const PRO = { pricePerStudent: 799, termMinimum: 40000, bands: BANDS, aiCreditsPerStudent: 40, minAiCredits: 3000 };
const CORE = { pricePerStudent: 399, termMinimum: 20000, bands: BANDS };

describe('quoteTerm', () => {
  // The worked examples in the pricing plan doc
  it('300 students on Pro: one band, no minimum', () => {
    const q = quoteTerm({ ...PRO, students: 300 });
    expect(q.total).toBe(239700);
    expect(q.bands).toHaveLength(1);
    expect(q.minimumApplied).toBe(false);
    expect(q.effectivePerStudent).toBe(799);
  });

  it('120 students on Core and on Pro', () => {
    expect(quoteTerm({ ...CORE, students: 120 }).total).toBe(47880);
    expect(quoteTerm({ ...PRO, students: 120 }).total).toBe(95880);
  });

  it('800 students on Pro: 500 at full price, 300 at 20% off', () => {
    const q = quoteTerm({ ...PRO, students: 800 });
    expect(q.bands.map((b) => [b.from, b.to, b.students, b.pricePerStudent])).toEqual([
      [1, 500, 500, 799],
      [501, 800, 300, 639.2],
    ]);
    expect(q.total).toBe(591260);
    expect(q.effectivePerStudent).toBe(739.08);
  });

  it('1,500 students on Pro: three bands', () => {
    const q = quoteTerm({ ...PRO, students: 1500 });
    expect(q.bands.map((b) => b.students)).toEqual([500, 500, 500]);
    expect(q.total).toBe(978775);
  });

  it('band edges: student 500 and 501', () => {
    expect(quoteTerm({ ...PRO, students: 500 }).total).toBe(399500);
    expect(quoteTerm({ ...PRO, students: 501 }).total).toBe(400139.2);
  });

  it('never jumps down when a student is added', () => {
    let last = 0;
    for (let n = 1; n <= 1200; n++) {
      const t = quoteTerm({ ...PRO, students: n }).total;
      expect(t).toBeGreaterThanOrEqual(last);
      last = t;
    }
  });

  it('applies the minimum to small schools', () => {
    const q = quoteTerm({ ...PRO, students: 30 });
    expect(q.subtotal).toBe(23970);
    expect(q.minimumApplied).toBe(true);
    expect(q.total).toBe(40000);
  });

  it('no students: nothing billed, no minimum, no AI credits', () => {
    const q = quoteTerm({ ...PRO, students: 0 });
    expect(q).toMatchObject({ total: 0, minimumApplied: false, aiCredits: 0, bands: [] });
  });

  it('AI credits: per student with a floor', () => {
    expect(quoteTerm({ ...PRO, students: 50 }).aiCredits).toBe(3000);
    expect(quoteTerm({ ...PRO, students: 300 }).aiCredits).toBe(12000);
    expect(quoteTerm({ ...CORE, students: 300 }).aiCredits).toBe(0);
  });

  it('works without bands', () => {
    expect(quoteTerm({ pricePerStudent: 799, students: 1000 }).total).toBe(799000);
  });
});

describe('quoteYearUpfront', () => {
  it('three terms with 15% off', () => {
    expect(quoteYearUpfront({ ...PRO, students: 300 })).toMatchObject({ fullYear: 719100, upfront: 611235 });
    expect(quoteYearUpfront({ ...PRO, students: 800 })).toMatchObject({ fullYear: 1773780, upfront: 1507713 });
  });
});

describe('cleanBands', () => {
  it('sorts, drops bad and duplicate bands', () => {
    expect(
      cleanBands([
        { from: 1001, discountPercent: 35 },
        { from: 1, discountPercent: 50 },
        { from: 501, discountPercent: 20 },
        { from: 501, discountPercent: 25 },
        { from: 700, discountPercent: 0 },
        { from: 800, discountPercent: 100 },
      ]),
    ).toEqual(BANDS);
    expect(cleanBands(null)).toEqual([]);
  });
});

describe('countryCode', () => {
  it('maps names and codes', () => {
    expect(countryCode('Nigeria')).toBe('NG');
    expect(countryCode(' ghana ')).toBe('GH');
    expect(countryCode('Côte d’Ivoire')).toBe('CI');
    expect(countryCode('ng')).toBe('NG');
  });
  it('falls back to Nigeria', () => {
    expect(countryCode(null)).toBe('NG');
    expect(countryCode('Atlantis')).toBe('NG');
    expect(countryCode('US')).toBe('NG');
  });
  it('knows default currencies', () => {
    expect(defaultCurrency('NG')).toBe('NGN');
    expect(defaultCurrency('GH')).toBe('GHS');
  });
});
