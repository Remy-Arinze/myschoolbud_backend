import { ApplicationFeeService } from './application-fee.service';

describe('application fee', () => {
  const setup = (app: any, sub: any = { tier: 'PRO', billingPhase: 'ACTIVE' }, online = true) => {
    const prisma: any = {
      admissionApplication: {
        findUnique: jest.fn().mockResolvedValue(app),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      subscription: { findUnique: jest.fn().mockResolvedValue(sub) },
      admissionPolicy: { findUnique: jest.fn().mockResolvedValue({ applicationFee: 5000 }) },
    };
    const fee: any = {
      isEnabled: jest.fn().mockResolvedValue(online),
      startApplicationFee: jest.fn().mockResolvedValue({ authorizationUrl: 'https://pay', amount: 5000, fee: 200, total: 5200 }),
      confirmApplicationFee: jest.fn(),
    };
    const portals: any = { getSchoolFrontendUrl: jest.fn().mockResolvedValue('https://beulah.test') };
    const notify: any = { notifySchoolAdmins: jest.fn().mockResolvedValue(undefined) };
    return { svc: new ApplicationFeeService(prisma, fee, portals, notify), prisma, fee, notify };
  };
  const app = (over: any = {}) => ({ id: 'a1', schoolId: 's1', status: 'PENDING', firstName: 'Ada', lastName: 'Obi', parentName: 'Mum', parentEmail: 'mum@x.com', feeAmount: 5000, feePaidAt: null, timeline: null, ...over });

  it('is only for Pro schools with a live payout account', async () => {
    expect(await setup(app()).svc.feeForNewApplication('s1')).toBe(5000);
    expect((await setup(app(), { tier: 'CORE', billingPhase: 'ACTIVE' }).svc.availability('s1')).reason).toBe('PLAN');
    expect((await setup(app(), undefined, false).svc.availability('s1')).reason).toBe('PAYOUT');
    expect(await setup(app(), undefined, false).svc.feeForNewApplication('s1')).toBeNull();
  });

  it('starts a payment back to the status page, and refuses one already paid', async () => {
    const { svc, fee } = setup(app());
    await svc.start('tok');
    expect(fee.startApplicationFee).toHaveBeenCalledWith('s1', expect.objectContaining({ amount: 5000, email: 'mum@x.com', callbackUrl: 'https://beulah.test/admission/status/tok' }));
    await expect(setup(app({ feePaidAt: new Date() })).svc.start('tok')).rejects.toThrow(/already paid/);
    await expect(setup(app({ status: 'DECLINED' })).svc.start('tok')).rejects.toThrow(/closed/);
  });

  it('records a payment once and tells the school', async () => {
    const { svc, prisma, notify } = setup(app());
    await svc.onPaid({ reference: 'msb_fee_app_x', applicationId: 'a1', paidKobo: 500000, paidAt: new Date() });
    const data = prisma.admissionApplication.updateMany.mock.calls[0][0];
    expect(data.where).toEqual({ id: 'a1', feePaidAt: null });
    expect(data.data.timeline[0].stage).toBe('FEE_PAID');
    expect(notify.notifySchoolAdmins).toHaveBeenCalled();
    const again = setup(app({ feePaidAt: new Date() }));
    await again.svc.onPaid({ reference: 'msb_fee_app_x', applicationId: 'a1', paidKobo: 500000, paidAt: new Date() });
    expect(again.prisma.admissionApplication.updateMany).not.toHaveBeenCalled();
  });

  it('ignores references that are not application fees', async () => {
    const { svc, fee } = setup(app());
    await svc.verify('tok', 'msb_fee_123');
    expect(fee.confirmApplicationFee).not.toHaveBeenCalled();
  });
});
