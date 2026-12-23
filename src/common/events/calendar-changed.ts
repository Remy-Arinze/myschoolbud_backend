/** Emitted when a term's dates, a session's dates or the school's holidays change (schemes of work re-date). */
export const CALENDAR_CHANGED_EVENT = 'school.calendar.changed';
export type CalendarChanged = { schoolId: string; termIds?: string[] };
