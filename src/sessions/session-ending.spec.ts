import { BadRequestException } from '@nestjs/common';
import { SessionStatus, TermStatus } from '@prisma/client';
import { SessionService } from './session.service';

/**
 * Finished terms are locked, so ending one gets an undo window; the holiday between terms belongs
 * to the session; and terms can't overlap.
 */
describe('SessionService ending terms and keeping them in order', () => {
  const school = { id: 'sch', name: 'Beulah' };

  function setup() {
    const prisma: any = {
      term: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]), update: jest.fn(async ({ data, where }: any) => ({ id: where.id, ...data })), count: jest.fn() },
      academicSession: { update: jest.fn(), findFirst: jest.fn() },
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
    jest.spyOn(service as any, 'toTermDto').mockImplementation(async (t: any) => t);
    return { service, prisma };
  }

  const running = { id: 't1', name: '1st Term', number: 1, status: TermStatus.ACTIVE, endingAt: null, academicSessionId: 'sess', academicSession: { schoolId: 'sch' } };

  it('with an undo window, the term keeps running and only gets an end time', async () => {
    const { service, prisma } = setup();
    prisma.term.findFirst.mockResolvedValue(running);
    const before = Date.now();
    const { term } = await service.endTerm('sch', 'SECONDARY', { undoHours: 24 });
    expect(prisma.term.update).toHaveBeenCalledTimes(1);
    const data = prisma.term.update.mock.calls[0][0].data;
    expect(data.status).toBeUndefined();
    expect(data.endingAt.getTime()).toBeGreaterThanOrEqual(before + 24 * 3_600_000);
    expect((term as any).endingAt).toBeInstanceOf(Date);
    expect(prisma.academicSession.update).not.toHaveBeenCalled();
  });

  it('refuses a second end while one is pending', async () => {
    const { service, prisma } = setup();
    prisma.term.findFirst.mockResolvedValue({ ...running, endingAt: new Date(Date.now() + 3_600_000) });
    await expect(service.endTerm('sch', 'SECONDARY', { undoHours: 24 })).rejects.toThrow('already set to end');
  });

  it('undo clears the pending end while there is time', async () => {
    const { service, prisma } = setup();
    prisma.term.findFirst.mockResolvedValue({ ...running, endingAt: new Date(Date.now() + 3_600_000) });
    await service.cancelTermEnding('sch', 't1');
    expect(prisma.term.update).toHaveBeenCalledWith({ where: { id: 't1' }, data: { endingAt: null } });
  });

  it('once the window passes, the term locks and the session stays open for the terms to come', async () => {
    const { service, prisma } = setup();
    prisma.term.findMany.mockResolvedValue([{ id: 't1', academicSessionId: 'sess' }]);
    prisma.term.count.mockResolvedValue(2); // 2nd and 3rd term still to come
    expect(await service.finalizeDueEndings('sch')).toBe(1);
    expect(prisma.term.update).toHaveBeenCalledWith({ where: { id: 't1' }, data: { status: TermStatus.COMPLETED, endingAt: null } });
    expect(prisma.term.count.mock.calls[0][0].where.status.in).toEqual([TermStatus.ACTIVE, TermStatus.DRAFT]);
    expect(prisma.academicSession.update).not.toHaveBeenCalled();
  });

  it('a term that locks before its planned end ends on the day it locked, never before it started', async () => {
    const { service, prisma } = setup();
    prisma.term.count.mockResolvedValue(1);
    prisma.term.findMany.mockResolvedValue([
      { id: 'early', academicSessionId: 'sess', startDate: new Date('2026-09-07'), endDate: new Date('2026-12-25'), endingAt: new Date('2026-12-22T12:00:00Z') },
      { id: 'late-night', academicSessionId: 'sess', startDate: new Date('2026-09-07'), endDate: new Date('2026-12-25'), endingAt: new Date('2026-12-22T23:30:00Z') },
      { id: 'never-began', academicSessionId: 'sess', startDate: new Date('2026-12-25'), endDate: new Date('2027-04-13'), endingAt: new Date('2026-12-22T12:00:00Z') },
      { id: 'on-time', academicSessionId: 'sess', startDate: new Date('2026-09-07'), endDate: new Date('2026-12-18'), endingAt: new Date('2026-12-19T09:00:00Z') },
    ]);
    await service.finalizeDueEndings('sch');
    const ends = Object.fromEntries(prisma.term.update.mock.calls.map((c: any) => [c[0].where.id, c[0].data.endDate?.toISOString().slice(0, 10)]));
    expect(ends).toEqual({ early: '2026-12-22', 'late-night': '2026-12-23', 'never-began': '2026-12-25', 'on-time': undefined });
  });

  it('the session completes after its last term', async () => {
    const { service, prisma } = setup();
    prisma.term.findMany.mockResolvedValue([{ id: 't3', academicSessionId: 'sess' }]);
    prisma.term.count.mockResolvedValue(0);
    await service.finalizeDueEndings('sch');
    expect(prisma.academicSession.update).toHaveBeenCalledWith({ where: { id: 'sess' }, data: { status: SessionStatus.COMPLETED } });
  });

  it('a term may not start on or before the previous one ends', async () => {
    const { service, prisma } = setup();
    prisma.term.findMany.mockResolvedValue([{ name: '1st Term', number: 1, startDate: new Date('2026-09-02'), endDate: new Date('2026-12-21') }]);
    await expect(
      (service as any).assertTermOrder('sess', 2, new Date('2026-12-21'), new Date('2027-04-11'), 't2'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      (service as any).assertTermOrder('sess', 2, new Date('2027-01-11'), new Date('2027-04-11'), 't2'),
    ).resolves.toBeUndefined();
  });
});
