import { BadRequestException } from '@nestjs/common';
import { SessionStatus, TermStatus } from '@prisma/client';
import { SessionService } from './session.service';

// These tests are about this service, not the plan: treat the school as paid up
jest.mock('../subscriptions/plan-access', () => ({
  ...jest.requireActual('../subscriptions/plan-access'),
  planAccess: jest.fn().mockResolvedValue({ tier: 'PRO', phase: 'OK', ai: true, paidExtras: true, overFreeLimits: false, movedToFreeAt: null }),
  assertRoomForNewTerm: jest.fn().mockResolvedValue(undefined),
  assertRoomForStudents: jest.fn().mockResolvedValue(undefined),
  hasRoomForStudents: jest.fn().mockResolvedValue(true),
}));

/**
 * Starting a session or term moves every student and copies the timetable. It used to do that
 * row by row (minutes on a remote database) and could stop halfway. These pin the new shape:
 * plan with a few reads, then write in one transaction with batched statements.
 */
describe('SessionService start (batched, all-or-nothing)', () => {
  const school = { id: 'sch', name: 'Beulah' };

  function setup() {
    const tx = {
      academicSession: { create: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
      term: { create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
      enrollment: { createMany: jest.fn(), updateMany: jest.fn() },
      timetablePeriod: { findMany: jest.fn().mockResolvedValue([]), createMany: jest.fn() },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const prisma: any = {
      term: { findUnique: jest.fn(), findFirst: jest.fn() },
      academicSession: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      enrollment: { findMany: jest.fn() },
      classLevel: { findMany: jest.fn(), update: jest.fn() },
      classArm: { findMany: jest.fn(), createMany: jest.fn().mockResolvedValue({ count: 0 }) },
      class: { findMany: jest.fn() },
      event: { findMany: jest.fn().mockResolvedValue([]), createMany: jest.fn() },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const service = new SessionService(
      prisma,
      { findById: jest.fn().mockResolvedValue(school) } as any,
      {} as any,
      { validateSchoolActive: jest.fn() } as any,
      {} as any,
      {} as any,
      { getWorkingDays: jest.fn().mockResolvedValue([]), getTimetablePolicy: jest.fn().mockResolvedValue({}) } as any,
    );
    // Notifications and DTO mapping are not what these tests are about
    jest.spyOn(service as any, 'sendSessionTermNotifications').mockImplementation(() => undefined);
    jest.spyOn(service as any, 'sendPromotionEmails').mockImplementation(() => undefined);
    jest.spyOn(service as any, 'toSessionDto').mockImplementation(async (s: any) => s);
    jest.spyOn(service as any, 'toTermDto').mockImplementation(async (t: any) => t);
    return { service, prisma, tx };
  }

  describe('NEW_TERM', () => {
    const session = {
      id: 'sess',
      name: '2026/2027',
      schoolId: 'sch',
      schoolType: 'SECONDARY',
      status: SessionStatus.ACTIVE,
      startDate: new Date('2026-09-07'),
      endDate: new Date('2027-07-23'),
    };
    const term2 = {
      id: 't2',
      name: '2nd Term',
      startDate: new Date('2027-01-05'),
      endDate: new Date('2027-04-02'),
      academicSession: session,
    };

    it('uses the dates the admin confirmed, and carries students over from the ended term', async () => {
      const { service, prisma, tx } = setup();
      prisma.term.findUnique.mockResolvedValue(term2);
      prisma.term.findFirst.mockResolvedValue({ id: 't1' }); // 1st term, already ended
      prisma.enrollment.findMany
        .mockResolvedValueOnce([
          { id: 'e1', studentId: 's1', termId: 't1', classId: null, classArmId: 'gold1', classLevel: 'JSS 1', academicYear: '2026/2027', debtBalance: 5, class: null },
          { id: 'e1b', studentId: 's1', termId: null, classId: null, classArmId: 'gold1', classLevel: 'JSS 1', academicYear: '2026/2027', debtBalance: 0, class: null },
          { id: 'e2', studentId: 's2', termId: 't1', classId: null, classArmId: 'blue1', classLevel: 'JSS 1', academicYear: '2026/2027', debtBalance: 0, class: null },
        ])
        .mockResolvedValueOnce([{ studentId: 's2' }]); // already in the new term
      tx.term.update.mockResolvedValue({ ...term2, status: TermStatus.ACTIVE });
      tx.timetablePeriod.findMany
        .mockResolvedValueOnce([
          { classId: null, classArmId: 'gold1', dayOfWeek: 'MONDAY', startTime: '08:00', endTime: '08:40', type: 'LESSON', subjectId: 'm', courseId: null, teacherId: 'tch', roomId: null },
          { classId: null, classArmId: 'gold1', dayOfWeek: 'MONDAY', startTime: '08:40', endTime: '09:20', type: 'LESSON', subjectId: 'e', courseId: null, teacherId: 'tch', roomId: null },
        ])
        .mockResolvedValueOnce([{ classId: null, classArmId: 'gold1', dayOfWeek: 'MONDAY', startTime: '08:40' }]);

      const res = await service.startNewTerm('sch', {
        type: 'NEW_TERM',
        termId: 't2',
        name: '',
        startDate: '2027-01-11',
        endDate: '2027-04-09',
      } as any);

      // one transaction for every write
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.term.update).toHaveBeenCalledWith({
        where: { id: 't2' },
        data: { status: TermStatus.ACTIVE, startDate: new Date('2027-01-11'), endDate: new Date('2027-04-09') },
      });
      // the previous term is looked up even though it was ended first
      expect(prisma.term.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: { in: [TermStatus.ACTIVE, TermStatus.COMPLETED] }, id: { not: 't2' } }),
        }),
      );
      // timetable: only the free slot is copied, in one insert
      expect(tx.timetablePeriod.createMany).toHaveBeenCalledTimes(1);
      expect(tx.timetablePeriod.createMany.mock.calls[0][0].data).toHaveLength(1);
      expect(tx.timetablePeriod.createMany.mock.calls[0][0].data[0]).toMatchObject({ startTime: '08:00', termId: 't2' });
      // students: s1 once (term-tied row wins, debt carried), s2 skipped
      expect(tx.enrollment.createMany).toHaveBeenCalledTimes(1);
      expect(tx.enrollment.createMany.mock.calls[0][0].data).toEqual([
        expect.objectContaining({ studentId: 's1', classArmId: 'gold1', debtBalance: 5, termId: 't2' }),
      ]);
      // last term's places become history, so nobody has two current enrollments (or is counted twice)
      expect(tx.enrollment.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['e1', 'e2', 'e1b'] } },
        data: { isActive: false },
      });
      expect(res.migratedCount).toBe(1);
    });

    it('refuses term dates outside the session, before writing anything', async () => {
      const { service, prisma } = setup();
      prisma.term.findUnique.mockResolvedValue(term2);
      await expect(
        service.startNewTerm('sch', { type: 'NEW_TERM', termId: 't2', name: '', startDate: '2027-01-11', endDate: '2027-08-01' } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('writes nothing if the transaction fails part-way', async () => {
      const { service, prisma, tx } = setup();
      prisma.term.findUnique.mockResolvedValue(term2);
      prisma.term.findFirst.mockResolvedValue(null);
      prisma.enrollment.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      prisma.$transaction.mockRejectedValue(new Error('db down'));
      await expect(
        service.startNewTerm('sch', { type: 'NEW_TERM', termId: 't2', name: '', startDate: '2027-01-05', endDate: '2027-04-02' } as any),
      ).rejects.toThrow('db down');
      expect(tx.term.update).not.toHaveBeenCalled();
    });
  });

  describe('NEW_SESSION promotion', () => {
    it('moves students up keeping their arm name, graduates the top level, in two statements', async () => {
      const { service, prisma, tx } = setup();
      prisma.academicSession.findFirst.mockResolvedValue(null); // no active, no duplicate name
      prisma.term.findFirst.mockResolvedValue({ id: 'old3' });
      const jss1 = { id: 'L1', name: 'JSS 1', level: 1, nextLevelId: 'L2' };
      const jss2 = { id: 'L2', name: 'JSS 2', level: 2, nextLevelId: null };
      prisma.classLevel.findMany.mockResolvedValue([jss1, jss2]);
      prisma.enrollment.findMany.mockResolvedValue([
        { id: 'a', studentId: 's1', termId: 'old3', classLevel: 'JSS 1', academicYear: '2025/2026', classArm: { name: 'Gold', classLevel: jss1 }, class: null, student: { firstName: 'Ada', lastName: 'O', user: { email: 'ada@x' } } },
        { id: 'b', studentId: 's2', termId: 'old3', classLevel: 'JSS 2', academicYear: '2025/2026', classArm: { name: 'Gold', classLevel: jss2 }, class: null, student: { firstName: 'Bo', lastName: 'K', user: null } },
      ]);
      prisma.classArm.findMany.mockResolvedValue([
        { id: 'blue2', name: 'Blue', classLevelId: 'L2', academicYear: '2026/2027' },
        { id: 'gold2', name: 'Gold', classLevelId: 'L2', academicYear: '2026/2027' },
        { id: 'oldgold2', name: 'Gold', classLevelId: 'L2', academicYear: '2025/2026' },
      ]);
      prisma.class.findMany.mockResolvedValue([]);
      tx.academicSession.create.mockResolvedValue({ id: 'new', name: '2026/2027' });
      tx.term.create.mockImplementation(async ({ data }: any) => ({ id: `n${data.number}`, ...data }));
      // Last year's arms map onto this year's; an arm with no successor leaves its lessons behind
      tx.$queryRaw.mockResolvedValue([{ old_id: 'oldgold1', new_id: 'gold1' }]);
      const lesson = { dayOfWeek: 'MONDAY', startTime: '08:00', endTime: '08:40', type: 'LESSON', subjectId: 'maths', courseId: null, teacherId: 't1', roomId: null, classId: null, optionBlockId: 'blk' };
      tx.timetablePeriod.findMany
        .mockResolvedValueOnce([{ ...lesson, classArmId: 'oldgold1' }, { ...lesson, classArmId: 'closedarm' }])
        .mockResolvedValueOnce([]);

      const res = await service.startNewTerm('sch', {
        type: 'NEW_SESSION',
        name: '2026/2027',
        startDate: '2026-09-07',
        endDate: '2027-07-23',
        schoolType: 'SECONDARY',
        carryOver: false,
      } as any);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.enrollment.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ studentId: 's1', classArmId: 'gold2', classLevel: 'JSS 2', academicYear: '2026/2027', termId: 'n1' })],
      });
      expect(tx.enrollment.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['a', 'b'] } },
        data: { isActive: false },
      });
      expect(res.migratedCount).toBe(2);
      // Who teaches what is copied onto the new year's arms, inside the same transaction
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      const sql = tx.$executeRaw.mock.calls[0];
      expect(sql[0].join('?')).toContain('INSERT INTO "ClassTeacher"');
      expect(sql.slice(1)).toEqual(expect.arrayContaining(['new', '2026/2027']));
      // The timetable carries from last year's final term onto the new arms, blocks kept
      expect(tx.timetablePeriod.findMany).toHaveBeenCalledWith({ where: { termId: 'old3' } });
      expect(tx.timetablePeriod.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ classArmId: 'gold1', termId: 'n1', teacherId: 't1', optionBlockId: 'blk' })],
      });
    });

    it('keeps repeaters in their class, in the new year', async () => {
      const { service, prisma, tx } = setup();
      prisma.academicSession.findFirst.mockResolvedValue(null);
      prisma.term.findFirst.mockResolvedValue({ id: 'old3' });
      const jss1 = { id: 'L1', name: 'JSS 1', level: 1, nextLevelId: 'L2' };
      const jss2 = { id: 'L2', name: 'JSS 2', level: 2, nextLevelId: null };
      prisma.classLevel.findMany.mockResolvedValue([jss1, jss2]);
      prisma.enrollment.findMany.mockResolvedValue([
        { id: 'a', studentId: 's1', termId: 'old3', classLevel: 'JSS 1', academicYear: '2025/2026', classArm: { name: 'Gold', classLevel: jss1 }, class: null, student: { firstName: 'Ada', lastName: 'O', user: { email: 'ada@x' } } },
      ]);
      prisma.classArm.findMany.mockResolvedValue([
        { id: 'gold1new', name: 'Gold', classLevelId: 'L1', academicYear: '2026/2027' },
        { id: 'gold2new', name: 'Gold', classLevelId: 'L2', academicYear: '2026/2027' },
      ]);
      prisma.class.findMany.mockResolvedValue([]);
      tx.academicSession.create.mockResolvedValue({ id: 'new', name: '2026/2027' });
      tx.term.create.mockImplementation(async ({ data }: any) => ({ id: `n${data.number}`, ...data }));

      await service.startNewTerm('sch', {
        type: 'NEW_SESSION', name: '2026/2027', startDate: '2026-09-07', endDate: '2027-07-23',
        schoolType: 'SECONDARY', carryOver: false, holdBack: ['s1'],
      } as any);

      expect(tx.enrollment.createMany.mock.calls[0][0].data).toEqual([
        expect.objectContaining({ studentId: 's1', classArmId: 'gold1new', classLevel: 'JSS 1' }),
      ]);
      expect((service as any).sendPromotionEmails).not.toHaveBeenCalled();
    });

    it('copies last year\'s arms into the new year before placing anyone', async () => {
      const { service, prisma } = setup();
      prisma.classArm.findMany.mockResolvedValue([
        { classLevelId: 'L1', name: 'Gold', capacity: 30, classTeacherId: 't1', academicYear: '2025/2026' },
        { classLevelId: 'L1', name: 'Blue', capacity: null, classTeacherId: null, academicYear: '2025/2026' },
        { classLevelId: 'L1', name: 'Gold', capacity: 30, classTeacherId: 't1', academicYear: '2026/2027' },
        { classLevelId: 'L1', name: 'Red', capacity: null, classTeacherId: null, academicYear: '2024/2025' },
      ]);
      await (service as any).rollArmsForward('sch', 'SECONDARY', '2026/2027');
      expect(prisma.classArm.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ classLevelId: 'L1', name: 'Blue', academicYear: '2026/2027' })],
        skipDuplicates: true,
      });
    });

    it('previews where every class goes, graduates included, without writing', async () => {
      const { service, prisma } = setup();
      prisma.term.findFirst.mockResolvedValue({ id: 'old3', name: '3rd Term' });
      const jss1 = { id: 'L1', name: 'JSS 1', level: 1, nextLevelId: null, type: 'SECONDARY' };
      const jss2 = { id: 'L2', name: 'JSS 2', level: 2, nextLevelId: null, type: 'SECONDARY' };
      prisma.classLevel.findMany.mockResolvedValue([jss1, jss2]);
      prisma.enrollment.findMany.mockResolvedValue([
        { id: 'a', studentId: 's1', termId: 'old3', classLevel: 'JSS 1', classArm: { name: 'Gold', classLevel: jss1 }, class: null, student: { firstName: 'Ada', lastName: 'O' } },
        { id: 'b', studentId: 's2', termId: 'old3', classLevel: 'JSS 2', classArm: { name: 'Gold', classLevel: jss2 }, class: null, student: { firstName: 'Bo', lastName: 'K' } },
      ]);
      prisma.classArm.findMany.mockResolvedValue([{ id: 'g2', name: 'Gold', classLevelId: 'L2', academicYear: '2025/2026' }]);
      prisma.class.findMany.mockResolvedValue([]);

      const res = await service.getPromotionPreview('sch', 'SECONDARY', '2026/2027');
      expect(res.total).toBe(2);
      expect(res.groups).toEqual([
        expect.objectContaining({ fromLevel: 'JSS 1', fromArm: 'Gold', toLevel: 'JSS 2', toArm: 'Gold', graduating: false }),
        expect.objectContaining({ fromLevel: 'JSS 2', graduating: true }),
      ]);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.classLevel.update).not.toHaveBeenCalled();
    });
  });
});
