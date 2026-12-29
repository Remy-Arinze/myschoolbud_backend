import { BadRequestException, ConflictException } from '@nestjs/common';
import { StudentAdmissionService } from './student-admission.service';

// These tests are about this service, not the plan: treat the school as paid up
jest.mock('../subscriptions/plan-access', () => ({
  ...jest.requireActual('../subscriptions/plan-access'),
  planAccess: jest.fn().mockResolvedValue({ tier: 'PRO', phase: 'OK', ai: true, paidExtras: true, overFreeLimits: false, movedToFreeAt: null }),
  assertRoomForNewTerm: jest.fn().mockResolvedValue(undefined),
  assertRoomForStudents: jest.fn().mockResolvedValue(undefined),
  hasRoomForStudents: jest.fn().mockResolvedValue(true),
}));

function make() {
  const prisma: any = {
    admissionApplication: {
      findUnique: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn(),
      count: jest.fn().mockResolvedValue(0), // spam limits: nothing recent
      create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'a1', ...data })),
    },
    user: { findUnique: jest.fn().mockResolvedValue(null) },
    school: { findUnique: jest.fn().mockResolvedValue({ name: 'Bright' }) },
  };
  const schools: any = { findById: jest.fn().mockResolvedValue({ id: 's1', name: 'Bright', registrationStatus: 'VERIFIED' }) };
  const settings: any = { getAdmissionPolicy: jest.fn().mockResolvedValue({ applicationsOpen: true, formFields: [] }) };
  const notify: any = { notifySchoolAdmins: jest.fn(), notifyUsers: jest.fn() };
  const email: any = { sendAdmissionDeclinedEmail: jest.fn().mockResolvedValue(undefined), sendApplicationReceivedEmail: jest.fn().mockResolvedValue(undefined), sendAdmissionAcceptedEmail: jest.fn().mockResolvedValue(undefined) };
  const service = new StudentAdmissionService(prisma, schools, {} as any, {} as any, {} as any, notify, settings, email);
  return { service, prisma, email };
}
const app = { id: 'a1', schoolId: 's1', status: 'PENDING', firstName: 'Ada', lastName: 'Obi', email: 'ada@x.com', parentEmail: 'mum@x.com', dateOfBirth: new Date('2014-01-01'), classArmId: null };

describe('StudentAdmissionService', () => {
  it('claims the application before admitting, and puts it back if admitting fails', async () => {
    const { service, prisma } = make();
    prisma.admissionApplication.findUnique.mockResolvedValue(app);
    jest.spyOn(service, 'addStudent').mockRejectedValue(new BadRequestException('JSS 1A is full'));
    await expect(service.approveApplication('s1', 'a1', { classArmId: 'arm1' }, 'admin')).rejects.toThrow('JSS 1A is full');
    expect(prisma.admissionApplication.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'a1', status: 'PENDING' }) }));
    expect(prisma.admissionApplication.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'PENDING' }) }));
  });

  it('lets the arm decide the year when one is chosen', async () => {
    const { service, prisma } = make();
    prisma.admissionApplication.findUnique.mockResolvedValue(app);
    const add = jest.spyOn(service, 'addStudent').mockResolvedValue({ id: 'st1' } as any);
    await service.approveApplication('s1', 'a1', { classArmId: 'arm1', academicYear: '2019/2020' }, 'admin');
    expect(add.mock.calls[0][1].academicYear).toBeUndefined();
  });

  it('will not admit the same application twice', async () => {
    const { service, prisma } = make();
    prisma.admissionApplication.findUnique.mockResolvedValue(app);
    prisma.admissionApplication.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.approveApplication('s1', 'a1', {}, 'admin')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('emails the applicant and parent when declined, and only declines waiting ones', async () => {
    const { service, prisma, email } = make();
    prisma.admissionApplication.findUnique.mockResolvedValue(app);
    await service.rejectApplication('s1', 'a1', 'Class is full', 'admin');
    expect(email.sendAdmissionDeclinedEmail).toHaveBeenCalledTimes(2);
    prisma.admissionApplication.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.rejectApplication('s1', 'a1', 'again', 'admin')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('takes an application with only a parent email, and needs at least one contact', async () => {
    const { service, prisma } = make();
    const res: any = await service.submitApplication('s1', { firstName: 'Ada', lastName: 'Obi', parentEmail: 'mum@x.com' } as any);
    expect(prisma.admissionApplication.create.mock.calls[0][0].data.statusToken).toEqual(expect.any(String));
    expect(Object.keys(res).sort()).toEqual(['feeAmount', 'id', 'status', 'statusToken']);
    await expect(service.submitApplication('s1', { firstName: 'Ada', lastName: 'Obi' } as any)).rejects.toThrow(/parent's email/);
  });

  it("treats a school's required child email as met by a parent's email", async () => {
    const { service } = make();
    const fields = [
      { key: 'firstName', required: true }, { key: 'lastName', required: true },
      { key: 'email', label: 'Email', required: true }, { key: 'parentEmail', required: false },
    ];
    (service as any).schoolSettingsService.getAdmissionPolicy.mockResolvedValue({ applicationsOpen: true, formFields: fields });
    await expect(service.submitApplication('s1', { firstName: 'Ada', lastName: 'Obi', parentEmail: 'mum@x.com' } as any)).resolves.toBeTruthy();
    await expect(service.submitApplication('s1', { firstName: 'Ada', lastName: 'Obi' } as any)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('stops a second application with the same email while one is waiting', async () => {
    const { service, prisma } = make();
    prisma.admissionApplication.findFirst.mockResolvedValue({ id: 'a0' });
    await expect(service.submitApplication('s1', { firstName: 'Ada', lastName: 'Obi', email: 'ADA@x.com' } as any)).rejects.toBeInstanceOf(ConflictException);
  });
});
