import { BudUsageService, budTokens, dayStart, weekStart } from './bud-usage.service';

describe('Bud usage maths', () => {
  it('counts output tokens 4×', () => {
    expect(budTokens({ prompt_tokens: 2500, completion_tokens: 300 })).toBe(3700);
    expect(budTokens(null)).toBe(0);
  });

  it('starts the day at midnight in Lagos (UTC+1)', () => {
    // 00:30 Lagos on 2026-12-19 is 23:30 UTC on the 18th
    expect(dayStart(new Date('2026-12-18T23:30:00Z')).toISOString()).toBe('2026-12-18T23:00:00.000Z');
    expect(dayStart(new Date('2026-12-18T22:30:00Z')).toISOString()).toBe('2026-12-17T23:00:00.000Z');
  });

  it('starts the week on Monday in Lagos', () => {
    // Saturday 2026-12-19 → Monday 2026-12-14 00:00 Lagos
    expect(weekStart(new Date('2026-12-19T10:00:00Z')).toISOString()).toBe('2026-12-13T23:00:00.000Z');
    // Monday 00:30 Lagos is that Monday
    expect(weekStart(new Date('2026-12-13T23:30:00Z')).toISOString()).toBe('2026-12-13T23:00:00.000Z');
  });
});

describe('BudUsageService.check', () => {
  const future = new Date(Date.now() + 30 * 86_400_000);
  function svc(o: { used?: number; daily?: number; weekly?: number; boost?: number }) {
    const sub = {
      studentId: 's',
      status: 'ACTIVE',
      endDate: future,
      aiCredits: 1_800_000,
      aiCreditsUsed: o.used ?? 0,
      boostTokens: o.boost ?? 0,
      boostUntil: o.boost ? future : null,
      plan: { dailyTokens: 60_000, weeklyTokens: 190_000, name: 'Bud Termly', forSchools: false, interval: 'TERMLY' },
    };
    const sums = [o.daily ?? 0, o.weekly ?? 0];
    let i = 0;
    const prisma: any = {
      budSubscription: { findUnique: jest.fn().mockResolvedValue(sub) },
      budUsage: { aggregate: jest.fn(() => Promise.resolve({ _sum: { budTokens: sums[i++ % 2] } })) },
    };
    return new BudUsageService(prisma, { get: () => undefined } as any);
  }

  it('lets a student under every limit use the plan', async () => {
    await expect(svc({ daily: 1000, weekly: 5000, used: 10_000 }).check('s')).resolves.toEqual({ fromBoost: false });
  });

  it('stops at the daily limit and names it', async () => {
    await expect(svc({ daily: 60_000, weekly: 60_000 }).check('s')).rejects.toMatchObject({ response: { code: 'BUD_LIMIT', limit: 'daily' } });
  });

  it('stops at the weekly limit before the daily one', async () => {
    await expect(svc({ daily: 70_000, weekly: 190_000 }).check('s')).rejects.toMatchObject({ response: { limit: 'weekly' } });
  });

  it('stops when the term allowance is used up', async () => {
    await expect(svc({ used: 1_800_000 }).check('s')).rejects.toMatchObject({ response: { limit: 'term' } });
  });

  it('spends a boost once a limit is reached', async () => {
    await expect(svc({ daily: 60_000, weekly: 60_000, boost: 500_000 }).check('s')).resolves.toEqual({ fromBoost: true });
  });
});
