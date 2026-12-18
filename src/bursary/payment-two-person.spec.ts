import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BursaryPaymentsService } from './bursary-payments.service';

const D = (n: number) => new Prisma.Decimal(n);

function setup(opts: { policy?: any; payment?: any; claimed?: number; tier?: string }) {
  const payment = { id: 'p1', schoolId: 's', status: 'PENDING', collectedBy: 'EXTERNAL', amount: D(80000), firstCheckedById: null, ...opts.payment };
  const prisma: any = {
    payment: {
      findFirst: jest.fn().mockResolvedValue(payment),
      updateMany: jest.fn().mockResolvedValue({ count: opts.claimed ?? 1 }),
    },
    financePolicy: { findUnique: jest.fn().mockResolvedValue(opts.policy ?? null) },
    subscription: { findUnique: jest.fn().mockResolvedValue({ tier: opts.tier ?? 'CORE' }) },
    $transaction: jest.fn().mockResolvedValue(undefined),
  };
  const audit: any = { log: jest.fn() };
  const notifier: any = { proofNeedsSecondCheck: jest.fn(), paymentConfirmed: jest.fn() };
  const service = new BursaryPaymentsService(prisma, {} as any, audit, {} as any, {} as any, notifier);
  jest.spyOn(service, 'get').mockResolvedValue({} as any);
  return { service, prisma, notifier };
}

describe('two-person check on payment proofs', () => {
  it('confirms at once when the school has it off', async () => {
    const { service, prisma } = setup({});
    await service.confirm('s', 'u1', 'p1');
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
  });

  it('turns the first confirmation into a check and asks someone else', async () => {
    const { service, prisma, notifier } = setup({ policy: { proofTwoPersonCheck: true, proofTwoPersonMinAmount: null } });
    await service.confirm('s', 'u1', 'p1');
    expect(prisma.payment.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ firstCheckedById: 'u1' }) }));
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(notifier.proofNeedsSecondCheck).toHaveBeenCalledWith('s', 'p1', 'u1');
  });

  it('will not let the first checker also confirm', async () => {
    const { service } = setup({ policy: { proofTwoPersonCheck: true, proofTwoPersonMinAmount: null }, payment: { firstCheckedById: 'u1' } });
    await expect(service.confirm('s', 'u1', 'p1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('confirms when a different person does the second check', async () => {
    const { service, prisma } = setup({ policy: { proofTwoPersonCheck: true, proofTwoPersonMinAmount: null }, payment: { firstCheckedById: 'u1' } });
    await service.confirm('s', 'u2', 'p1');
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('lets proofs under the amount through with one person', async () => {
    const { service, prisma } = setup({ policy: { proofTwoPersonCheck: true, proofTwoPersonMinAmount: D(100000) } });
    await service.confirm('s', 'u1', 'p1');
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('is off on the Free plan, even if it was saved on before a downgrade', async () => {
    const { service, prisma } = setup({ policy: { proofTwoPersonCheck: true, proofTwoPersonMinAmount: null }, tier: 'FREE' });
    await service.confirm('s', 'u1', 'p1');
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
  });
});
