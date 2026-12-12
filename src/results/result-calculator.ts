/**
 * Term results, worked out in one place. The score sheet, the form teacher's view, the
 * school results page and the report card all call this, so their numbers never disagree.
 * Pure: no database, no clock.
 */

export interface ResultColumn {
  /** Stable key: the template id, or 'CA' / 'EXAM' for the fallback columns */
  key: string;
  /** What the teacher sees and what scores are matched on, e.g. "1st CA" */
  name: string;
  /** Marks this column carries in the subject's 100 */
  weight: number;
  gradeType: 'CA' | 'ASSIGNMENT' | 'EXAM';
}

export interface ScoreRow {
  enrollmentId: string;
  subjectId: string;
  assessmentName: string | null;
  gradeType: string;
  score: number;
  maxScore: number;
  isAbsent?: boolean;
  /** Set when the mark came from an online assessment the teacher linked to a column */
  columnKey?: string | null;
}

export interface GradeBand {
  min: number;
  grade: string;
  remark: string;
}

export interface GradingInput {
  scale: string; // PERCENTAGE | A1_F9 | CUSTOM
  customBands?: GradeBand[] | null;
  caWeight?: number;
  examWeight?: number;
}

export interface CellResult {
  /** Score counted toward the column's weight; null = nothing entered */
  value: number | null;
  absent: boolean;
}

export interface SubjectResult {
  subjectId: string;
  cells: Record<string, CellResult>;
  /** Out of 100; null when no column has a score */
  total: number | null;
  grade: string | null;
  remark: string | null;
  /** Every column has a score or an absent mark */
  complete: boolean;
  position: number | null;
}

export interface StudentResult {
  enrollmentId: string;
  subjects: SubjectResult[];
  average: number | null;
  position: number | null;
}

export interface SubjectStats {
  subjectId: string;
  average: number | null;
  highest: number | null;
  lowest: number | null;
  students: number;
}

export interface ClassResultData {
  students: StudentResult[];
  stats: SubjectStats[];
  classSize: number;
  /** Scores no column could take (free-text names from before templates), for the teacher to place */
  unmatched: ScoreRow[];
}

export const WAEC_BANDS: GradeBand[] = [
  { min: 75, grade: 'A1', remark: 'Excellent' },
  { min: 70, grade: 'B2', remark: 'Very good' },
  { min: 65, grade: 'B3', remark: 'Good' },
  { min: 60, grade: 'C4', remark: 'Credit' },
  { min: 55, grade: 'C5', remark: 'Credit' },
  { min: 50, grade: 'C6', remark: 'Credit' },
  { min: 45, grade: 'D7', remark: 'Pass' },
  { min: 40, grade: 'E8', remark: 'Pass' },
  { min: 0, grade: 'F9', remark: 'Fail' },
];

export const LETTER_BANDS: GradeBand[] = [
  { min: 70, grade: 'A', remark: 'Excellent' },
  { min: 60, grade: 'B', remark: 'Very good' },
  { min: 50, grade: 'C', remark: 'Good' },
  { min: 45, grade: 'D', remark: 'Fair' },
  { min: 40, grade: 'E', remark: 'Pass' },
  { min: 0, grade: 'F', remark: 'Fail' },
];

export function bandsFor(g: GradingInput): GradeBand[] {
  if (g.scale === 'A1_F9') return WAEC_BANDS;
  if (g.scale === 'CUSTOM' && g.customBands?.length) return [...g.customBands].sort((a, b) => b.min - a.min);
  return LETTER_BANDS;
}

export function gradeFor(total: number, bands: GradeBand[]): GradeBand {
  return bands.find((b) => total >= b.min) ?? bands[bands.length - 1];
}

/** The two columns used when a school has set up no assessment templates. */
export function fallbackColumns(g: GradingInput): ResultColumn[] {
  const ca = Number.isFinite(g.caWeight) ? Number(g.caWeight) : 40;
  const exam = Number.isFinite(g.examWeight) ? Number(g.examWeight) : 60;
  return [
    { key: 'CA', name: 'CA', weight: ca, gradeType: 'CA' },
    { key: 'EXAM', name: 'Exam', weight: exam, gradeType: 'EXAM' },
  ];
}

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Which column a score belongs to: its assessment name first; with the fallback columns
 * (one per type) its type decides. Several scores in one fallback column add up.
 */
function columnFor(row: ScoreRow, columns: ResultColumn[], fallback: boolean): ResultColumn | null {
  if (row.columnKey) return columns.find((c) => c.key === row.columnKey) ?? null;
  if (fallback) {
    const type = row.gradeType === 'EXAM' ? 'EXAM' : 'CA';
    return columns.find((c) => c.gradeType === type) ?? null;
  }
  const name = norm(row.assessmentName);
  return columns.find((c) => norm(c.name) === name) ?? null;
}

/** 1, 2, 2, 4: equal values share a place and the next place skips. Higher is better. */
export function rank<T>(items: T[], value: (t: T) => number | null): Map<T, number> {
  const scored = items.filter((t) => value(t) != null).sort((a, b) => value(b)! - value(a)!);
  const out = new Map<T, number>();
  scored.forEach((t, i) => {
    const prev = i > 0 ? scored[i - 1] : null;
    out.set(t, prev && round2(value(prev)!) === round2(value(t)!) ? out.get(prev)! : i + 1);
  });
  return out;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** "1st", "2nd", "3rd", "11th", "22nd"; shared places get "=". */
export function ordinal(n: number, shared = false): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${n}${suffix}${shared ? '=' : ''}`;
}

/**
 * A class arm's results for a term.
 * @param subjectsByStudent the subjects each student takes (option blocks and tracks differ)
 * @param columnsBySubject the columns for each subject (school templates, or the fallback)
 */
export function calculateClassResults(input: {
  enrollmentIds: string[];
  subjectsByStudent: Map<string, string[]>;
  columnsBySubject: Map<string, { columns: ResultColumn[]; fallback: boolean }>;
  scores: ScoreRow[];
  grading: GradingInput;
}): ClassResultData {
  const bands = bandsFor(input.grading);
  const unmatched: ScoreRow[] = [];
  // enrollment -> subject -> column key -> {sum, max, absent, any}
  const acc = new Map<string, Map<string, Map<string, { score: number; max: number; absent: boolean }>>>();

  for (const row of input.scores) {
    const cols = input.columnsBySubject.get(row.subjectId);
    if (!cols) continue;
    const col = columnFor(row, cols.columns, cols.fallback);
    if (!col) {
      unmatched.push(row);
      continue;
    }
    const bySubject = acc.get(row.enrollmentId) ?? new Map();
    acc.set(row.enrollmentId, bySubject);
    const byCol = bySubject.get(row.subjectId) ?? new Map();
    bySubject.set(row.subjectId, byCol);
    const cell = byCol.get(col.key) ?? { score: 0, max: 0, absent: false };
    if (row.isAbsent) cell.absent = true;
    else {
      cell.score += Number(row.score) || 0;
      cell.max += Number(row.maxScore) || 0;
    }
    byCol.set(col.key, cell);
  }

  const students: StudentResult[] = input.enrollmentIds.map((enrollmentId) => {
    const subjectIds = input.subjectsByStudent.get(enrollmentId) ?? [];
    const subjects: SubjectResult[] = subjectIds.map((subjectId) => {
      const cols = input.columnsBySubject.get(subjectId)?.columns ?? [];
      const byCol = acc.get(enrollmentId)?.get(subjectId);
      const cells: Record<string, CellResult> = {};
      let total = 0;
      let any = false;
      let complete = cols.length > 0;
      for (const col of cols) {
        const c = byCol?.get(col.key);
        if (!c || (!c.absent && c.max <= 0)) {
          cells[col.key] = { value: null, absent: false };
          complete = false;
          continue;
        }
        // Scaled to the column's weight; an absent mark counts zero but completes the cell
        const value = c.max > 0 ? round2((c.score / c.max) * col.weight) : 0;
        cells[col.key] = { value, absent: c.absent && c.max <= 0 };
        total += value;
        any = true;
      }
      const t = any ? round2(total) : null;
      // A running total shows while scores come in; the grade waits until every column is in
      const band = t != null && complete ? gradeFor(t, bands) : null;
      return { subjectId, cells, total: t, grade: band?.grade ?? null, remark: band?.remark ?? null, complete, position: null };
    });
    const totals = subjects.filter((s) => s.complete).map((s) => s.total).filter((t): t is number => t != null);
    const average = totals.length ? round2(totals.reduce((a, b) => a + b, 0) / totals.length) : null;
    return { enrollmentId, subjects, average, position: null };
  });

  // Positions: overall by average, per subject by total among those who take it
  const overall = rank(students, (s) => s.average);
  students.forEach((s) => (s.position = overall.get(s) ?? null));

  const allSubjects = [...new Set(students.flatMap((s) => s.subjects.map((x) => x.subjectId)))];
  const stats: SubjectStats[] = allSubjects.map((subjectId) => {
    const rows = students.flatMap((s) => s.subjects.filter((x) => x.subjectId === subjectId));
    const ranked = rank(rows, (r) => (r.complete ? r.total : null));
    rows.forEach((r) => (r.position = ranked.get(r) ?? null));
    const totals = rows.filter((r) => r.complete).map((r) => r.total).filter((t): t is number => t != null);
    return {
      subjectId,
      average: totals.length ? round2(totals.reduce((a, b) => a + b, 0) / totals.length) : null,
      highest: totals.length ? Math.max(...totals) : null,
      lowest: totals.length ? Math.min(...totals) : null,
      students: rows.length,
    };
  });

  return { students, stats, classSize: students.length, unmatched };
}

/** Whether a position is shared, for printing "2nd=". */
export function isSharedPosition(position: number | null, all: (number | null)[]): boolean {
  if (position == null) return false;
  return all.filter((p) => p === position).length > 1;
}

/** The principal's comment for an average, from the school's bands (highest band the average reaches). */
export function principalCommentFor(average: number | null, bands: { min: number; comment: string }[] | null | undefined): string | null {
  if (average == null || !bands?.length) return null;
  const hit = [...bands].sort((a, b) => b.min - a.min).find((b) => average >= b.min);
  return hit?.comment ?? null;
}

export const DEFAULT_PRINCIPAL_BANDS = [
  { min: 70, comment: 'An excellent result. Keep it up.' },
  { min: 60, comment: 'A very good result. Well done.' },
  { min: 50, comment: 'A good result, with room to do even better.' },
  { min: 40, comment: 'A fair result. More effort is needed next term.' },
  { min: 0, comment: 'A weak result. Let us work together to improve next term.' },
];
