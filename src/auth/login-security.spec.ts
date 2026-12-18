import { HttpException } from '@nestjs/common';
import { generateOtpCode, hashOtpCode, otpCodeMatches } from './otp-code.util';
import { LoginLock, LOGIN_LOCK_S, LOGIN_MAX_FAILURES } from './login-lock';

describe('sign-in codes', () => {
  beforeAll(() => {
    process.env.OTP_HASH_SECRET = 'test-secret';
  });

  it('makes 6-digit codes', () => {
    for (let i = 0; i < 200; i++) expect(generateOtpCode()).toMatch(/^\d{6}$/);
  });

  it('stores a hash, not the code', () => {
    const stored = hashOtpCode('123456', 'session-a');
    expect(stored).not.toContain('123456');
    expect(stored.startsWith('h1:')).toBe(true);
  });

  it('matches the right code for the right session only', () => {
    const stored = hashOtpCode('123456', 'session-a');
    expect(otpCodeMatches(stored, '123456', 'session-a')).toBe(true);
    expect(otpCodeMatches(stored, ' 123456 ', 'session-a')).toBe(true);
    expect(otpCodeMatches(stored, '123457', 'session-a')).toBe(false);
    expect(otpCodeMatches(stored, '123456', 'session-b')).toBe(false);
    expect(otpCodeMatches(stored, '', 'session-a')).toBe(false);
  });

  it('still accepts codes stored plain before the change', () => {
    expect(otpCodeMatches('654321', '654321', 'any')).toBe(true);
    expect(otpCodeMatches('654321', '111111', 'any')).toBe(false);
  });
});

describe('sign-in lock (memory, no Redis)', () => {
  it('locks after the limit, per sign-in name, and lifts after the lock time', async () => {
    const lock = new LoginLock();
    const t0 = 1_000_000;
    for (let i = 1; i < LOGIN_MAX_FAILURES; i++) {
      await lock.recordFailure('Head@School.ng', t0);
      await expect(lock.assertOpen('head@school.ng', t0)).resolves.toBeUndefined();
    }
    await lock.recordFailure('head@school.ng', t0);
    await expect(lock.assertOpen('HEAD@school.ng', t0)).rejects.toBeInstanceOf(HttpException);
    await expect(lock.assertOpen('other@school.ng', t0)).resolves.toBeUndefined();
    await expect(lock.assertOpen('head@school.ng', t0 + LOGIN_LOCK_S * 1000 + 1)).resolves.toBeUndefined();
  });

  it('a right password clears the count', async () => {
    const lock = new LoginLock();
    for (let i = 1; i < LOGIN_MAX_FAILURES; i++) await lock.recordFailure('a@b.ng');
    await lock.clear('a@b.ng');
    await lock.recordFailure('a@b.ng');
    await expect(lock.assertOpen('a@b.ng')).resolves.toBeUndefined();
  });

  it('answers 429 with minutes left', async () => {
    const lock = new LoginLock();
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) await lock.recordFailure('x@y.ng');
    const err = await lock.assertOpen('x@y.ng').catch((e) => e);
    expect(err.getStatus()).toBe(429);
    expect(String(err.message)).toMatch(/15 minutes/);
  });
});
