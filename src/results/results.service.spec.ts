import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ResultsService, ArmContext } from './results.service';

const FUTURE = new Date(Date.now() + 30 * 86_400_000);

function ctx(over: Partial<ArmContext> = {}): ArmContext {
  const cols = [
    { key: 'ca', name: 'CA', weight: 40, gradeType: 'CA' as const },
    { key: 'ex', name: 'Exam', weight: 60, gradeType: 'EXAM' as const },
  ];
  return {
    schoolId: 's1',
    term: { id: 't1', name: '1st Term', academicSessionId: 'sess', sessionName: '2026/2027', endDate: FUTURE, nextTermBegins: null, resultsReleaseAt: null },
    arm: { id: 'arm', name: 'A', levelId: 'lvl', levelName: 'JSS 1', levelType: 'SECONDARY', classTeacherId: 'form', trackSubjectIds: [] },
    students: [
      { enrollmentId: 'e1', studentId: 'st1', userId: 'u1', name: 'Ada Obi', publicId: 'P1', gender: 'F' },
      { enrollmentId: 'e2', studentId: 'st2', userId: 'u2', name: 'Bayo Ade', publicId: 'P2', gender: 'M' },
    ],
    subjects: [{ id: 'math', name: 'Mathematics', teacherIds: ['mt'] }],
    subjectsByStudent: new Map([['e1', ['math']], ['e2', ['math']]]),
    columnsBySubject: new Map([['math', { columns: cols, fallback: false }]]),
    grades: [
      { id: 'g1', enrollmentId: 'e1', subjectId: 'math', assessmentName: 'CA', gradeType: 'CA', score: 30, maxScore: 40, assessmentId: null, teacherId: 'mt' },
      { id: 'g2', enrollmentId: 'e1', subjectId: 'math', assessmentName: 'Exam', gradeType: 'EXAM', score: 50, maxScore: 60, assessmentId: null, teacherId: 'mt' },
      { id: 'g3', enrollmentId: 'e2', subjectId: 'math', assessmentName: 'CA', gradeType: 'CA', score: 20, maxScore: 40, assessmentId: null, teacherId: 'mt' },
      { id: 'g4', enrollmentId: 'e2', subjectId: 'math', assessmentName: 'Exam', gradeType: 'EXAM', score: 30, maxScore: 60, assessmentId: null, teacherId: 'mt' },
    ],
    awaitingReview: [],
    unplacedAssessments: [],
    sheets: new Map(),
    classResult: null,
    reports: new Map(),
    attendance: new Map([['e1', { present: 50, marked: 55 }]]),
    grading: { scale: 'A1_F9', showPositions: true, principalBands: [{ min: 0, comment: 'Keep going' }], gradeLockDaysAfterTermEnd: 7, releaser: 'ADMIN' },
    ...over,
  };
}

function setup(c: ArmContext, role: 'TEACHER' | 'SCHOOL_ADMIN', teacherId = 'mt') {
  const prisma: any = {
    teacher: {
      findFirst: jest.fn().mockResolvedValue({ id: teacherId }),
      findUnique: jest.fn().mockResolvedValue({ firstName: 'Form', lastName: 'Teacher', userId: 'tu' }),
    },
    resultSheet: { upsert: jest.fn(), update: jest.fn() },
    classResult: { upsert: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    studentTermReport: { upsert: jest.fn((x) => x) },
    school: { findUnique: jest.fn().mockResolvedValue({ name: 'Harmony' }) },
    term: { findFirst: jest.fn().mockResolvedValue({ startDate: new Date('2027-01-08') }) },
    $transaction: jest.fn().mockResolvedValue([]),
  };
  const notifications: any = { notifyUsers: jest.fn().mockResolvedValue(undefined), notifySchoolAdmins: jest.fn().mockResolvedValue(undefined) };
  const service = new ResultsService(prisma, {} as any, notifications);
  jest.spyOn(service, 'loadArm').mockResolvedValue(c);
  const user: any = { id: 'user', role };
  return { service, prisma, notifications, user };
}

describe('results chain', () => {
  it('lets the subject teacher submit a complete sheet and tells the form teacher when it was the last', async () => {
    const { service, prisma, notifications, user } = setup(ctx(), 'TEACHER');
    await expect(service.submitSheet('s1', 't1', 'arm', 'math', user)).resolves.toMatchObject({ status: 'SUBMITTED', allSubjectsIn: true });
    expect(prisma.resultSheet.upsert).toHaveBeenCalled();
    expect(notifications.notifyUsers).toHaveBeenCalledWith(['tu'], expect.objectContaining({ subtitle: 'All scores in' }));
  });

  it('blocks submitting with a missing score', async () => {
    const c = ctx();
    c.grades = c.grades.filter((g) => g.id !== 'g4');
    const { service, user } = setup(c, 'TEACHER');
    await expect(service.submitSheet('s1', 't1', 'arm', 'math', user)).rejects.toThrow(/1 student is still missing/);
  });

  it('blocks submitting while online submissions wait for review', async () => {
    const { service, user } = setup(
      ctx({ awaitingReview: [{ assessmentId: 'a1', title: 'Quiz', subjectId: 'math', studentId: 'st1', columnKey: 'ca' }] }),
      'TEACHER',
    );
    await expect(service.submitSheet('s1', 't1', 'arm', 'math', user)).rejects.toThrow(/need.* your review/);
  });

  it("refuses a teacher who doesn't teach the subject", async () => {
    const { service, user } = setup(ctx(), 'TEACHER', 'someone-else');
    await expect(service.submitSheet('s1', 't1', 'arm', 'math', user)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses hand entry over a column fed by an online assessment', async () => {
    const c = ctx();
    c.grades[0] = { ...c.grades[0], assessmentId: 'a1', columnKey: 'ca', assessmentName: 'Quiz' };
    const { service, user } = setup(c, 'TEACHER');
    await expect(service.saveCell('s1', 't1', 'arm', 'math', { enrollmentId: 'e1', columnKey: 'ca', score: 10 }, user)).rejects.toThrow(/online assessment/);
  });

  it('refuses a score above the column', async () => {
    const c = ctx();
    c.grades = c.grades.filter((g) => g.id !== 'g1');
    const { service, user } = setup(c, 'TEACHER');
    await expect(service.saveCell('s1', 't1', 'arm', 'math', { enrollmentId: 'e1', columnKey: 'ca', score: 45 }, user)).rejects.toThrow(/out of 40/);
  });

  it('only checks a class once every sheet is in and comments are written', async () => {
    const { service, user } = setup(ctx(), 'TEACHER', 'form');
    await expect(service.markChecked('s1', 't1', 'arm', user)).rejects.toThrow(/not submitted: Mathematics/);
    const ready = ctx({
      sheets: new Map([['math', { status: 'SUBMITTED' as any, returnReason: null, submittedAt: new Date() }]]),
      reports: new Map([['e1', { formTeacherComment: 'Good', principalComment: null }], ['e2', { formTeacherComment: 'Fair', principalComment: null }]]),
    });
    const s2 = setup(ready, 'TEACHER', 'form');
    await expect(s2.service.markChecked('s1', 't1', 'arm', s2.user)).resolves.toEqual({ status: 'CHECKED' });
  });

  it('does not let a teacher release', async () => {
    const { service, user } = setup(ctx(), 'TEACHER', 'form');
    await expect(service.release('s1', 't1', 'arm', user)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('freezes each student into a snapshot at release and tells students', async () => {
    const c = ctx({
      sheets: new Map([['math', { status: 'SUBMITTED' as any, returnReason: null, submittedAt: new Date() }]]),
      classResult: { status: 'CHECKED' as any, checkedAt: new Date(), releasedAt: null, reopenReason: null },
      reports: new Map([['e1', { formTeacherComment: 'Good', principalComment: null }], ['e2', { formTeacherComment: 'Fair', principalComment: null }]]),
    });
    const { service, prisma, notifications, user } = setup(c, 'SCHOOL_ADMIN');
    await expect(service.release('s1', 't1', 'arm', user)).resolves.toMatchObject({ status: 'RELEASED', students: 2 });
    const snap = prisma.studentTermReport.upsert.mock.calls[0][0].create.snapshot;
    expect(snap).toMatchObject({
      className: 'JSS 1 A',
      average: 80,
      position: 1,
      classSize: 2,
      attendance: { present: 50, marked: 55 },
      formTeacherComment: 'Good',
      principalComment: 'Keep going',
      formTeacherName: 'Form Teacher',
    });
    expect(snap.subjects[0]).toMatchObject({ name: 'Mathematics', total: 80, grade: 'A1', position: 1, classAverage: 65, highest: 80, lowest: 50 });
    expect(snap.nextTermBegins).toBe(new Date('2027-01-08').toISOString());
    expect(notifications.notifyUsers).toHaveBeenCalledWith(['u1', 'u2'], expect.objectContaining({ role: 'STUDENT' }));
  });

  it('will not release with a sheet still open', async () => {
    const { service, user } = setup(ctx({ arm: { ...ctx().arm, classTeacherId: null } }), 'SCHOOL_ADMIN');
    await expect(service.release('s1', 't1', 'arm', user)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('needs a reason to return a sheet', async () => {
    const c = ctx({ sheets: new Map([['math', { status: 'SUBMITTED' as any, returnReason: null, submittedAt: new Date() }]]) });
    const { service, user } = setup(c, 'TEACHER', 'form');
    await expect(service.returnSheet('s1', 't1', 'arm', 'math', '  ', user)).rejects.toThrow(/what needs fixing/);
  });
});

describe('who releases', () => {
  const done = () =>
    ctx({
      sheets: new Map([['math', { status: 'SUBMITTED' as any, returnReason: null, submittedAt: new Date() }]]),
      reports: new Map([
        ['e1', { formTeacherComment: 'Good work', principalComment: null }],
        ['e2', { formTeacherComment: 'Keep at it', principalComment: null }],
      ]),
    });
  const formTeacherMode = (c: ArmContext) => ({ ...c, grading: { ...c.grading, releaser: 'FORM_TEACHER' as const } });

  it('stops the form teacher releasing when the school wants an admin to sign off', async () => {
    const { service, user } = setup(done(), 'TEACHER', 'form');
    await expect(service.release('s1', 't1', 'arm', user)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lets the form teacher release their own class, tells students and the admins', async () => {
    const { service, user, notifications } = setup(formTeacherMode(done()), 'TEACHER', 'form');
    await expect(service.release('s1', 't1', 'arm', user)).resolves.toMatchObject({ status: 'RELEASED', scheduled: false });
    expect(notifications.notifyUsers).toHaveBeenCalledWith(['u1', 'u2'], expect.objectContaining({ role: 'STUDENT' }));
    expect(notifications.notifySchoolAdmins).toHaveBeenCalledWith('s1', expect.objectContaining({ subtitle: 'Released by the form teacher' }));
  });

  it('still needs every comment before the form teacher releases', async () => {
    const c = formTeacherMode(done());
    c.reports = new Map([['e1', { formTeacherComment: 'Good work', principalComment: null }]]);
    const { service, user } = setup(c, 'TEACHER', 'form');
    await expect(service.release('s1', 't1', 'arm', user)).rejects.toThrow(/without a form teacher comment/);
  });

  it('keeps other teachers out even when form teachers release', async () => {
    const { service, user } = setup(formTeacherMode(done()), 'TEACHER', 'mt');
    await expect(service.release('s1', 't1', 'arm', user)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('has no check step when form teachers release', async () => {
    const { service, user } = setup(formTeacherMode(done()), 'TEACHER', 'form');
    await expect(service.markChecked('s1', 't1', 'arm', user)).rejects.toThrow(/Release it instead/);
  });

  it('holds a release until the term release date and tells nobody yet', async () => {
    const c = formTeacherMode(done());
    c.term = { ...c.term, resultsReleaseAt: FUTURE };
    const { service, user, notifications, prisma } = setup(c, 'TEACHER', 'form');
    await expect(service.release('s1', 't1', 'arm', user)).resolves.toMatchObject({ scheduled: true, visibleAt: FUTURE });
    expect(notifications.notifyUsers).not.toHaveBeenCalled();
    expect(prisma.classResult.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ releasedAt: FUTURE, studentsNotifiedAt: null }) }));
  });

  it('sends a re-release at once when students already saw the class', async () => {
    const c = done();
    c.term = { ...c.term, resultsReleaseAt: FUTURE };
    c.classResult = { status: 'CHECKED' as any, checkedAt: new Date(), releasedAt: new Date(), studentsNotifiedAt: new Date(), reopenReason: 'Fix maths' };
    const { service, user, notifications } = setup(c, 'SCHOOL_ADMIN');
    await expect(service.release('s1', 't1', 'arm', user)).resolves.toMatchObject({ scheduled: false });
    expect(notifications.notifyUsers).toHaveBeenCalled();
  });
});

describe('bulk score entry', () => {
  function withGrades(c: ArmContext) {
    const s = setup(c, 'TEACHER');
    s.prisma.grade = {
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({ id: 'x' }),
      createManyAndReturn: jest.fn(({ data }) =>
        Promise.resolve(data.map((d: any, i: number) => ({ id: `new${i}`, teacherId: d.teacherId, enrollmentId: d.enrollmentId, score: d.score, maxScore: d.maxScore, isAbsent: d.isAbsent, assessmentName: d.assessmentName, gradeType: d.gradeType }))),
      ),
    };
    return s;
  }

  it('writes new, changed and cleared cells together and keeps going past a bad one', async () => {
    const c = ctx();
    c.grades = c.grades.filter((g) => g.id !== 'g4'); // Bayo has no exam yet
    const { service, prisma, user } = withGrades(c);
    const res = await service.saveCells(
      's1', 't1', 'arm', 'math',
      [
        { enrollmentId: 'e2', columnKey: 'ex', score: 44 }, // new
        { enrollmentId: 'e1', columnKey: 'ca', score: 35 }, // changed
        { enrollmentId: 'e1', columnKey: 'ex', score: null }, // cleared
        { enrollmentId: 'e2', columnKey: 'ca', score: 99 }, // too high
        { enrollmentId: 'e2', columnKey: 'ca', score: 20 }, // later value for the same cell wins, and it is unchanged
      ],
      user,
    );
    expect(prisma.grade.createManyAndReturn).toHaveBeenCalledTimes(1);
    expect(prisma.grade.update).toHaveBeenCalledTimes(1);
    expect(prisma.grade.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['g2'] } } });
    expect(res.errors).toEqual([]);
    expect(res.saved).toBe(3);
    const bayo = res.sheet.rows.find((r) => r.enrollmentId === 'e2')!;
    expect(bayo.total).toBe(64);
  });

  it('reports cells it cannot save instead of failing the batch', async () => {
    const { service, prisma, user } = withGrades(ctx());
    const res = await service.saveCells('s1', 't1', 'arm', 'math', [
      { enrollmentId: 'e1', columnKey: 'ca', score: 41 },
      { enrollmentId: 'nobody', columnKey: 'ca', score: 10 },
      { enrollmentId: 'e2', columnKey: 'ex', score: 31 },
    ], user);
    expect(res.errors.map((e) => e.message)).toEqual(['CA is out of 40', "Doesn't take Mathematics in this class"]);
    expect(prisma.grade.update).toHaveBeenCalledTimes(1);
  });

  it('refuses a submitted sheet', async () => {
    const { service, user } = withGrades(ctx({ sheets: new Map([['math', { status: 'SUBMITTED' as any, returnReason: null, submittedAt: new Date() }]]) }));
    await expect(service.saveCells('s1', 't1', 'arm', 'math', [{ enrollmentId: 'e1', columnKey: 'ca', score: 1 }], user)).rejects.toThrow(/submitted/);
  });
});

describe('offline template', () => {
  it('round-trips: the downloaded file, filled in, lists exactly the changes', async () => {
    const c = ctx();
    c.grades = c.grades.filter((g) => g.enrollmentId === 'e1'); // Bayo has nothing yet
    const { service, user } = setup(c, 'TEACHER');
    const { buffer, filename } = await service.sheetTemplate('s1', 't1', 'arm', 'math', user);
    expect(filename).toBe('JSS-1-A-Mathematics-1st-Term.xlsx');

    const { Workbook } = await import('exceljs');
    const wb = new Workbook();
    await wb.xlsx.load(buffer as any);
    const ws = wb.worksheets[0];
    expect(ws.getCell('C6').value).toBe('Ada Obi');
    expect(ws.getCell('D6').value).toBe(30);
    ws.getCell('D7').value = 25; // Bayo CA
    ws.getCell('E7').value = 'abs'; // Bayo exam absent
    ws.getCell('D6').value = 33; // Ada CA changed
    ws.getCell('E6').value = null; // Ada exam left empty: never clears a saved score
    const filled = Buffer.from(await wb.xlsx.writeBuffer());

    const res = await service.readTemplate('s1', 't1', 'arm', 'math', { originalname: 'x.xlsx', buffer: filled }, user);
    expect(res.problems).toEqual([]);
    expect(res.changes.map((x) => `${x.name}|${x.column}|${x.before}->${x.after}`)).toEqual([
      'Ada Obi|CA|30->33',
      'Bayo Ade|CA|->25',
      'Bayo Ade|Exam|->ABS',
    ]);
  });

  it('refuses a template made for another sheet', async () => {
    const { service, user } = setup(ctx(), 'TEACHER');
    const { buffer } = await service.sheetTemplate('s1', 't1', 'arm', 'math', user);
    await expect(service.readTemplate('s1', 't1', 'other-arm', 'math', { originalname: 'x.xlsx', buffer }, user)).rejects.toThrow(/different class/);
  });

  it('reads a plain sheet matched by name, flagging unknown names and bad numbers', async () => {
    const { Workbook } = await import('exceljs');
    const wb = new Workbook();
    const ws = wb.addWorksheet('x');
    ws.addRow(['Name', 'CA', 'Exam']);
    ws.addRow(['bayo  ade', 18, 'twelve']);
    ws.addRow(['Zed Nobody', 10, 10]);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    const { service, user } = setup(ctx(), 'TEACHER');
    const res = await service.readTemplate('s1', 't1', 'arm', 'math', { originalname: 'x.xlsx', buffer }, user);
    expect(res.changes.map((x) => `${x.name}|${x.column}|${x.after}`)).toEqual(['Bayo Ade|CA|18']);
    expect(res.problems.map((p) => p.message)).toEqual(['Bayo Ade: "twelve" in Exam isn\'t a number', 'Zed Nobody: not on this sheet']);
  });
});
