import { ForbiddenException } from '@nestjs/common';
import { OverviewTodoService } from './overview-todo.service';

const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);

type Opts = {
  tier?: string;
  perms?: string[];
  termEnd?: Date;
  examStart?: Date | null;
  resultArms?: any[];
  arms?: any[];
  plan?: any[];
  schemes?: any[];
  assigned?: any[];
  proofs?: number;
  subscription?: any;
};

function setup(o: Opts = {}) {
  const arms = o.arms ?? [
    { id: 'a1', name: 'A', classLevelId: 'L1', classTeacherId: null, classLevel: { name: 'JSS 1' } },
    { id: 'a2', name: 'B', classLevelId: 'L1', classTeacherId: null, classLevel: { name: 'JSS 1' } },
  ];
  const prisma: any = {
    schoolAdmin: { findFirst: jest.fn().mockResolvedValue({ id: `adm-${o.tier ?? 'p'}-${(o.perms ?? []).join()}`, accessTier: o.tier ?? 'PRINCIPAL' }) },
    staffPermission: {
      findMany: jest.fn().mockResolvedValue((o.perms ?? []).map((p) => {
        const [resource, type] = p.split(':');
        return { permission: { resource, type } };
      })),
    },
    term: {
      findMany: jest.fn().mockImplementation(({ where }) =>
        Promise.resolve(
          where.status === 'ACTIVE'
            ? [{ id: 't1', name: '1st Term', endDate: o.termEnd ?? inDays(60), examStart: o.examStart ?? null, academicSessionId: 's1', academicSession: { schoolType: 'SECONDARY' } }]
            : [],
        ),
      ),
    },
    subscription: { findUnique: jest.fn().mockResolvedValue(o.subscription ?? null) },
    payment: { count: jest.fn().mockResolvedValue(o.proofs ?? 0) },
    invoiceAdjustment: { count: jest.fn().mockResolvedValue(0) },
    feePriceChange: { count: jest.fn().mockResolvedValue(0) },
    admissionApplication: { count: jest.fn().mockResolvedValue(0) },
    classArm: { findMany: jest.fn().mockResolvedValue(arms) },
    subjectPlanEntry: { findMany: jest.fn().mockResolvedValue((o.plan ?? []).map((e) => ({ ...e, classLevel: { type: 'SECONDARY' } }))) },
    classTeacher: { findMany: jest.fn().mockResolvedValue(o.assigned ?? []) },
    timetablePeriod: { groupBy: jest.fn().mockResolvedValue(arms.map((a) => ({ classArmId: a.id }))) },
    enrollment: { groupBy: jest.fn().mockResolvedValue(arms.map((a) => ({ classArmId: a.id }))) },
    schemeOfWork: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue(o.schemes ?? []) },
  };
  const results: any = { overview: jest.fn().mockResolvedValue({ arms: o.resultArms ?? [] }) };
  const attendance = { untakenToday: jest.fn().mockResolvedValue({ count: 0, schoolDay: true }) } as any;
  const service = new OverviewTodoService(prisma, results, attendance);
  return { service, prisma, results, user: { id: 'u1', role: 'SCHOOL_ADMIN' } as any };
}

const arm = (over: any) => ({ armId: 'a1', name: 'JSS 1 A', students: 3, subjects: 6, sheetsSubmitted: 6, sheetsReturned: 0, status: 'OPEN', ...over });

describe('OverviewTodoService', () => {
  it('lists subjects with no teacher, by class', async () => {
    const { service } = setup({
      plan: [{ classLevelId: 'L1', subjectId: 'math' }, { classLevelId: 'L1', subjectId: 'eng' }],
      assigned: [{ classArmId: 'a1', subjectId: 'math' }, { classArmId: 'a1', subjectId: 'eng' }, { classArmId: 'a2', subjectId: 'math' }],
    });
    const { items } = await service.todo('s', setup().user);
    const t = items.find((i) => i.area === 'teaching')!;
    expect(t.title).toBe('1 subject without a teacher in 1 class');
    expect(t.detail).toContain('JSS 1 B (1)');
    expect(t.tone).toBe('urgent');
  });

  it('counts planned subjects with no scheme this term, and links to Set up', async () => {
    const { service, user } = setup({
      perms: ['SCHEME_OF_WORK:READ'],
      tier: 'STAFF' as any,
      plan: [{ classLevelId: 'L1', subjectId: 'math' }, { classLevelId: 'L1', subjectId: 'eng' }],
      schemes: [{ termId: 't1', classLevelId: 'L1', subjectId: 'math' }],
    });
    const { items } = await service.todo('s', user);
    const g = items.find((i) => i.key === 'scheme-gaps-t1')!;
    expect(g.title).toBe('1 subject has no scheme of work for 1st Term');
    expect(g.href).toBe('/dashboard/school/subjects?view=schemes&show=setup&term=t1');
  });

  it('ignores classes with no students this term', async () => {
    const { service, prisma, user } = setup({ plan: [{ classLevelId: 'L1', subjectId: 'math' }], assigned: [{ classArmId: 'a1', subjectId: 'math' }] });
    prisma.enrollment.groupBy.mockResolvedValue([{ classArmId: 'a1' }]);
    const { items } = await service.todo('s', user);
    expect(items.some((i) => i.area === 'teaching')).toBe(false);
  });

  it('puts classes waiting for release first and ready-to-check next', async () => {
    const { service, user } = setup({
      resultArms: [arm({ armId: 'a1', name: 'JSS 1 A', status: 'CHECKED' }), arm({ armId: 'a2', name: 'JSS 1 B' })],
    });
    const { items } = await service.todo('s', user);
    expect(items[0].title).toBe('1 class checked and ready to release');
    expect(items.find((i) => i.key.startsWith('results-check'))!.detail).toBe('JSS 1 B');
  });

  it('only chases missing score sheets near the end of term', async () => {
    const behind = [arm({ sheetsSubmitted: 2 })];
    const early = await setup({ resultArms: behind, termEnd: inDays(60) }).service.todo('s', setup().user);
    expect(early.items.some((i) => i.key.startsWith('results-missing'))).toBe(false);

    const late = await setup({ resultArms: behind, termEnd: inDays(10) }).service.todo('s', setup().user);
    const missing = late.items.find((i) => i.key.startsWith('results-missing'))!;
    expect(missing.title).toBe('4 score sheets not submitted yet');
    expect(late.items.some((i) => i.title === '1st Term ends in 10 days')).toBe(true);
  });

  it('shows a limited admin only the areas they can read', async () => {
    const { service, user, results } = setup({ tier: 'STAFF', perms: ['BURSARY:READ'], proofs: 2, resultArms: [arm({ status: 'CHECKED' })] });
    const { items } = await service.todo('s', user);
    expect(items.map((i) => i.key)).toEqual(['bursary-proofs']);
    expect(items[0].title).toBe('2 payment proofs to review');
    expect(results.overview).not.toHaveBeenCalled();
  });

  it('flags a failed auto-renew charge as urgent', async () => {
    const { service, user } = setup({ subscription: { tier: 'PRO', endDate: inDays(-1), autoRenew: true, autoChargeFailures: 1, billingPhase: 'OK' } });
    const { items } = await service.todo('s', user);
    expect(items[0]).toMatchObject({ key: 'billing-charge-failed', tone: 'urgent' });
  });

  it('refuses users who are not school admins', async () => {
    const { service } = setup();
    await expect(service.todo('s', { id: 'x', role: 'TEACHER' } as any)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
