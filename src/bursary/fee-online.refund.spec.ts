import { FeeOnlineService } from './fee-online.service';

/** Paystack refunds of school-fee payments (refund.* webhook → onRefunded). */
describe('FeeOnlineService.onRefunded', () => {
  const REF = 'msb_fee_abc';
  let svc: FeeOnlineService;
  let prisma: { payment: { findFirst: jest.Mock } };
  let payments: { reverseRefunded: jest.Mock };
  let audit: { log: jest.Mock };
  let call: jest.Mock;

  const setup = (opts: { payment?: unknown; tx?: unknown; refunds?: unknown }) => {
    prisma = { payment: { findFirst: jest.fn().mockResolvedValue(opts.payment ?? null) } };
    payments = { reverseRefunded: jest.fn().mockResolvedValue(true) };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    call = jest.fn((_m: string, path: string) => {
      if (path.startsWith('/transaction/verify/')) return Promise.resolve(opts.tx);
      if (path.startsWith('/refund?')) return Promise.resolve(opts.refunds ?? []);
      return Promise.reject(new Error(`unexpected ${path}`));
    });
    svc = Object.create(FeeOnlineService.prototype);
    Object.assign(svc, { prisma, payments, audit, call, logger: { warn: jest.fn(), error: jest.fn() } });
  };
  const payment = { id: 'pay1', schoolId: 's1', status: 'CONFIRMED', amount: 500 };

  it('looks refunds up by transaction id and reverses a full refund', async () => {
    setup({ payment, tx: { id: 6881004292, status: 'reversal-pending', amount: 60914 }, refunds: [{ status: 'processed', amount: 60914 }] });
    await svc.onRefunded(REF);
    expect(call).toHaveBeenCalledWith('GET', '/refund?transaction=6881004292');
    expect(payments.reverseRefunded).toHaveBeenCalledWith('s1', 'pay1', expect.stringContaining('Refunded through Paystack'));
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_PAYMENT_REFUNDED' }));
  });

  it('leaves a part refund to the bursar', async () => {
    setup({ payment, tx: { id: 1, status: 'success', amount: 60914 }, refunds: [{ status: 'processed', amount: 20000 }] });
    await svc.onRefunded(REF);
    expect(payments.reverseRefunded).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_PAYMENT_PART_REFUNDED' }));
  });

  it('does nothing while the refund is still pending', async () => {
    setup({ payment, tx: { id: 1, status: 'reversal-pending', amount: 60914 }, refunds: [{ status: 'pending', amount: 60914 }] });
    await svc.onRefunded(REF);
    expect(payments.reverseRefunded).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('treats a transaction Paystack shows as reversed as fully refunded', async () => {
    setup({ payment, tx: { id: 1, status: 'reversed', amount: 60914 }, refunds: [] });
    await svc.onRefunded(REF);
    expect(payments.reverseRefunded).toHaveBeenCalled();
  });

  it('throws so Paystack retries when it cannot confirm the transaction', async () => {
    setup({ payment, tx: null });
    await expect(svc.onRefunded(REF)).rejects.toThrow('Could not confirm the refund');
  });

  it('ignores references that are not school-fee payments, and payments already reversed', async () => {
    setup({ payment: null });
    await svc.onRefunded(REF);
    setup({ payment: { ...payment, status: 'REVERSED' } });
    await svc.onRefunded(REF);
    expect(call).not.toHaveBeenCalled();
  });
});
