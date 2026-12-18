import { Prisma } from '@prisma/client';
import { BursaryPaymentsService } from './bursary-payments.service';

const D = (n: number) => new Prisma.Decimal(n);
const day = new Date('2026-12-10T10:00:00Z');

function setup(byRefRows: any[], byAmountRows: any[]) {
  const prisma: any = {
    $queryRaw: jest.fn().mockResolvedValue(byRefRows.map((r) => ({ id: r.id }))),
    payment: {
      findMany: jest.fn(({ where }: any) => Promise.resolve(where.id?.in ? byRefRows : byAmountRows)),
    },
  };
  const service = new BursaryPaymentsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
  return { service, prisma };
}

const pending = (over: Partial<any> = {}) => ({ id: 'p1', studentId: 's1', amount: D(50000), paidAt: day, providerRef: 'TRF-0012', status: 'PENDING', ...over });
const other = (over: Partial<any> = {}) => ({ id: 'o1', studentId: 's2', amount: D(50000), paidAt: day, providerRef: 'trf 0012', status: 'CONFIRMED', receipt: { number: 'RCT-1' }, ...over });

describe('possible duplicate payments', () => {
  it('matches a reference typed differently', async () => {
    const { service } = setup([other()], []);
    const hints = await service.possibleDuplicates('sch', [pending()]);
    expect(hints.get('p1')).toMatchObject({ id: 'o1', reason: 'SAME_REFERENCE', receiptNumber: 'RCT-1' });
  });

  it('matches the same student, amount and day when there is no reference', async () => {
    const { service } = setup([], [other({ studentId: 's1', providerRef: null })]);
    const hints = await service.possibleDuplicates('sch', [pending({ providerRef: null })]);
    expect(hints.get('p1')).toMatchObject({ reason: 'SAME_AMOUNT_AND_DAY' });
  });

  it('ignores a different amount', async () => {
    const { service } = setup([], [other({ studentId: 's1', amount: D(40000), providerRef: null })]);
    const hints = await service.possibleDuplicates('sch', [pending({ providerRef: null })]);
    expect(hints.size).toBe(0);
  });

  it('checks nothing when no payment is waiting for review', async () => {
    const { service, prisma } = setup([], []);
    const hints = await service.possibleDuplicates('sch', [pending({ status: 'CONFIRMED' })]);
    expect(hints.size).toBe(0);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});
