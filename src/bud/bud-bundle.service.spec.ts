import { BudBundleService } from './bud-bundle.service';

/** A reversed or refunded payment and the Bud line it had paid. */
describe('BudBundleService.onReversed', () => {

  function setup(o: { amountPaid: number; paidAt?: Date | null; billId?: string | null; paidOnline?: number; }) {
    const updates: any[] = [];
    const subUpdates: any[] = [];
    const tx: any = {
      invoiceLine: { findMany: jest.fn().mockResolvedValue([{ id: 'line', amount: 400, amountPaid: o.amountPaid }]) },
      budLineCharge: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'c1', invoiceLineId: 'line', amount: 400, paidOnline: o.paidOnline ?? 0, paidAt: o.paidAt === undefined ? new Date() : o.paidAt, billId: o.billId ?? null, owed: 400 },
        ]),
        update: jest.fn((a) => updates.push(a)),
      },
      budSubscription: { updateMany: jest.fn((a) => subUpdates.push(a)) },
    };
    const svc = new BudBundleService({} as any);
    return { svc, tx, updates, subUpdates };
  }

  it('switches Bud off when the line is no longer fully paid', async () => {
    const { svc, tx, updates, subUpdates } = setup({ amountPaid: 100 });
    await svc.onReversed(tx, 's', 'stu', ['inv']);
    expect(updates[0].data).toEqual({ paidOnline: 0, paidAt: null, owed: 0 });
    expect(subUpdates).toHaveLength(1);
    expect(subUpdates[0].where.studentId).toBe('stu');
  });

  it('keeps Bud on when the line is still fully paid by other payments', async () => {
    const { svc, tx, updates, subUpdates } = setup({ amountPaid: 400 });
    await svc.onReversed(tx, 's', 'stu', ['inv']);
    expect(updates).toHaveLength(0);
    expect(subUpdates).toHaveLength(0);
  });

  it('keeps Bud on when the school was already billed for the line', async () => {
    const { svc, tx, updates, subUpdates } = setup({ amountPaid: 0, billId: 'bill' });
    await svc.onReversed(tx, 's', 'stu', ['inv']);
    expect(updates).toHaveLength(0);
    expect(subUpdates).toHaveLength(0);
  });

  it('takes back what a refunded online payment sent Schoolbud', async () => {
    const { svc, tx, updates, subUpdates } = setup({ amountPaid: 0, paidOnline: 400 });
    await svc.onReversed(tx, 's', 'stu', ['inv'], 40_000);
    expect(updates[0].data).toEqual({ paidOnline: 0, paidAt: null, owed: 0 });
    expect(subUpdates).toHaveLength(1);
  });


  it('does nothing for a line that was never fully paid', async () => {
    const { svc, tx, updates, subUpdates } = setup({ amountPaid: 0, paidAt: null });
    await svc.onReversed(tx, 's', 'stu', ['inv']);
    expect(updates).toHaveLength(0);
    expect(subUpdates).toHaveLength(0);
  });
});
