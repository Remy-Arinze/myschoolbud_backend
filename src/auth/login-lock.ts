import { HttpException, HttpStatus } from '@nestjs/common';
import type { RedisService } from '../common/redis/redis.service';

/**
 * Locks an account's sign-in after repeated wrong passwords, so a password can't be guessed
 * by trying many. Counted per sign-in name (email or Schoolbud ID), whether or not it exists,
 * so the lock gives nothing away about which accounts are real.
 *
 * Uses Redis when it is up (shared across servers); otherwise memory on this server.
 */
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_FAILURE_WINDOW_S = 15 * 60;
export const LOGIN_LOCK_S = 15 * 60;

type Entry = { count: number; until: number };

export class LoginLock {
  private readonly memory = new Map<string, Entry>();

  constructor(private readonly redis?: RedisService) {}

  private key(name: string) {
    return name.trim().toLowerCase();
  }

  /** Throws 429 while the name is locked. */
  async assertOpen(name: string, now = Date.now()): Promise<void> {
    const k = this.key(name);
    let left = await this.redis?.ttlSeconds(`login:lock:${k}`);
    if (left == null) {
      const e = this.memory.get(`lock:${k}`);
      left = e && e.until > now ? Math.ceil((e.until - now) / 1000) : 0;
    }
    if (left > 0) {
      const mins = Math.max(1, Math.ceil(left / 60));
      throw new HttpException(
        `Too many wrong passwords. Sign-in for this account is paused for ${mins} minute${mins === 1 ? '' : 's'}. You can reset your password instead.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /** Counts a wrong password; locks the name when it reaches the limit. Returns the count. */
  async recordFailure(name: string, now = Date.now()): Promise<number> {
    const k = this.key(name);
    let n = await this.redis?.incrWithTtl(`login:fail:${k}`, LOGIN_FAILURE_WINDOW_S);
    if (n == null) {
      const e = this.memory.get(`fail:${k}`);
      const live = e && e.until > now ? e : { count: 0, until: now + LOGIN_FAILURE_WINDOW_S * 1000 };
      live.count += 1;
      this.memory.set(`fail:${k}`, live);
      n = live.count;
      this.prune(now);
    }
    if (n >= LOGIN_MAX_FAILURES) {
      const locked = await this.redis?.setFlag(`login:lock:${k}`, LOGIN_LOCK_S);
      if (!locked) this.memory.set(`lock:${k}`, { count: n, until: now + LOGIN_LOCK_S * 1000 });
      await this.redis?.del(`login:fail:${k}`);
      this.memory.delete(`fail:${k}`);
    }
    return n;
  }

  /** A right password clears the count. */
  async clear(name: string): Promise<void> {
    const k = this.key(name);
    await this.redis?.del(`login:fail:${k}`);
    this.memory.delete(`fail:${k}`);
  }

  private prune(now: number) {
    if (this.memory.size < 5000) return;
    for (const [key, e] of this.memory) if (e.until <= now) this.memory.delete(key);
  }
}
