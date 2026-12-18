/**
 * Turns a school's calendars into billing terms (pricing plan phase 2). Pure: no database.
 *
 * Schoolbud keeps one school year per section (Primary, Secondary, Tertiary; or one untyped year
 * for older schools). Billing groups them:
 * - Primary, Secondary and untyped terms with the same year and number share ONE bill
 *   ("2026/2027, 2nd term"). It is counted when the last of those sections has been in its
 *   term for the count delay (21 days), so every section has settled.
 * - Tertiary semesters are their own bill, 2 a year, priced at 1.5× a term so a year costs the same.
 */

export type SectionType = 'PRIMARY' | 'SECONDARY' | 'TERTIARY' | null;

export interface CalendarTerm {
  termId: string;
  number: number;
  name: string;
  startDate: Date;
  endDate: Date;
  status: string;
  sessionName: string;
  schoolType: SectionType;
}

export interface BillingPeriod {
  periodKey: string;
  yearKey: string;
  yearLabel: string;
  termNumber: number;
  termsPerYear: number;
  isSemester: boolean;
  /** Price multiplier on a term's price: 1.5 for a semester */
  multiplier: number;
  label: string;
  /** Section types this bill counts; null = untyped (older schools) */
  sections: SectionType[];
  terms: CalendarTerm[];
  start: Date;
  end: Date;
  countDay: Date;
  /** Some term in the group is running or done (not only planned) */
  started: boolean;
}

export const SEMESTER_MULTIPLIER = 1.5;

/** "2026/2027", "2026-2027", "2026 / 27" → "2026-2027"; anything else → its words joined. */
export function yearSlug(name: string): string {
  const years = name.match(/\d{4}/g);
  if (years && years.length >= 2) return `${years[0]}-${years[1]}`;
  const short = name.match(/(\d{4})\s*[/-]\s*(\d{2})\b/);
  if (short) return `${short[1]}-${short[1].slice(0, 2)}${short[2]}`;
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'year';
}

const ORDINAL = ['', '1st', '2nd', '3rd', '4th'];

export function buildBillingPeriods(terms: CalendarTerm[], countDelayMs: number): BillingPeriod[] {
  const groups = new Map<string, CalendarTerm[]>();
  for (const t of terms) {
    const semester = t.schoolType === 'TERTIARY';
    const key = `${yearSlug(t.sessionName)}#${semester ? 'S' : 'T'}${t.number}`;
    const list = groups.get(key) ?? [];
    list.push(t);
    groups.set(key, list);
  }

  const periods: BillingPeriod[] = [];
  for (const [periodKey, list] of groups) {
    const isSemester = periodKey.includes('#S');
    const yearKey = periodKey.replace(/\d+$/, '');
    const start = new Date(Math.min(...list.map((t) => t.startDate.getTime())));
    const end = new Date(Math.max(...list.map((t) => t.endDate.getTime())));
    const lastStart = Math.max(...list.map((t) => t.startDate.getTime()));
    const number = list[0].number;
    const yearLabel = list[0].sessionName;
    periods.push({
      periodKey,
      yearKey,
      yearLabel,
      termNumber: number,
      termsPerYear: isSemester ? 2 : 3,
      isSemester,
      multiplier: isSemester ? SEMESTER_MULTIPLIER : 1,
      label: `${ORDINAL[number] ?? `${number}th`} ${isSemester ? 'semester' : 'term'}, ${yearLabel}`,
      sections: [...new Set(list.map((t) => t.schoolType))],
      terms: list,
      start,
      end,
      countDay: new Date(lastStart + countDelayMs),
      started: list.some((t) => t.status === 'ACTIVE' || t.status === 'COMPLETED'),
    });
  }
  return periods.sort((a, b) => a.start.getTime() - b.start.getTime() || a.periodKey.localeCompare(b.periodKey));
}

/**
 * The period the school is in on `now`. A term the school has actually started wins over the
 * dates (schools often start a term early, and the old one's dates can still run); a period whose
 * terms are all finished is never running. Then by dates. Earliest wins.
 */
export function runningPeriod(periods: BillingPeriod[], now: Date): BillingPeriod | null {
  const t = now.getTime();
  const active = periods.filter((p) => p.terms.some((x) => x.status === 'ACTIVE'));
  if (active.length) return active[active.length - 1];
  return (
    periods.find(
      (p) => p.start.getTime() <= t && t <= p.end.getTime() && !p.terms.every((x) => x.status === 'COMPLETED'),
    ) ?? null
  );
}

/** The next period that has not begun yet. */
export function nextPeriod(periods: BillingPeriod[], now: Date): BillingPeriod | null {
  return periods.find((p) => p.start.getTime() > now.getTime()) ?? null;
}

/** Share of a period still to come on `now`, 0–1, to 4 places. */
export function remainingFraction(p: { start: Date; end: Date }, now: Date): number {
  const total = p.end.getTime() - p.start.getTime();
  if (total <= 0) return 1;
  const left = p.end.getTime() - Math.max(now.getTime(), p.start.getTime());
  return Math.round(Math.min(1, Math.max(0, left / total)) * 10_000) / 10_000;
}
