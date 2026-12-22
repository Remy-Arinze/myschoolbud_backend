import { TermBillingService } from './term-billing.service';

/** Pricing launch: schools still inside a monthly/yearly period paid for. */
describe('TermBillingService pricing launch', () => {
  const now = new Date('2027-01-10T08:00:00Z');
  const day = 864e5;
  let svc: TermBillingService;
  let prisma: any;
  let audit: any;
  let processed: Set<string>;

  const make = (sub: Record<string, any>, perTerm = true) => {
    processed = new Set();
    prisma = {
      subscription: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(sub),
        findMany: jest.fn().mockResolvedValue([sub]),
        update: jest.fn().mockResolvedValue(sub),
      },
    };
    audit = {
      isProcessed: jest.fn((k: string) => Promise.resolve(processed.has(k))),
      recordIdempotency: jest.fn((k: string) => {
        processed.add(k);
        return Promise.resolve();
      }),
      logChange: jest.fn(),
    };
    svc = Object.create(TermBillingService.prototype);
    Object.assign(svc, {
      prisma,
      audit,
      logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
      pricing: { priceForSchool: jest.fn().mockResolvedValue({ pricingModel: perTerm ? 'PER_STUDENT_TERM' : 'FLAT_PERIOD' }) },
      subscriptions: { getOrCreateSubscription: jest.fn() },
      periodsForSchool: jest.fn().mockResolvedValue([]),
      issueBill: jest.fn(),
      noticeMove: jest.fn(),
    });
  };

  describe('choosePlan while a monthly period is paid', () => {
    const sub = { id: 'sub1', schoolId: 's1', tier: 'PRO', billingModel: 'FLAT_PERIOD', endDate: new Date(now.getTime() + 20 * day), pendingTier: null };

    it('bills nothing now and moves on the same plan when the period ends', async () => {
      make(sub);
      const r = await svc.choosePlan('s1', 'PRO' as any, 'u1', now);
      expect(r).toEqual({ action: 'MOVES', on: sub.endDate.toISOString(), tier: 'PRO' });
      expect((svc as any).issueBill).not.toHaveBeenCalled();
      expect(prisma.subscription.update).not.toHaveBeenCalled();
    });

    it('remembers a different plan for the move', async () => {
      make(sub);
      await svc.choosePlan('s1', 'CORE' as any, 'u1', now);
      expect(prisma.subscription.update).toHaveBeenCalledWith({ where: { id: 'sub1' }, data: { pendingTier: 'CORE' } });
      expect((svc as any).issueBill).not.toHaveBeenCalled();
    });

    it('a lapsed monthly school gets a bill as before', async () => {
      make({ ...sub, endDate: new Date(now.getTime() - day) });
      (svc as any).issueBill.mockResolvedValue({ id: 'b1' });
      (svc as any).billView = jest.fn().mockResolvedValue({ id: 'b1' });
      const r = await svc.choosePlan('s1', 'PRO' as any, 'u1', now);
      expect(r.action).toBe('PAY');
    });
  });

  describe('move notices', () => {
    const run = () => (svc as any).noticeMoves(now) as Promise<number>;

    it('tells a school once at launch, then once more in the last week', async () => {
      const sub = { id: 'sub1', schoolId: 's1', tier: 'PRO', pendingTier: null, endDate: new Date(now.getTime() + 20 * day) };
      make(sub);
      expect(await run()).toBe(1);
      expect(await run()).toBe(0);
      expect((svc as any).noticeMove).toHaveBeenLastCalledWith(sub, 'PRO', false);

      sub.endDate = new Date(now.getTime() + 5 * day);
      expect(await run()).toBe(1);
      expect(await run()).toBe(0);
      expect((svc as any).noticeMove).toHaveBeenLastCalledWith(sub, 'PRO', true);
    });

    it('a school first reached in the last week hears only once', async () => {
      make({ id: 'sub1', schoolId: 's1', tier: 'PRO', pendingTier: null, endDate: new Date(now.getTime() + 3 * day) });
      expect(await run()).toBe(1);
      expect(await run()).toBe(0);
      expect((svc as any).noticeMove).toHaveBeenCalledTimes(1);
    });

    it('says nothing while the plan is still sold monthly', async () => {
      make({ id: 'sub1', schoolId: 's1', tier: 'PRO_PLUS', pendingTier: null, endDate: new Date(now.getTime() + 20 * day) }, false);
      expect(await run()).toBe(0);
    });
  });
});
