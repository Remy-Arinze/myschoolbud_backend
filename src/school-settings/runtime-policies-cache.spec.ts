import { runtimePoliciesCache } from './runtime-policies-cache';

describe('runtimePoliciesCache', () => {
  beforeEach(() => runtimePoliciesCache.clear());

  it('loads once per school and shares concurrent callers', async () => {
    const load = jest.fn().mockResolvedValue({ v: 1 });
    const [a, b] = await Promise.all([runtimePoliciesCache.get('s1', load), runtimePoliciesCache.get('s1', load)]);
    expect(a).toEqual({ v: 1 });
    expect(b).toBe(a);
    await runtimePoliciesCache.get('s1', load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('reloads after a settings write clears it', async () => {
    const load = jest.fn().mockResolvedValueOnce({ v: 1 }).mockResolvedValueOnce({ v: 2 });
    await runtimePoliciesCache.get('s1', load);
    runtimePoliciesCache.clear();
    expect(await runtimePoliciesCache.get('s1', load)).toEqual({ v: 2 });
  });

  it('does not keep a failed load', async () => {
    const load = jest.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce({ v: 1 });
    await expect(runtimePoliciesCache.get('s1', load)).rejects.toThrow('db down');
    expect(await runtimePoliciesCache.get('s1', load)).toEqual({ v: 1 });
  });

  it('does not keep a load that a write overtook', async () => {
    let finish!: (v: unknown) => void;
    const slow = jest.fn(() => new Promise((r) => (finish = r)));
    const pending = runtimePoliciesCache.get('s1', slow);
    runtimePoliciesCache.clear(); // an admin saved settings while the old values were loading
    finish({ v: 'old' });
    await pending;
    const fresh = jest.fn().mockResolvedValue({ v: 'new' });
    expect(await runtimePoliciesCache.get('s1', fresh)).toEqual({ v: 'new' });
  });
});
