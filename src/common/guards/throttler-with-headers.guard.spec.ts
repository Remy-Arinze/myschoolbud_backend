import { Reflector } from '@nestjs/core';
import { SkipThrottle, Throttle, ThrottlerException, ThrottlerStorageService } from '@nestjs/throttler';
import * as jwt from 'jsonwebtoken';
import { GLOBAL_LIMIT_ANONYMOUS, ThrottlerWithHeadersGuard } from './throttler-with-headers.guard';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

@Throttle({ standard: {} })
class Routes {
  browse() {}
  @Throttle({ standard: { limit: 3, ttl: 60_000 } })
  apply() {}
  @Throttle({ standard: { limit: 2, ttl: 60_000 } })
  login() {}
  @SkipThrottle()
  webhook() {}
}
class Plain {
  page() {}
}

const sign = (sub: string, role = 'SCHOOL_ADMIN') => `Bearer ${jwt.sign({ sub, role }, process.env.JWT_SECRET!)}`;

async function makeGuard() {
  const metrics: any = { throttlerRejectedRequestsTotal: { inc: jest.fn() } };
  const storage = new ThrottlerStorageService();
  const guard = new ThrottlerWithHeadersGuard(
    {
      throttlers: [
        { name: 'default', ttl: 60_000, limit: GLOBAL_LIMIT_ANONYMOUS },
        { name: 'standard', ttl: 60_000, limit: 300 },
        { name: 'heavy-ai', ttl: 60_000, limit: 1 },
      ],
    },
    storage,
    new Reflector(),
    metrics,
  );
  await guard.onModuleInit();
  return { guard, storage };
}

function ctx(cls: any, method: string, req: { ip?: string; headers?: Record<string, string>; body?: any }) {
  const request = { ip: '1.1.1.1', headers: {}, body: {}, socket: {}, ...req };
  const response = { header: jest.fn(), setHeader: jest.fn() };
  return {
    getHandler: () => cls.prototype[method],
    getClass: () => cls,
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as any;
}

const hit = (guard: ThrottlerWithHeadersGuard, c: any) => guard.canActivate(c);

describe('ThrottlerWithHeadersGuard', () => {
  let storage: ThrottlerStorageService;
  afterEach(() => storage?.onApplicationShutdown());

  it('browsing other pages never uses up a strict route limit', async () => {
    const made = await makeGuard();
    storage = made.storage;
    for (let i = 0; i < 20; i++) await hit(made.guard, ctx(Routes, 'browse', {}));
    for (let i = 0; i < 3; i++) await expect(hit(made.guard, ctx(Routes, 'apply', {}))).resolves.toBe(true);
    await expect(hit(made.guard, ctx(Routes, 'apply', {}))).rejects.toBeInstanceOf(ThrottlerException);
  });

  it('a faked X-Forwarded-For header does not buy a fresh bucket', async () => {
    const made = await makeGuard();
    storage = made.storage;
    for (let i = 0; i < 3; i++) await hit(made.guard, ctx(Routes, 'apply', { headers: { 'x-forwarded-for': `9.9.9.${i}` } }));
    await expect(hit(made.guard, ctx(Routes, 'apply', { headers: { 'x-forwarded-for': '8.8.8.8' } }))).rejects.toBeInstanceOf(ThrottlerException);
  });

  it('signed-in users on one shared connection each get their own bucket', async () => {
    const made = await makeGuard();
    storage = made.storage;
    for (let i = 0; i < 3; i++) await hit(made.guard, ctx(Routes, 'apply', { headers: { authorization: sign('teacher-1') } }));
    await expect(hit(made.guard, ctx(Routes, 'apply', { headers: { authorization: sign('teacher-1') } }))).rejects.toBeInstanceOf(ThrottlerException);
    await expect(hit(made.guard, ctx(Routes, 'apply', { headers: { authorization: sign('teacher-2') } }))).resolves.toBe(true);
  });

  it('a forged token is treated as an anonymous visitor', async () => {
    const made = await makeGuard();
    storage = made.storage;
    const forged = `Bearer ${jwt.sign({ sub: 'x' }, 'not-the-secret')}`;
    for (let i = 0; i < 3; i++) await hit(made.guard, ctx(Routes, 'apply', { headers: { authorization: forged } }));
    await expect(hit(made.guard, ctx(Routes, 'apply', {}))).rejects.toBeInstanceOf(ThrottlerException);
  });

  it('sign-in limits count per account: one account is capped, a lab of students is not', async () => {
    const made = await makeGuard();
    storage = made.storage;
    const login = (who: string) => hit(made.guard, ctx(Routes, 'login', { body: { emailOrPublicId: who, password: 'x' } }));
    await login('ada');
    await login('ADA ');
    await expect(login('ada')).rejects.toBeInstanceOf(ThrottlerException);
    for (let i = 0; i < 10; i++) await expect(login(`student-${i}`)).resolves.toBe(true);
  });

  it('applies the app-wide budget on every route, even ones with no @Throttle', async () => {
    const made = await makeGuard();
    storage = made.storage;
    for (let i = 0; i < GLOBAL_LIMIT_ANONYMOUS; i++) await hit(made.guard, ctx(Plain, 'page', { ip: '2.2.2.2' }));
    await expect(hit(made.guard, ctx(Plain, 'page', { ip: '2.2.2.2' }))).rejects.toBeInstanceOf(ThrottlerException);
    await expect(hit(made.guard, ctx(Plain, 'page', { ip: '3.3.3.3' }))).resolves.toBe(true);
  });

  it('route limits only apply where a route asks for them', async () => {
    const made = await makeGuard();
    storage = made.storage;
    // heavy-ai is 1/min in this setup, but Plain never asks for it
    for (let i = 0; i < 5; i++) await expect(hit(made.guard, ctx(Plain, 'page', {}))).resolves.toBe(true);
  });

  it('@SkipThrottle routes and super admins are not limited', async () => {
    const made = await makeGuard();
    storage = made.storage;
    for (let i = 0; i < GLOBAL_LIMIT_ANONYMOUS + 5; i++) await hit(made.guard, ctx(Routes, 'webhook', { ip: '4.4.4.4' }));
    for (let i = 0; i < 5; i++) await expect(hit(made.guard, ctx(Routes, 'apply', { headers: { authorization: sign('boss', 'SUPER_ADMIN') } }))).resolves.toBe(true);
  });
});
