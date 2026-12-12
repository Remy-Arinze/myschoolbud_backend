import {
  calculateClassResults,
  fallbackColumns,
  ordinal,
  principalCommentFor,
  rank,
  DEFAULT_PRINCIPAL_BANDS,
  ResultColumn,
  ScoreRow,
} from './result-calculator';

const COLS: ResultColumn[] = [
  { key: 't1', name: '1st CA', weight: 20, gradeType: 'CA' },
  { key: 't2', name: '2nd CA', weight: 20, gradeType: 'CA' },
  { key: 't3', name: 'Exam', weight: 60, gradeType: 'EXAM' },
];
const s = (enrollmentId: string, subjectId: string, assessmentName: string, score: number, maxScore: number, extra: Partial<ScoreRow> = {}): ScoreRow => ({
  enrollmentId,
  subjectId,
  assessmentName,
  gradeType: assessmentName === 'Exam' ? 'EXAM' : 'CA',
  score,
  maxScore,
  ...extra,
});

/** A complete subject: both CAs at zero, so the total is the exam's share. */
const exam = (e: string, subj: string, score: number) => [s(e, subj, '1st CA', 0, 20), s(e, subj, '2nd CA', 0, 20), s(e, subj, 'Exam', score, 60)];

function run(scores: ScoreRow[], opts: { students?: string[]; subjects?: Record<string, string[]>; scale?: string } = {}) {
  const students = opts.students ?? ['a', 'b', 'c'];
  const subjectsByStudent = new Map(students.map((e) => [e, opts.subjects?.[e] ?? ['math', 'eng']]));
  const columnsBySubject = new Map([
    ['math', { columns: COLS, fallback: false }],
    ['eng', { columns: COLS, fallback: false }],
    ['lit', { columns: COLS, fallback: false }],
  ]);
  return calculateClassResults({ enrollmentIds: students, subjectsByStudent, columnsBySubject, scores, grading: { scale: opts.scale ?? 'A1_F9' } });
}

describe('result calculator', () => {
  it('scales a score to its column weight and totals out of 100', () => {
    const r = run([s('a', 'math', '1st CA', 15, 30), s('a', 'math', '2nd CA', 20, 20), s('a', 'math', 'Exam', 45, 60)]);
    const math = r.students[0].subjects.find((x) => x.subjectId === 'math')!;
    expect(math.cells.t1.value).toBe(10);
    expect(math.total).toBe(75);
    expect(math.grade).toBe('A1');
    expect(math.remark).toBe('Excellent');
    expect(math.complete).toBe(true);
  });

  it('flags a subject with an empty column as incomplete', () => {
    const r = run([s('a', 'math', '1st CA', 10, 20), s('a', 'math', 'Exam', 30, 60)]);
    const math = r.students[0].subjects[0];
    expect(math.complete).toBe(false);
    expect(math.cells.t2.value).toBeNull();
    expect(math.total).toBe(40);
    // No grade, place or share of the class figures until every column is in
    expect(math.grade).toBeNull();
    expect(math.position).toBeNull();
    expect(r.students[0].average).toBeNull();
    expect(r.stats[0].average).toBeNull();
  });

  it('counts an absent mark as zero but complete', () => {
    const r = run([s('a', 'math', '1st CA', 20, 20), s('a', 'math', '2nd CA', 20, 20), s('a', 'math', 'Exam', 0, 60, { isAbsent: true })]);
    const math = r.students[0].subjects[0];
    expect(math.complete).toBe(true);
    expect(math.cells.t3).toEqual({ value: 0, absent: true });
    expect(math.total).toBe(40);
  });

  it('shares places on equal totals and skips the next', () => {
    const r = run([
      ...exam('a', 'math', 60),
      ...exam('b', 'math', 30),
      ...exam('c', 'math', 30),
    ], { subjects: { a: ['math'], b: ['math'], c: ['math'] } });
    expect(r.students.map((x) => x.subjects[0].position)).toEqual([1, 2, 2]);
    expect(r.stats[0]).toMatchObject({ average: 40, highest: 60, lowest: 30, students: 3 });
  });

  it('averages only the subjects a student takes and ranks within those who take each', () => {
    const r = run(
      [...exam('a', 'math', 60), ...exam('a', 'lit', 30), ...exam('b', 'math', 45)],
      { students: ['a', 'b'], subjects: { a: ['math', 'lit'], b: ['math'] } },
    );
    const [a, b] = r.students;
    expect(a.average).toBe(45); // (60 + 30) / 2
    expect(b.average).toBe(45);
    expect([a.position, b.position]).toEqual([1, 1]);
    expect(r.stats.find((x) => x.subjectId === 'lit')!.students).toBe(1);
  });

  it('puts online assessment marks in the column the teacher linked, adding quizzes together', () => {
    const r = run([
      s('a', 'math', 'Algebra quiz', 8, 10, { columnKey: 't1' }),
      s('a', 'math', 'Geometry quiz', 4, 10, { columnKey: 't1' }),
    ]);
    expect(r.students[0].subjects[0].cells.t1.value).toBe(12); // 12/20 of 20
    expect(r.unmatched).toHaveLength(0);
  });

  it('leaves scores no column takes for the teacher to place', () => {
    const r = run([s('a', 'math', 'Mid-term test', 12, 20)]);
    expect(r.unmatched).toHaveLength(1);
    expect(r.students[0].subjects[0].total).toBeNull();
  });

  it('adds up several scores in a fallback column by type', () => {
    const cols = fallbackColumns({ scale: 'PERCENTAGE', caWeight: 40, examWeight: 60 });
    const r = calculateClassResults({
      enrollmentIds: ['a'],
      subjectsByStudent: new Map([['a', ['math']]]),
      columnsBySubject: new Map([['math', { columns: cols, fallback: true }]]),
      scores: [
        { enrollmentId: 'a', subjectId: 'math', assessmentName: 'CA1', gradeType: 'CA', score: 10, maxScore: 20 },
        { enrollmentId: 'a', subjectId: 'math', assessmentName: 'Assignment', gradeType: 'ASSIGNMENT', score: 20, maxScore: 20 },
        { enrollmentId: 'a', subjectId: 'math', assessmentName: 'Final', gradeType: 'EXAM', score: 50, maxScore: 100 },
      ],
      grading: { scale: 'PERCENTAGE' },
    });
    const math = r.students[0].subjects[0];
    expect(math.cells.CA.value).toBe(30); // 30/40 of 40
    expect(math.cells.EXAM.value).toBe(30);
    expect(math.total).toBe(60);
    expect(math.grade).toBe('B');
  });

  it('uses a school custom scale', () => {
    const r = calculateClassResults({
      enrollmentIds: ['a'],
      subjectsByStudent: new Map([['a', ['math']]]),
      columnsBySubject: new Map([['math', { columns: COLS, fallback: false }]]),
      scores: [s('a', 'math', '1st CA', 20, 20), s('a', 'math', '2nd CA', 20, 20), s('a', 'math', 'Exam', 50, 60)],
      grading: { scale: 'CUSTOM', customBands: [{ min: 0, grade: 'Developing', remark: 'Keep going' }, { min: 85, grade: 'Distinction', remark: 'Outstanding' }] },
    });
    expect(r.students[0].subjects[0]).toMatchObject({ total: 90, grade: 'Distinction' });
  });

  it('prints ordinals and shared places', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 103].map((n) => ordinal(n))).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '103rd']);
    expect(ordinal(2, true)).toBe('2nd=');
    const items = [{ v: 5 }, { v: 9 }, { v: 9 }, { v: 1 }];
    const ranked = rank(items, (x) => x.v);
    expect(items.map((x) => ranked.get(x))).toEqual([3, 1, 1, 4]);
  });

  it('picks the principal comment from the highest band reached', () => {
    expect(principalCommentFor(72.5, DEFAULT_PRINCIPAL_BANDS)).toMatch(/excellent/);
    expect(principalCommentFor(39, DEFAULT_PRINCIPAL_BANDS)).toMatch(/weak/);
    expect(principalCommentFor(null, DEFAULT_PRINCIPAL_BANDS)).toBeNull();
  });
});
