import { authCache } from './auth-cache';

describe('authCache', () => {
  beforeEach(() => authCache.clear());

  it('runs one load for requests that arrive together', async () => {
    let calls = 0;
    const load = () => new Promise<number>((r) => { calls += 1; setTimeout(() => r(7), 10); });
    const results = await Promise.all(Array.from({ length: 20 }, () => authCache.get('user:a', load)));
    expect(results).toEqual(Array(20).fill(7));
    expect(calls).toBe(1);
  });

  it('does not keep a result loaded before a clear', async () => {
    let n = 0;
    const load = () => new Promise<number>((r) => { n += 1; const v = n; setTimeout(() => r(v), 10); });
    const first = authCache.get('user:b', load);
    authCache.clear();
    await first;
    expect(await authCache.get('user:b', load)).toBe(2);
  });

  it('lets a failed load be retried', async () => {
    await expect(authCache.get('user:c', () => Promise.reject(new Error('down')))).rejects.toThrow('down');
    expect(await authCache.get('user:c', async () => 3)).toBe(3);
  });
});
