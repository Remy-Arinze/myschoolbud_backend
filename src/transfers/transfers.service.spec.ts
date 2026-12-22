import { BadRequestException, ConflictException } from '@nestjs/common';
import { TransfersService } from './transfers.service';

// These tests are about this service, not the plan: treat the school as paid up
jest.mock('../subscriptions/plan-access', () => ({
  ...jest.requireActual('../subscriptions/plan-access'),
  planAccess: jest.fn().mockResolvedValue({ tier: 'PRO', phase: 'OK', ai: true, paidExtras: true, overFreeLimits: false, movedToFreeAt: null }),
  assertRoomForNewTerm: jest.fn().mockResolvedValue(undefined),
  assertRoomForStudents: jest.fn().mockResolvedValue(undefined),
  hasRoomForStudents: jest.fn().mockResolvedValue(true),
}));

function make(prismaOver: any = {}, policy: any = { transferPolicy: 'MANUAL', tacExpiryDays: 30 }) {
  const prisma: any = {
    school: { findUnique: jest.fn().mockResolvedValue({ name: 'Old School' }) },
    student: { findFirst: jest.fn() },
    transfer: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn().mockResolvedValue({ id: 't1' }), updateMany: jest.fn().mockResolvedValue({ count: 0 }), create: jest.fn() },
    enrollment: { findFirst: jest.fn().mockResolvedValue(null) },
    financePolicy: { findUnique: jest.fn().mockResolvedValue({ transferClearanceMode: 'OFF' }) },
    ...prismaOver,
  };
  const email: any = { sendTransferInitiationEmail: jest.fn().mockResolvedValue(undefined) };
  const notifications: any = { notifyUsers: jest.fn(), notifySchoolAdmins: jest.fn().mockResolvedValue(undefined) };
  const settings: any = { getAdmissionPolicy: jest.fn().mockResolvedValue(policy) };
  const service = new TransfersService(prisma, email, notifications, settings, {} as any);
  return { service, prisma, email };
}

const student = { id: 'cuid1', uid: 'OLD/2024/001', publicId: 'AG-OLD-X1', firstName: 'Ada', lastName: 'Obi', user: { id: 'u1', email: 'ada@x.com' }, guardians: [{ relationship: 'Mother', parent: { firstName: 'Ngozi', lastName: 'Obi', phone: '+2348030000000', email: 'mum@x.com' } }] };

describe('TransfersService', () => {
  it('never hands back an expired code: the lookup only matches unused, unexpired ones', async () => {
    const { service, prisma } = make();
    prisma.student.findFirst.mockResolvedValue(student);
    prisma.transfer.findFirst.mockResolvedValue(null);
    prisma.transfer.findUnique.mockResolvedValue(null); // the new code is unique
    prisma.transfer.create.mockResolvedValue({ id: 't2', tac: 'TAC-NEW' });
    await service.generateTac('s1', 'admin', { studentId: 'cuid1' } as any);
    const where = prisma.transfer.findFirst.mock.calls[0][0].where;
    expect(where.tacUsedAt).toBeNull();
    expect(where.OR).toEqual([{ tacExpiresAt: null }, { tacExpiresAt: { gt: expect.any(Date) } }]);
    expect(prisma.transfer.create).toHaveBeenCalled();
  });

  it('gives the student number, not the internal id, to share', async () => {
    const { service, prisma } = make();
    prisma.student.findFirst.mockResolvedValue(student);
    prisma.transfer.findFirst.mockResolvedValue({ id: 't1', tac: 'TAC-OLD', tacExpiresAt: null, kind: 'STANDARD' });
    const res = await service.generateTac('s1', 'admin', { studentId: 'cuid1' } as any);
    expect(res.studentId).toBe('OLD/2024/001');
  });

  it('sends the code to the student and the parent, and returns parent phones for WhatsApp', async () => {
    const { service, prisma, email } = make();
    prisma.student.findFirst.mockResolvedValue(student);
    prisma.transfer.findFirst.mockResolvedValue({ id: 't1', tac: 'TAC-OLD', tacExpiresAt: null, kind: 'STANDARD' });
    const res: any = await service.generateTac('s1', 'admin', { studentId: 'cuid1' } as any);
    await new Promise((r) => setImmediate(r));
    expect(email.sendTransferInitiationEmail.mock.calls.map((c: any[]) => c[0]).sort()).toEqual(['ada@x.com', 'mum@x.com']);
    expect(res.guardians[0]).toMatchObject({ phone: '+2348030000000', relationship: 'Mother' });
  });

  it.each(['cuid1', 'old/2024/001', 'AG-OLD-X1'])('accepts %s as the student on the code', async (typed) => {
    const { service, prisma } = make();
    prisma.transfer.findUnique.mockResolvedValue({
      id: 't1', tac: 'TAC-1', studentId: 'cuid1', fromSchoolId: 's1', toSchoolId: null, status: 'PENDING', tacUsedAt: null, tacExpiresAt: null,
      student, fromSchool: { id: 's1', name: 'Old' },
    });
    jest.spyOn(service, 'getStudentDataByTac').mockResolvedValue({ enrollment: { classLevel: 'JSS 1' } } as any);
    await expect(service.initiateTransfer('s2', { tac: 'tac-1', studentId: typed })).resolves.toMatchObject({ transferId: 't1' });
  });

  it('refuses a student who is already enrolled at the receiving school', async () => {
    const { service, prisma } = make();
    prisma.transfer.findUnique.mockResolvedValue({
      id: 't1', tac: 'TAC-1', studentId: 'cuid1', fromSchoolId: 's1', toSchoolId: null, status: 'PENDING', tacUsedAt: null, tacExpiresAt: null,
      student, fromSchool: { id: 's1', name: 'Old' },
    });
    prisma.enrollment.findFirst.mockResolvedValue({ id: 'e9' });
    await expect(service.initiateTransfer('s2', { tac: 'TAC-1', studentId: 'cuid1' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('declining hands the code back so another school can use it', async () => {
    const { service, prisma } = make();
    prisma.transfer.findUnique.mockResolvedValue({ id: 't1', toSchoolId: 's2', status: 'APPROVED', kind: 'STANDARD' });
    await service.rejectTransfer('s2', 't1', { reason: 'No space in JSS 2' });
    expect(prisma.transfer.update).toHaveBeenCalledWith({
      where: { id: 't1' },
      data: expect.objectContaining({ status: 'PENDING', toSchoolId: null, rejectionReason: 'No space in JSS 2' }),
    });
  });

  it('only completes a transfer that is waiting', async () => {
    const { service, prisma } = make();
    prisma.transfer.findUnique.mockResolvedValue({ id: 't1', toSchoolId: 's2', status: 'PENDING', tac: 'TAC-1', studentId: 'cuid1' });
    await expect(service.completeTransfer('s2', 't1', { targetClassLevel: 'JSS 2' })).rejects.toBeInstanceOf(BadRequestException);
  });
});
