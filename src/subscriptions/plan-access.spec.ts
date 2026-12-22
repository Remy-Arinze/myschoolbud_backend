import { aiPeriodActive, assertRoomForNewTerm, forgetPlanAccess, paidExtrasOn, planAccess, PLAN_PAUSED } from './plan-access';
import { isViewOnlyRequest } from '../common/interceptors/view-only-admin.interceptor';

const DAY = 86_400_000;

function prismaWith(sub: Record<string, unknown> | null, counts = { students: 10, teachers: 3 }) {
  return {
    subscription: { findUnique: jest.fn().mockResolvedValue(sub) },
    student: { count: jest.fn().mockResolvedValue(counts.students) },
    teacher: { count: jest.fn().mockResolvedValue(counts.teachers) },
  } as any;
}

describe('plan access', () => {
  beforeEach(() => forgetPlanAccess());

  it('keeps Lois on through grace, on credits already paid for, but not for buying more', () => {
    const now = Date.now();
    // An hour past the paid-through date is inside grace whatever its length (fast-dev mode shortens it)
    const sub = { tier: 'PRO', endDate: new Date(now - 3_600_000), aiCredits: 100 };
    expect(aiPeriodActive(sub, true, now)).toBe(true);
    expect(aiPeriodActive(sub, false, now)).toBe(false);
    expect(aiPeriodActive({ ...sub, endDate: new Date(now - 60 * DAY) }, true, now)).toBe(false);
    expect(aiPeriodActive({ ...sub, tier: 'CORE' }, true, now)).toBe(false);
    expect(aiPeriodActive({ tier: 'CUSTOM', endDate: null, aiCredits: -1 }, true, now)).toBe(true);
  });

  it('pauses paid extras at "admin action required" and on Free, not during grace', () => {
    expect(paidExtrasOn({ tier: 'PRO', billingPhase: 'OK' })).toBe(true);
    expect(paidExtrasOn({ tier: 'PRO', billingPhase: 'GRACE_PERIOD' })).toBe(true);
    expect(paidExtrasOn({ tier: 'PRO', billingPhase: 'ADMIN_ACTION_REQUIRED' })).toBe(false);
    expect(paidExtrasOn({ tier: 'FREE', billingPhase: 'OK' })).toBe(false);
    expect(paidExtrasOn(null)).toBe(false);
  });

  it('turns Lois off when credits run out, and counts heads only for Free schools', async () => {
    const paid = prismaWith({ tier: 'PRO', endDate: new Date(Date.now() + 30 * DAY), aiCredits: 50, aiCreditsUsed: 50, billingPhase: 'OK', movedToFreeAt: null });
    const a = await planAccess(paid, 's1');
    expect(a).toMatchObject({ ai: false, paidExtras: true, overFreeLimits: false });
    expect(paid.student.count).not.toHaveBeenCalled();
  });

  it('a Free school over the limits keeps working but cannot start a new term', async () => {
    const big = prismaWith({ tier: 'FREE', endDate: null, aiCredits: 0, aiCreditsUsed: 0, billingPhase: 'OK', movedToFreeAt: new Date() }, { students: 600, teachers: 30 });
    expect((await planAccess(big, 'big')).overFreeLimits).toBe(true);
    await expect(assertRoomForNewTerm(big, 'big')).rejects.toMatchObject({ response: { code: PLAN_PAUSED } });

    const small = prismaWith({ tier: 'FREE', endDate: null, aiCredits: 0, aiCreditsUsed: 0, billingPhase: 'OK', movedToFreeAt: null }, { students: 1, teachers: 1 });
    await expect(assertRoomForNewTerm(small, 'small')).resolves.toBeUndefined();
  });

  it('remembers a school for a short while instead of reading it on every request', async () => {
    const p = prismaWith({ tier: 'PRO', endDate: null, aiCredits: 10, aiCreditsUsed: 0, billingPhase: 'OK', movedToFreeAt: null });
    await planAccess(p, 's2');
    await planAccess(p, 's2');
    expect(p.subscription.findUnique).toHaveBeenCalledTimes(1);
    forgetPlanAccess('s2');
    await planAccess(p, 's2');
    expect(p.subscription.findUnique).toHaveBeenCalledTimes(2);
  });
});

describe('view-only admins', () => {
  const viewOnly = { role: 'SCHOOL_ADMIN', currentProfileId: 'a2', currentSchoolId: 's', schoolAdmins: [{ id: 'a2', schoolId: 's', billingSuspended: true }] };
  const normal = { ...viewOnly, schoolAdmins: [{ id: 'a2', schoolId: 's', billingSuspended: false }] };

  it('may look but not change', () => {
    expect(isViewOnlyRequest({ method: 'GET', originalUrl: '/school-admin/students', user: viewOnly })).toBe(false);
    expect(isViewOnlyRequest({ method: 'POST', originalUrl: '/school-admin/students', user: viewOnly })).toBe(true);
    expect(isViewOnlyRequest({ method: 'PATCH', originalUrl: '/school-admin/settings/grading', user: viewOnly })).toBe(true);
  });

  it('can still sign out, read notifications and nudge the principal', () => {
    expect(isViewOnlyRequest({ method: 'POST', originalUrl: '/auth/logout', user: viewOnly })).toBe(false);
    expect(isViewOnlyRequest({ method: 'PATCH', originalUrl: '/notifications/read-all', user: viewOnly })).toBe(false);
    expect(isViewOnlyRequest({ method: 'POST', originalUrl: '/subscriptions/billing/remind-principal', user: viewOnly })).toBe(false);
  });

  it('leaves everyone else alone', () => {
    expect(isViewOnlyRequest({ method: 'POST', originalUrl: '/school-admin/students', user: normal })).toBe(false);
    expect(isViewOnlyRequest({ method: 'POST', originalUrl: '/x', user: { role: 'TEACHER' } })).toBe(false);
  });
});
