/**
 * Which days need a register. Dates are Lagos calendar days written as YYYY-MM-DD, which is also
 * how they are stored (Attendance.date is a plain date).
 */

const LAGOS_OFFSET_MS = 60 * 60_000; // West Africa Time, no daylight saving

/** Today's date in Lagos. */
export function lagosToday(now: Date = new Date()): string {
  return new Date(now.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

/** The hour of the day in Lagos (0-23). */
export function lagosHour(now: Date = new Date()): number {
  return new Date(now.getTime() + LAGOS_OFFSET_MS).getUTCHours();
}

/** A stored date (midnight UTC) or any Date, as the Lagos day it stands for. */
export function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** YYYY-MM-DD → the Date Prisma stores for that plain date. */
export function asDbDate(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

export function isValidDay(day: unknown): day is string {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`));
}

export function addDays(day: string, n: number): string {
  const d = asDbDate(day);
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
}

export type TermDays = {
  startDate: Date;
  endDate: Date;
  halfTermStart?: Date | null;
  halfTermEnd?: Date | null;
};

/** A holiday from the school calendar: whole days from start to end. */
export type Holiday = { startDate: Date; endDate: Date; title?: string };

export type DayCheck = { schoolDay: boolean; reason?: string };

/**
 * Is this a day the school is open? Monday to Friday inside the term, outside the half-term break
 * and the calendar's holidays. Stored term and holiday dates are compared as Lagos days.
 */
export function checkDay(day: string, term: TermDays | null, holidays: Holiday[]): DayCheck {
  if (!term) return { schoolDay: false, reason: 'No term covers this day' };
  const weekday = asDbDate(day).getUTCDay();
  if (weekday === 0 || weekday === 6) return { schoolDay: false, reason: 'Weekend' };
  if (day < lagosDay(term.startDate) || day > lagosDay(term.endDate)) return { schoolDay: false, reason: 'Outside the term' };
  if (term.halfTermStart && term.halfTermEnd && day >= lagosDay(term.halfTermStart) && day <= lagosDay(term.halfTermEnd)) {
    return { schoolDay: false, reason: 'Half-term break' };
  }
  const h = holidays.find((x) => day >= lagosDay(x.startDate) && day <= lagosDay(x.endDate));
  if (h) return { schoolDay: false, reason: h.title ? `Holiday: ${h.title}` : 'Holiday' };
  return { schoolDay: true };
}

/** Does the term run over this day (weekends and breaks included)? */
export function inTerm(day: string, term: TermDays): boolean {
  return day >= lagosDay(term.startDate) && day <= lagosDay(term.endDate);
}

/** Every school day of the term from its start up to `until` (inclusive), oldest first. */
export function schoolDaysUntil(term: TermDays, holidays: Holiday[], until: string): string[] {
  const out: string[] = [];
  const last = until < lagosDay(term.endDate) ? until : lagosDay(term.endDate);
  for (let d = lagosDay(term.startDate); d <= last; d = addDays(d, 1)) {
    if (checkDay(d, term, holidays).schoolDay) out.push(d);
  }
  return out;
}

/**
 * The Lagos day a stored instant falls on. Term and event dates are saved either as midnight UTC
 * (a plain date) or as a Lagos local time; adding the offset reads both as the intended day.
 */
function lagosDay(d: Date): string {
  return new Date(d.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}
