import { BadRequestException } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { SubscriptionTier } from '../subscriptions/dto/subscription.dto';

const DAY = 86_400_000;

function makeService(sub: any, plan: any = { monthlyPrice: 50000, yearlyPrice: 500000 }, lastPayment: any = null) {
  const prisma: any = {
    subscriptionPlan: { findFirst: jest.fn().mockResolvedValue(plan) },
    subscription: { findUnique: jest.fn().mockResolvedValue(sub) },
    subscriptionPayment: { findFirst: jest.fn().mockResolvedValue(lastPayment) },
  };
  const config: any = { get: jest.fn().mockReturnValue('sk_test_x') };
  const service = new PaymentsService(config, prisma, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { priceForSchool: async () => null } as any);
  return { service, prisma };
}

describe('checkout quote', () => {
  it('charges the price set on the Plans page, not the built-in table', async () => {
    const { service } = makeService(null, { monthlyPrice: 61000, yearlyPrice: 0 });
    await expect(service.quoteCheckout('s1', SubscriptionTier.PRO, false)).resolves.toMatchObject({ amount: 61000, mode: 'NEW' });
  });

  it('falls back to the built-in price when the plan has none', async () => {
    const { service } = makeService(null, { monthlyPrice: 0, yearlyPrice: 0 });
    await expect(service.quoteCheckout('s1', SubscriptionTier.PRO, false)).resolves.toMatchObject({ amount: 49999 });
  });

  it('renews the same plan at full price, even with time left', async () => {
    const sub = { id: 'sub', tier: SubscriptionTier.PRO, endDate: new Date(Date.now() + 10 * DAY) };
    const { service } = makeService(sub);
    await expect(service.quoteCheckout('s1', SubscriptionTier.PRO, false)).resolves.toEqual({ amount: 50000, mode: 'RENEW', fullPrice: 50000 });
  });

  it('starts a new plan after the old one ran out', async () => {
    const sub = { id: 'sub', tier: SubscriptionTier.PRO, endDate: new Date(Date.now() - DAY) };
    const { service } = makeService(sub);
    await expect(service.quoteCheckout('s1', SubscriptionTier.PRO, false)).resolves.toMatchObject({ mode: 'NEW', amount: 50000 });
  });

  it('takes the unused time off an upgrade', async () => {
    // Paid 30,000 for 30 days, 15 days left: 15,000 unused
    const paidAt = new Date(Date.now() - 15 * DAY);
    const sub = { id: 'sub', tier: SubscriptionTier.PRO, endDate: new Date(Date.now() + 15 * DAY) };
    const { service } = makeService(sub, { monthlyPrice: 100000, yearlyPrice: 0 }, { amount: 30000, paidAt });
    const q = await service.quoteCheckout('s1', SubscriptionTier.CUSTOM, false);
    expect(q.mode).toBe('UPGRADE');
    expect(q.amount).toBeGreaterThanOrEqual(84999);
    expect(q.amount).toBeLessThanOrEqual(85001);
  });

  it('refuses Enterprise to a school not already on it, and still renews one that is', async () => {
    const pro = { id: 'sub', tier: SubscriptionTier.PRO, endDate: new Date(Date.now() + 15 * DAY) };
    await expect(makeService(pro).service.quoteCheckout('s1', SubscriptionTier.PRO_PLUS, false)).rejects.toThrow(/school groups/);
    const ent = { id: 'sub', tier: SubscriptionTier.PRO_PLUS, endDate: new Date(Date.now() + 5 * DAY) };
    await expect(makeService(ent).service.quoteCheckout('s1', SubscriptionTier.PRO_PLUS, false)).resolves.toMatchObject({ mode: 'RENEW' });
  });

  it('refuses a smaller paid plan while the current one runs', async () => {
    const sub = { id: 'sub', tier: SubscriptionTier.PRO_PLUS, endDate: new Date(Date.now() + 5 * DAY) };
    const { service } = makeService(sub);
    await expect(service.quoteCheckout('s1', SubscriptionTier.PRO, false)).rejects.toBeInstanceOf(BadRequestException);
  });
});
