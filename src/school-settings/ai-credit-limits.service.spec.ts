import { ForbiddenException } from '@nestjs/common';
import { AiCreditLimitsService, LimitPolicy, limitFor, readPersonalLimits } from './ai-credit-limits.service';
import { checkedSettings } from './school-settings.controller';

const base: LimitPolicy = {
  aiCreditLimitPerTeacher: null,
  aiCreditLimitPerStudent: null,
  aiCreditStudentSharePercent: null,
  aiCreditPersonalLimits: {},
};

describe('limitFor', () => {
  it('uses the role limit, and admins have none', () => {
    const p = { ...base, aiCreditLimitPerTeacher: 500, aiCreditLimitPerStudent: 50 };
    expect(limitFor(p, 't1', 'TEACHER')).toEqual({ limit: 500, source: 'role' });
    expect(limitFor(p, 's1', 'STUDENT')).toEqual({ limit: 50, source: 'role' });
    expect(limitFor(p, 'a1', 'ADMIN')).toEqual({ limit: null, source: 'none' });
  });

  it('a personal exception wins, including "no limit" and 0', () => {
    const p = { ...base, aiCreditLimitPerTeacher: 500, aiCreditPersonalLimits: { hod: 2000, head: null, off: 0 } };
    expect(limitFor(p, 'hod', 'TEACHER')).toEqual({ limit: 2000, source: 'personal' });
    expect(limitFor(p, 'head', 'TEACHER')).toEqual({ limit: null, source: 'personal' });
    expect(limitFor(p, 'off', 'ADMIN')).toEqual({ limit: 0, source: 'personal' });
  });

  it('ignores malformed stored exceptions', () => {
    expect(readPersonalLimits({ a: 10, b: null, c: -1, d: 1.5, e: '7' })).toEqual({ a: 10, b: null });
    expect(readPersonalLimits(['x'])).toEqual({});
  });
});

describe('AiCreditLimitsService.assertCanUse', () => {
  function service(policy: Partial<LimitPolicy>, opts: { used?: number; studentsUsed?: number; pool?: number } = {}) {
    const prisma = {
      curriculumPolicy: { findUnique: jest.fn().mockResolvedValue({ ...base, ...policy }) },
      subscription: {
        findUnique: jest.fn().mockResolvedValue({ lastCreditReset: new Date('2026-09-01'), startDate: new Date('2026-01-01'), aiCredits: opts.pool ?? 10_000 }),
      },
      term: { findFirst: jest.fn().mockResolvedValue({ startDate: new Date('2026-09-08') }) },
      aiUsageLog: {
        aggregate: jest.fn().mockImplementation(({ where }) =>
          Promise.resolve({ _sum: { creditsUsed: where.user ? opts.studentsUsed ?? 0 : opts.used ?? 0 } }),
        ),
      },
    };
    return { svc: new AiCreditLimitsService(prisma as never), prisma };
  }

  it('does no usage lookups when the school sets no limits', async () => {
    const { svc, prisma } = service({});
    await expect(svc.assertCanUse('s', 'u', 'TEACHER')).resolves.toBeUndefined();
    expect(prisma.aiUsageLog.aggregate).not.toHaveBeenCalled();
  });

  it('lets a teacher under the limit through and stops one at it', async () => {
    await expect(service({ aiCreditLimitPerTeacher: 500 }, { used: 499 }).svc.assertCanUse('s', 'u', 'TEACHER')).resolves.toBeUndefined();
    await expect(service({ aiCreditLimitPerTeacher: 500 }, { used: 500 }).svc.assertCanUse('s', 'u', 'TEACHER')).rejects.toThrow(/used your 500 AI credits/);
  });

  it('checks a fixed-cost action against what is left', async () => {
    await expect(service({ aiCreditLimitPerTeacher: 500 }, { used: 450 }).svc.assertCanUse('s', 'u', 'TEACHER', 100)).rejects.toThrow(/needs 100 AI credits, but you have 50/);
  });

  it('0 turns AI off for that group without counting usage', async () => {
    const { svc, prisma } = service({ aiCreditLimitPerStudent: 0 });
    await expect(svc.assertCanUse('s', 'u', 'STUDENT')).rejects.toThrow(/isn’t turned on for students/);
    expect(prisma.aiUsageLog.aggregate).not.toHaveBeenCalled();
  });

  it('stops students once together they reach their share of the pool', async () => {
    await expect(service({ aiCreditStudentSharePercent: 30 }, { studentsUsed: 2_999 }).svc.assertCanUse('s', 'u', 'STUDENT')).resolves.toBeUndefined();
    await expect(service({ aiCreditStudentSharePercent: 30 }, { studentsUsed: 3_000 }).svc.assertCanUse('s', 'u', 'STUDENT')).rejects.toBeInstanceOf(ForbiddenException);
    // The share never limits staff
    await expect(service({ aiCreditStudentSharePercent: 30 }, { studentsUsed: 9_999 }).svc.assertCanUse('s', 'u', 'TEACHER')).resolves.toBeUndefined();
  });

  it('counts from the later of the credit reset and the term start', async () => {
    const { svc } = service({});
    expect((await svc.periodStart('s', new Date('2026-10-01'))).toISOString()).toBe('2026-09-08T00:00:00.000Z');
  });

  it('ignores a credit reset dated in the future', async () => {
    const { svc, prisma } = service({});
    prisma.subscription.findUnique.mockResolvedValue({ lastCreditReset: new Date('2027-04-27'), startDate: new Date('2026-01-01') });
    expect((await svc.periodStart('s', new Date('2026-10-01'))).toISOString()).toBe('2026-09-08T00:00:00.000Z');
  });
});

describe('saving limits', () => {
  it('accepts limits, "no limit" (null) and exceptions', async () => {
    await expect(
      checkedSettings('curriculum', { aiCreditLimitPerTeacher: null, aiCreditLimitPerStudent: 0, aiCreditStudentSharePercent: 40, aiCreditPersonalLimits: { u1: 2000, u2: null } }),
    ).resolves.toEqual({ aiCreditLimitPerTeacher: null, aiCreditLimitPerStudent: 0, aiCreditStudentSharePercent: 40, aiCreditPersonalLimits: { u1: 2000, u2: null } });
  });

  it.each([
    [{ aiCreditLimitPerTeacher: -5 }],
    [{ aiCreditStudentSharePercent: 0 }],
    [{ aiCreditStudentSharePercent: 150 }],
    [{ aiCreditPersonalLimits: { u1: -1 } }],
    [{ aiCreditPersonalLimits: { u1: 'lots' } }],
  ])('refuses %j', async (body) => {
    await expect(checkedSettings('curriculum', body)).rejects.toThrow();
  });

  it('only allows the listed sign-out times', async () => {
    await expect(checkedSettings('security', { sessionTimeoutMinutes: 30 })).resolves.toEqual({ sessionTimeoutMinutes: 30 });
    await expect(checkedSettings('security', { sessionTimeoutMinutes: 0 })).resolves.toEqual({ sessionTimeoutMinutes: 0 });
    await expect(checkedSettings('security', { sessionTimeoutMinutes: 7 })).rejects.toThrow();
  });
});
