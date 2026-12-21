import { TermBillKind } from '@prisma/client';
import { TermBillingService } from './term-billing.service';

/** A Paystack payment landing on a term bill (handlePaid), including bills voided by the move to Free. */
describe('TermBillingService.handlePaid', () => {
  const REF = 'tb_ref';
  const now = Date.now();
  const future = new Date(now + 30 * 864e5);
  const past = new Date(now - 864e5);
  let svc: TermBillingService;
  let prisma: any;
  let audit: any;
  let stubs: { applyPaid: jest.Mock; noticePaid: jest.Mock; noticePaidTwice: jest.Mock; alertSuperAdmins: jest.Mock };

  const baseBill = {
    id: 'b1',
    schoolId: 's1',
    subscriptionId: 'sub1',
    status: 'VOID',
    note: 'Moved to Free',
    kind: TermBillKind.TERM,
    periodEnd: future,
    createdAt: new Date(now - 10 * 864e5),
    label: '2nd Term 2026/2027',
    tier: 'CORE',
  };

  const setup = (o: { bill?: Partial<typeof baseBill>; sub?: { tier: string; pendingTier: string | null }; newer?: number }) => {
    const bill = { ...baseBill, ...o.bill };
    prisma = {
      subscriptionPayment: {
        findUnique: jest.fn().mockResolvedValue({ reference: REF, status: 'PENDING', amount: 100000, metadata: { billId: 'b1' } }),
        update: jest.fn().mockResolvedValue({}),
      },
      schoolTermBill: {
        findUnique: jest.fn().mockResolvedValue(bill),
        update: jest.fn((args: any) => Promise.resolve({ ...bill, ...args.data })),
        count: jest.fn().mockResolvedValue(o.newer ?? 0),
      },
      subscription: { findUnique: jest.fn().mockResolvedValue(o.sub ?? { tier: 'FREE', pendingTier: null }) },
    };
    audit = { isProcessed: jest.fn().mockResolvedValue(false), recordIdempotency: jest.fn(), logChange: jest.fn() };
    stubs = { applyPaid: jest.fn(), noticePaid: jest.fn(), noticePaidTwice: jest.fn(), alertSuperAdmins: jest.fn() };
    svc = Object.create(TermBillingService.prototype);
    Object.assign(svc, { prisma, audit, logger: { error: jest.fn(), warn: jest.fn() }, ...stubs });
    return bill;
  };
  const statuses = () => prisma.schoolTermBill.update.mock.calls.map((c: any[]) => c[0].data.status);

  it('restores the plan when a bill voided by the move to Free is paid in its term', async () => {
    setup({});
    await svc.handlePaid(REF, { amount: 100000 * 100 });
    expect(statuses()).toEqual(['OPEN', 'PAID']);
    expect(stubs.applyPaid).toHaveBeenCalled();
    expect(stubs.alertSuperAdmins).toHaveBeenCalledWith('s1', 'Plan restored after a late payment', expect.any(String), 'TERM_BILL_RESTORED');
    expect(stubs.noticePaidTwice).not.toHaveBeenCalled();
  });

  it.each([
    ['the term is over', { bill: { periodEnd: past } }],
    ['it was an upgrade bill', { bill: { kind: TermBillKind.UPGRADE } }],
    ['it was voided for another reason', { bill: { note: 'Replaced' } }],
    ['the school is on a paid plan again', { sub: { tier: 'CORE', pendingTier: null } }],
    ['the school has chosen a plan since', { sub: { tier: 'FREE', pendingTier: 'PRO' } }],
    ['a newer bill exists', { newer: 1 }],
  ])('keeps the money for a refund or credit and tells people when %s', async (_why, o) => {
    setup(o as any);
    await svc.handlePaid(REF, { amount: 100000 * 100 });
    expect(stubs.applyPaid).not.toHaveBeenCalled();
    expect(audit.logChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'TERM_BILL_PAID_TWICE' }));
    expect(stubs.noticePaidTwice).toHaveBeenCalledWith(expect.objectContaining({ id: 'b1' }), 100000, REF, undefined);
  });

  it('a bill already paid another way is a paid-twice too', async () => {
    setup({ bill: { status: 'PAID', note: null as any } });
    await svc.handlePaid(REF, { amount: 100000 * 100 });
    expect(statuses()).toEqual([]);
    expect(stubs.noticePaidTwice).toHaveBeenCalled();
  });

  it('pays an open bill as before', async () => {
    setup({ bill: { status: 'OPEN', note: null as any } });
    await svc.handlePaid(REF, { amount: 100000 * 100 });
    expect(statuses()).toEqual(['PAID']);
    expect(stubs.alertSuperAdmins).not.toHaveBeenCalled();
  });
});
