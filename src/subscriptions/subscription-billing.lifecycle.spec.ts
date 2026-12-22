import { SubscriptionBillingService } from './subscription-billing.service';
import { addActionPeriod, addGracePeriod } from './subscription-dev.config';

const HOUR = 3_600_000;

function setup(sub: Record<string, unknown>, admins: Array<Record<string, unknown>> = []) {
  const tx = {
    subscription: { update: jest.fn().mockResolvedValue({}) },
    schoolTermBill: { findMany: jest.fn().mockResolvedValue([{ id: 'bill1' }]), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    budLineCharge: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    feePocket: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    schoolAdmin: { findMany: jest.fn().mockResolvedValue(admins), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    enrollment: { updateMany: jest.fn() },
    teacher: { updateMany: jest.fn() },
  };
  const prisma: any = {
    subscription: {
      findMany: jest.fn().mockResolvedValue([sub]),
      findUnique: jest.fn().mockResolvedValue({ id: 'sub1', ...sub }),
      update: jest.fn().mockResolvedValue({}),
    },
    subscriptionPlan: { findFirst: jest.fn().mockResolvedValue({ id: 'free-plan' }) },
    school: { findUnique: jest.fn().mockResolvedValue({ name: 'Harmony', email: 'office@harmony.test' }) },
    schoolAdmin: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn((fn: any) => fn(tx)),
  };
  const subscriptions: any = {
    getTierLimitCaps: jest.fn().mockReturnValue({ maxStudents: 50, maxTeachers: 10, maxAdmins: 2, aiCredits: 0 }),
    syncToolAccessForTier: jest.fn(),
  };
  const notifications: any = { emitSubscriptionBillingReminder: jest.fn() };
  const audit: any = { logChange: jest.fn() };
  const email: any = { sendBillingEmail: jest.fn().mockResolvedValue(undefined) };
  const service = new SubscriptionBillingService(prisma, subscriptions, notifications, audit, email);
  return { service, prisma, tx, notifications };
}

const paidSub = (endDate: Date, billingPhase = 'OK') => ({
  id: 'sub1',
  schoolId: 's1',
  tier: 'PRO',
  endDate,
  billingPhase,
  gracePeriodEndsAt: null,
  billingGraceReminderLastAt: null,
  school: { id: 's1', name: 'Harmony' },
});

describe('billing lifecycle: nobody is locked out', () => {
  it('moves an ended plan into grace, then admin action required', async () => {
    const end = new Date(Date.now() - 1000);
    const a = setup(paidSub(end));
    await a.service.runDailyBillingLifecycle();
    expect(a.prisma.subscription.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ billingPhase: 'GRACE_PERIOD' }) }));

    const pastGrace = new Date(Date.now() - (addGracePeriod(end).getTime() - end.getTime()) - 1000);
    const b = setup(paidSub(pastGrace, 'GRACE_PERIOD'));
    await b.service.runDailyBillingLifecycle();
    expect(b.prisma.subscription.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ billingPhase: 'ADMIN_ACTION_REQUIRED' }) }));
    expect(b.notifications.emitSubscriptionBillingReminder).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ADMIN_ACTION_REQUIRED' }));
    expect(b.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('moves to Free by itself once the admin-action window passes, without locking students or teachers', async () => {
    const end = new Date(0);
    const windowMs = addActionPeriod(addGracePeriod(end)).getTime();
    const longAgo = new Date(Date.now() - windowMs - HOUR);
    const admins = [
      { id: 'p', accessTier: 'PRINCIPAL', isOwner: false, firstName: 'P', lastName: '', role: 'Principal' },
      { id: 'a1', accessTier: 'STAFF', isOwner: false, firstName: 'A', lastName: '1', role: 'Bursar' },
      { id: 'a2', accessTier: 'STAFF', isOwner: false, firstName: 'A', lastName: '2', role: 'Registrar' },
      { id: 'a3', accessTier: 'STAFF', isOwner: false, firstName: 'A', lastName: '3', role: 'Exams' },
    ];
    const c = setup(paidSub(longAgo, 'ADMIN_ACTION_REQUIRED'), admins);
    await c.service.runDailyBillingLifecycle();

    expect(c.tx.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ tier: 'FREE', movedToFreeReason: 'LAPSED' }) }),
    );
    // Cancelled bills keep the note a late payment looks for; Bud lines stay with them (no double charge)
    expect(c.tx.schoolTermBill.updateMany).toHaveBeenCalledWith({ where: { schoolId: 's1', status: 'OPEN' }, data: { status: 'VOID', note: 'Moved to Free' } });
    expect(c.tx.budLineCharge.updateMany).not.toHaveBeenCalled();
    expect(c.tx.feePocket.updateMany).toHaveBeenCalledWith({ where: { schoolId: 's1', includesBud: true }, data: { includesBud: false } });
    // Students and teachers are never touched
    expect(c.tx.enrollment.updateMany).not.toHaveBeenCalled();
    expect(c.tx.teacher.updateMany).not.toHaveBeenCalled();
    // Two seats on Free: the principal plus the longest-serving admin; the rest become view-only
    expect(c.tx.schoolAdmin.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['a2', 'a3'] } }, data: { billingSuspended: true } });
  });

  it('a failed card before the paid-through date changes nothing yet', async () => {
    const d = setup(paidSub(new Date(Date.now() + 10 * 24 * HOUR)));
    await d.service.handleFailedRenewal('s1', 'declined');
    expect(d.prisma.subscription.update).not.toHaveBeenCalled();
  });

  it('Paystack turning off the recurring plan does not lock a school that is paid up', async () => {
    const e = setup(paidSub(new Date(Date.now() + 10 * 24 * HOUR)));
    await e.service.lockSchoolDueToPayment('s1', 'disabled');
    expect(e.prisma.subscription.update).toHaveBeenCalledWith({ where: { schoolId: 's1' }, data: { isRecurring: false } });
  });
});
