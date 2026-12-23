import { SchemeOfWorkService } from './scheme-of-work.service';

describe('marking a scheme week for a class', () => {
  const setup = (teacher: any = { id: 't1' }) => {
    const prisma: any = {
      schemeOfWorkWeek: {
        findUnique: jest.fn().mockResolvedValue({ id: 'w3', weekNumber: 3, schemeOfWorkId: 's1', schemeOfWork: { schoolId: 'sc1', classArmId: null, termId: 'term' } }),
        update: jest.fn(),
      },
      teacher: { findFirst: jest.fn().mockResolvedValue(teacher) },
      schemeOfWorkWeekDelivery: { upsert: jest.fn() },
      schemeOfWorkWeekTopic: { findMany: jest.fn().mockResolvedValue([]), createMany: jest.fn() },
    };
    const svc = Object.create(SchemeOfWorkService.prototype) as SchemeOfWorkService;
    (svc as any).prisma = prisma;
    return { svc, prisma };
  };

  it('keeps a skip as SKIPPED instead of falling back to PENDING', async () => {
    const { svc, prisma } = setup();
    await svc.updateWeekForSchool('sc1', 'w3', { isDelivered: false, classArmId: 'arm1', weekStatus: 'SKIPPED' } as any, 'u1');
    const statuses = prisma.schemeOfWorkWeekDelivery.upsert.mock.calls.map((c: any) => c[0].update.status);
    expect(statuses).toEqual(['SKIPPED']);
    expect(prisma.schemeOfWorkWeek.update).not.toHaveBeenCalled();
  });

  it('keeps a combine as COMBINED', async () => {
    const { svc, prisma } = setup();
    await svc.updateWeekForSchool('sc1', 'w3', { isDelivered: false, classArmId: 'arm1', weekStatus: 'COMBINED', combinedIntoWeekId: 'w4' } as any, 'u1');
    expect(prisma.schemeOfWorkWeekDelivery.upsert.mock.calls.map((c: any) => c[0].update.status)).toEqual(['COMBINED']);
  });

  it('refuses a skip from someone who is not a teacher here', async () => {
    const { svc } = setup(null);
    await expect(svc.updateWeekForSchool('sc1', 'w3', { isDelivered: false, classArmId: 'arm1', weekStatus: 'SKIPPED' } as any, 'u1')).rejects.toThrow(/teacher/);
  });
});

describe('who may mark a week for a class', () => {
  const setup = (opts: { assigned?: boolean; formTeacher?: boolean; armLevel?: string } = {}) => {
    const prisma: any = {
      schemeOfWorkWeek: {
        findUnique: jest.fn().mockResolvedValue({ id: 'w1', weekNumber: 1, schemeOfWorkId: 's1', schemeOfWork: { schoolId: 'sc1', classLevelId: 'lvl1', classArmId: null, termId: 't' } }),
        update: jest.fn(),
      },
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 't1' }) },
      classArm: { findFirst: jest.fn().mockResolvedValue({ classLevelId: opts.armLevel ?? 'lvl1', classTeacherId: opts.formTeacher ? 't1' : 'other' }) },
      classTeacher: { findFirst: jest.fn().mockResolvedValue(opts.assigned ? { id: 'ct' } : null) },
      schemeOfWorkWeekDelivery: { upsert: jest.fn() },
      schemeOfWorkWeekTopic: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const svc = Object.create(SchemeOfWorkService.prototype) as SchemeOfWorkService;
    (svc as any).prisma = prisma;
    return { svc, prisma };
  };
  const skip = { isDelivered: false, classArmId: 'arm1', weekStatus: 'SKIPPED' } as any;

  it('refuses a teacher who does not teach the class', async () => {
    const { svc, prisma } = setup();
    await expect(svc.markWeekDelivered('sc1', 'w1', skip, 'u1')).rejects.toThrow(/not assigned/);
    expect(prisma.schemeOfWorkWeekDelivery.upsert).not.toHaveBeenCalled();
  });

  it('refuses a class the scheme does not cover', async () => {
    const { svc } = setup({ assigned: true, armLevel: 'lvl2' });
    await expect(svc.markWeekDelivered('sc1', 'w1', skip, 'u1')).rejects.toThrow(/not for that class/);
  });

  it('lets the subject teacher or the form teacher mark it', async () => {
    for (const o of [{ assigned: true }, { formTeacher: true }]) {
      const { svc, prisma } = setup(o);
      await svc.markWeekDelivered('sc1', 'w1', skip, 'u1');
      expect(prisma.schemeOfWorkWeekDelivery.upsert).toHaveBeenCalled();
    }
  });
});
