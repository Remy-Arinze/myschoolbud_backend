/**
 * What a school pays for one term on a per-student plan.
 *
 * Volume bands work like tax bands: each band's discount applies only to the students inside
 * it, so adding one student never makes the bill jump. The term minimum is a floor on the
 * total. Money is worked in minor units (kobo) and returned in major units (naira), rounded
 * to the minor unit.
 *
 * The frontend mirrors this in `src/lib/pricing/termQuote.ts`; keep them in step.
 */

export interface VolumeBand {
  /** First student number this discount applies to, e.g. 501. */
  from: number;
  /** Percent off the per-student price for students in this band, e.g. 20. */
  discountPercent: number;
}

export interface TermQuoteInput {
  students: number;
  pricePerStudent: number;
  termMinimum?: number;
  bands?: VolumeBand[] | null;
  /** Per-student plans only: AI credits per student, and the floor. */
  aiCreditsPerStudent?: number;
  minAiCredits?: number;
}

export interface TermQuoteBand {
  from: number;
  /** Last student in this band (inclusive); null when the band is open-ended and unused. */
  to: number;
  students: number;
  discountPercent: number;
  pricePerStudent: number;
  amount: number;
}

export interface TermQuote {
  students: number;
  bands: TermQuoteBand[];
  /** Sum of the bands before the minimum. */
  subtotal: number;
  termMinimum: number;
  minimumApplied: boolean;
  total: number;
  /** total ÷ students, or 0 for no students. */
  effectivePerStudent: number;
  aiCredits: number;
}

export const YEARLY_UPFRONT_DISCOUNT_PERCENT = 15;
export const TERMS_PER_YEAR = 3;

const toMinor = (n: number) => Math.round(n * 100);
const toMajor = (minor: number) => Math.round(minor) / 100;

/** Bands sorted by `from`, dropping anything that would not apply (from ≤ 1, bad percents). */
export function cleanBands(bands: VolumeBand[] | null | undefined): VolumeBand[] {
  if (!Array.isArray(bands)) return [];
  return bands
    .filter(
      (b) =>
        b &&
        Number.isInteger(b.from) &&
        b.from > 1 &&
        Number.isFinite(b.discountPercent) &&
        b.discountPercent > 0 &&
        b.discountPercent < 100,
    )
    .sort((a, b) => a.from - b.from)
    .filter((b, i, all) => i === 0 || b.from !== all[i - 1].from);
}

export function quoteTerm(input: TermQuoteInput): TermQuote {
  const students = Math.max(0, Math.floor(input.students || 0));
  const priceMinor = toMinor(Math.max(0, input.pricePerStudent || 0));
  const minimumMinor = toMinor(Math.max(0, input.termMinimum || 0));
  const bands = cleanBands(input.bands);

  // Band edges: [1, b1.from), [b1.from, b2.from), …, [bn.from, ∞)
  const edges = [{ from: 1, discountPercent: 0 }, ...bands];
  const rows: TermQuoteBand[] = [];
  let subtotalMinor = 0;
  for (let i = 0; i < edges.length; i++) {
    const from = edges[i].from;
    const next = edges[i + 1]?.from;
    if (students < from) break;
    const to = next !== undefined ? Math.min(students, next - 1) : students;
    const count = to - from + 1;
    const unitMinor = (priceMinor * (100 - edges[i].discountPercent)) / 100;
    const amountMinor = Math.round(unitMinor * count);
    subtotalMinor += amountMinor;
    rows.push({
      from,
      to,
      students: count,
      discountPercent: edges[i].discountPercent,
      pricePerStudent: toMajor(unitMinor),
      amount: toMajor(amountMinor),
    });
  }

  // No students → nothing to bill; the minimum only applies to a school that has students.
  const minimumApplied = students > 0 && subtotalMinor < minimumMinor;
  const totalMinor = minimumApplied ? minimumMinor : subtotalMinor;
  const aiCredits = Math.max(
    Math.max(0, Math.floor(input.minAiCredits || 0)),
    Math.max(0, Math.floor(input.aiCreditsPerStudent || 0)) * students,
  );

  return {
    students,
    bands: rows,
    subtotal: toMajor(subtotalMinor),
    termMinimum: toMajor(minimumMinor),
    minimumApplied,
    total: toMajor(totalMinor),
    effectivePerStudent: students > 0 ? toMajor(Math.round(totalMinor / students)) : 0,
    aiCredits: students > 0 ? aiCredits : 0,
  };
}

/** Three terms at one count, paid upfront with the yearly discount. */
export function quoteYearUpfront(input: TermQuoteInput): { term: TermQuote; fullYear: number; upfront: number } {
  const term = quoteTerm(input);
  const fullYearMinor = toMinor(term.total) * TERMS_PER_YEAR;
  const upfrontMinor = Math.round((fullYearMinor * (100 - YEARLY_UPFRONT_DISCOUNT_PERCENT)) / 100);
  return { term, fullYear: toMajor(fullYearMinor), upfront: toMajor(upfrontMinor) };
}
