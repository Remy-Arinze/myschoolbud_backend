import { createHmac, randomInt, timingSafeEqual } from 'crypto';

/**
 * One-time sign-in and password codes.
 *
 * Codes are stored as a keyed hash, never as the code itself: someone who reads the
 * database (a backup, a leaked dump) cannot sign in with a live code. The key is a
 * server secret, so the 1,000,000 possible codes can't be tried offline either.
 */

const PREFIX = 'h1:';

/** A 6-digit code from a secure random source. */
export function generateOtpCode(): string {
  return randomInt(100000, 1000000).toString();
}

function secret(): string {
  const key = process.env.OTP_HASH_SECRET || process.env.JWT_SECRET;
  if (!key) throw new Error('OTP_HASH_SECRET or JWT_SECRET must be set to store sign-in codes');
  return key;
}

/** What goes in the database for a code. `salt` is the code's own session id. */
export function hashOtpCode(code: string, salt: string): string {
  return PREFIX + createHmac('sha256', secret()).update(`${salt}:${code.trim()}`).digest('hex');
}

/** Whether `code` matches what was stored. Codes stored before hashing (plain) still match until they expire. */
export function otpCodeMatches(stored: string, code: string, salt: string): boolean {
  if (!stored || !code) return false;
  if (!stored.startsWith(PREFIX)) return stored === code.trim();
  const a = Buffer.from(stored);
  const b = Buffer.from(hashOtpCode(code, salt));
  return a.length === b.length && timingSafeEqual(a, b);
}
