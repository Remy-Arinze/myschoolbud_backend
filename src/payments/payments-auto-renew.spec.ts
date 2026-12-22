import { PaymentsService } from './payments.service';

const DAY = 86_400_000;
const NOW = new Date('2026-12-11T10:00:00Z');

function setup(subs: { remind?: any[]; charge?: any[] }, paystackReply: any) {
  const findMany = jest.fn().mockResolvedValueOnce(subs.remind ?? []).mockResolvedValueOnce(subs.charge ?? []);
  const prisma: any = {
    subscription: {
      findMany,
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    subscriptionPlan: { findFirst: jest.fn().mockResolvedValue({ monthlyPrice: 50000, yearlyPrice: 500000 }) },
    subscriptionPayment: { create: jest.fn(), update: jest.fn() },
    $transaction: jest.fn().mockResolvedValue([]),
  };
  const audit: any = { logChange: jest.fn() };
  const notifications: any = { notifySchoolAdmins: jest.fn().mockResolvedValue(undefined), notifySchoolLeaders: jest.fn().mockResolvedValue(undefined) };
  const email: any = { sendBillingEmail: jest.fn().mockResolvedValue(undefined) };
  const config: any = { get: jest.fn().mockReturnValue('sk_test_x') };
  const service = new PaymentsService(config, prisma, {} as any, {} as any, {} as any, audit, {} as any, notifications, email, { priceForSchool: async () => null } as any);
  const success = jest.spyOn(service, 'handleSuccessfulPayment').mockResolvedValue(undefined);
  global.fetch = jest.fn().mockResolvedValue({ json: async () => paystackReply }) as any;
  return { service, prisma, email, success };
}

const ended = {
  id: 'sub1',
  schoolId: 'school_abcdef',
  tier: 'PRO',
  billingYearly: false,
  endDate: new Date(NOW.getTime() - 60_000),
  cardAuthorizationCode: 'AUTH_x',
  cardEmail: 'payer@example.test',
  cardLast4: '4081',
  cardBrand: 'visa',
  lastAutoChargeAt: null,
  autoChargeFailures: 0,
  school: { name: 'Harmony' },
};

describe('auto-renew', () => {
  afterEach(() => jest.restoreAllMocks());

  it('charges the saved card at the plan price and renews on success', async () => {
    const { service, prisma, success } = setup({ charge: [ended] }, { status: true, data: { status: 'success' } });
    const r = await service.runAutoRenewals(NOW);
    expect(r.charged).toBe(1);
    const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    expect(body).toMatchObject({ authorization_code: 'AUTH_x', email: 'payer@example.test', amount: 5_000_000 });
    expect(prisma.subscriptionPayment.create.mock.calls[0][0].data).toMatchObject({ type: 'RECURRING', status: 'PENDING' });
    expect(success).toHaveBeenCalledWith(body.reference, { status: 'success' });
  });

  it('counts a declined card, tells the school, and does not renew', async () => {
    const { service, prisma, email, success } = setup(
      { charge: [ended] },
      { status: true, data: { status: 'failed', gateway_response: 'Insufficient Funds' } },
    );
    const r = await service.runAutoRenewals(NOW);
    expect(r.failed).toBe(1);
    expect(success).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(email.sendBillingEmail.mock.calls[0][0].message).toContain('Insufficient Funds');
  });

  it('skips a charge another run already claimed', async () => {
    const { service, prisma } = setup({ charge: [ended] }, { status: true, data: { status: 'success' } });
    prisma.subscription.updateMany.mockResolvedValue({ count: 0 });
    const r = await service.runAutoRenewals(NOW);
    expect(r.charged).toBe(0);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('sends one reminder per period before the charge', async () => {
    const endDate = new Date(NOW.getTime() + 2 * DAY);
    const due = { ...ended, endDate, renewalReminderFor: null };
    const sent = { ...ended, endDate, renewalReminderFor: endDate };
    const { service, email } = setup({ remind: [due, sent] }, {});
    const r = await service.runAutoRenewals(NOW);
    expect(r.reminded).toBe(1);
    expect(email.sendBillingEmail).toHaveBeenCalledTimes(1);
    expect(email.sendBillingEmail.mock.calls[0][0].rows).toEqual(expect.arrayContaining([['Amount', '₦50,000']]));
  });

  describe('saved card after a payment', () => {
    const card = (service: PaymentsService, chosen: boolean | undefined, data: any, existing: string | null = null) =>
      (service as any).cardUpdate(chosen, data, { cardAuthorizationCode: existing });
    const paid = {
      customer: { email: 'payer@example.test' },
      authorization: { authorization_code: 'AUTH_new', reusable: true, channel: 'card', last4: '4081', card_type: 'visa ' },
    };

    it('keeps a reusable card when the box stays ticked', () => {
      const { service } = setup({}, {});
      expect(card(service, true, paid)).toMatchObject({ autoRenew: true, cardAuthorizationCode: 'AUTH_new', cardLast4: '4081', cardBrand: 'visa' });
    });

    it('forgets the card when the box is unticked', () => {
      const { service } = setup({}, { status: true });
      expect(card(service, false, paid, 'AUTH_old')).toMatchObject({ autoRenew: false, cardAuthorizationCode: null });
    });

    it('leaves things alone for a bank transfer', () => {
      const { service } = setup({}, {});
      expect(card(service, true, { authorization: { reusable: false, channel: 'bank_transfer' } })).toEqual({});
    });
  });
});
