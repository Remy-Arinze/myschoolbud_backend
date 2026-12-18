/**
 * The money of one term bill, in kobo internally. Pure.
 */
import { YEAR_DISCOUNT, TRUE_UP_THRESHOLD } from './term-billing.config';

const toKobo = (n: number) => Math.round(n * 100);
const fromKobo = (k: number) => k / 100;

export interface BillMoney {
  subtotal: number;
  discount: number;
  amountDue: number;
}

/**
 * termTotal: the plan's quote for the students (one term, bands and minimum applied).
 * multiplier: 1.5 for a semester. fraction: part of the term still to come (a mid-term start).
 * cap: the first term after leaving a monthly plan never costs more than the old plan did.
 */
export function billMoney(o: { termTotal: number; multiplier?: number; fraction?: number; cap?: number | null }): BillMoney {
  const subtotal = Math.round(toKobo(o.termTotal) * (o.multiplier ?? 1) * (o.fraction ?? 1));
  const cap = o.cap != null && o.cap >= 0 ? toKobo(o.cap) : null;
  const discount = cap !== null && subtotal > cap ? subtotal - cap : 0;
  return { subtotal: fromKobo(subtotal), discount: fromKobo(discount), amountDue: fromKobo(subtotal - discount) };
}

/** Whole year paid now: this term and the rest of the year at this count, 15% off. */
export function yearUpfront(o: { termTotal: number; multiplier?: number; terms: number }): BillMoney {
  const subtotal = Math.round(toKobo(o.termTotal) * (o.multiplier ?? 1) * o.terms);
  const discount = Math.round(subtotal * YEAR_DISCOUNT);
  return { subtotal: fromKobo(subtotal), discount: fromKobo(discount), amountDue: fromKobo(subtotal - discount) };
}

/**
 * A term already paid by a whole-year payment. Free when the count grew by 10% or less;
 * otherwise the extra students at the year's rate (the quote difference, 15% off).
 */
export function trueUp(o: {
  students: number;
  yearStudents: number;
  totalNow: number;
  totalAtYear: number;
  multiplier?: number;
}): BillMoney | null {
  if (o.students <= Math.floor(o.yearStudents * (1 + TRUE_UP_THRESHOLD))) return null;
  const extra = Math.max(0, toKobo(o.totalNow) - toKobo(o.totalAtYear));
  const subtotal = Math.round(extra * (o.multiplier ?? 1));
  const discount = Math.round(subtotal * YEAR_DISCOUNT);
  return { subtotal: fromKobo(subtotal), discount: fromKobo(discount), amountDue: fromKobo(subtotal - discount) };
}

/** What a month or year of a flat plan is worth for one term (a term ≈ 4 months). */
export function flatTermEquivalent(paid: number, yearly: boolean): number {
  return Math.round((yearly ? paid / 3 : paid * 4) * 100) / 100;
}
