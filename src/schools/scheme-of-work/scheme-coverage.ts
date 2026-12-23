/**
 * How far each class is through its scheme of work, worked out from the scheme's own dated weeks.
 * Shared by the school-wide coverage screen and a teacher's profile so both say the same thing.
 */

/** Delivery statuses that count as dealt with: taught, folded into another week, or skipped on purpose. */
export const HANDLED_DELIVERY = ['DELIVERED', 'COMBINED', 'SKIPPED'] as const;

/** Catch-up weeks are buffer at the end of term: nobody is behind for not teaching them. */
const CATCH_UP = 'CATCH_UP';

export type CoverageWeek = {
  id: string;
  weekNumber: number;
  calendarStartDate: Date | null;
  calendarEndDate: Date | null;
  assessmentType: string | null;
  topic: string;
};

/** Midnight today in Lagos, as a UTC instant: a week counts as over once its last day has passed. */
export function lagosToday(now = new Date()): Date {
  const day = new Date(now.getTime() + 3_600_000).toISOString().slice(0, 10);
  return new Date(`${day}T00:00:00+01:00`);
}

const endOfDay = (d: Date) => new Date(d.getTime() + 86_400_000 - 1);

/**
 * One class's progress through one scheme.
 * `due`: teaching weeks whose dates are over. `done`: weeks marked delivered, combined or skipped.
 * `behind`: due weeks not yet marked. `now`: the scheme week today falls in.
 */
export function schemeProgress(weeks: CoverageWeek[], handledWeekIds: Set<string>, today: Date) {
  const teaching = weeks.filter((w) => w.assessmentType !== CATCH_UP);
  const dueWeeks = teaching.filter((w) => w.calendarEndDate && endOfDay(w.calendarEndDate) < today);
  const behindWeeks = dueWeeks.filter((w) => !handledWeekIds.has(w.id));
  const now = weeks.find(
    (w) => w.calendarStartDate && w.calendarEndDate && w.calendarStartDate <= today && today <= endOfDay(w.calendarEndDate),
  );
  return {
    weeks: teaching.length,
    due: dueWeeks.length,
    done: teaching.filter((w) => handledWeekIds.has(w.id)).length,
    behind: behindWeeks.length,
    /** The oldest week still waiting, so the screen can say where they stopped */
    firstMissing: behindWeeks.length ? { weekNumber: behindWeeks[0].weekNumber, topic: behindWeeks[0].topic } : null,
    now: now
      ? { weekNumber: now.weekNumber, topic: now.topic, catchUp: now.assessmentType === CATCH_UP, done: handledWeekIds.has(now.id) }
      : null,
  };
}
