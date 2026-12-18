import { Injectable, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  ThrottlerGuard,
  ThrottlerModuleOptions,
  ThrottlerStorage,
  ThrottlerRequest,
  ThrottlerLimitDetail,
} from '@nestjs/throttler';
import { createHash } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { Request, Response } from 'express';
import { MetricsService } from '../metrics/metrics.service';

/** The app-wide budget every request draws on (skip it with @SkipThrottle()). */
export const GLOBAL_THROTTLER = 'default';
/** Per minute, across every route: per signed-in user, or per IP for everyone else. */
export const GLOBAL_LIMIT_SIGNED_IN = Number(process.env.RATE_LIMIT_USER_PER_MIN) || 600;
export const GLOBAL_LIMIT_ANONYMOUS = Number(process.env.RATE_LIMIT_IP_PER_MIN) || 300;

/** Body fields that name the account a sign-in style request is about. */
const ACCOUNT_FIELDS = ['emailOrPublicId', 'email', 'publicId', 'phone', 'sessionId', 'token'] as const;

type Identity = { tracker: string; signedIn: boolean; superAdmin: boolean };
const IDENTITY = Symbol('throttleIdentity');

/**
 * Rate limiting for the whole API, in two layers:
 *
 * 1. The app-wide budget (`default`): every request counts, on any route. Signed-in users get
 *    their own bucket (so a school sharing one internet connection isn't one bucket); anyone else
 *    is counted by IP.
 * 2. Route limits (`standard`, `heavy-ai`, `database-intensive`): only on routes or controllers
 *    that ask for one with @Throttle, and each route counts on its own, so browsing the app never
 *    uses up a strict limit like the public apply form's.
 *
 * Who is asking is decided here, from the signed token, because this guard runs before the
 * route's own JwtAuthGuard. The IP is Express's req.ip, which honours 'trust proxy' (set in
 * main.ts): a client-supplied X-Forwarded-For is never trusted on its own.
 */
@Injectable()
export class ThrottlerWithHeadersGuard extends ThrottlerGuard {
  constructor(
    options: ThrottlerModuleOptions,
    storage: ThrottlerStorage,
    reflector: Reflector,
    private readonly metricsService: MetricsService,
  ) {
    super(options, storage, reflector);
  }

  /**
   * A plain @SkipThrottle() means "never limit this route" (webhooks, health, metrics, streams),
   * including limits its controller sets. Left to the library it only skips the app-wide budget,
   * so the Paystack webhook would still be capped by its controller's limit.
   */
  protected async shouldSkip(context: ExecutionContext): Promise<boolean> {
    const skip = this.reflector.getAllAndOverride<boolean>(`THROTTLER:SKIP${GLOBAL_THROTTLER}`, [
      context.getHandler(),
      context.getClass(),
    ]);
    return !!skip;
  }

  protected async handleRequest(props: ThrottlerRequest): Promise<boolean> {
    const { context, throttler } = props;
    const name = throttler.name ?? GLOBAL_THROTTLER;
    const req = context.switchToHttp().getRequest<Request>();
    const who = this.identify(req);
    if (who.superAdmin) return true;

    if (name === GLOBAL_THROTTLER) {
      const limit = this.declares(context, name)
        ? props.limit
        : who.signedIn
          ? GLOBAL_LIMIT_SIGNED_IN
          : GLOBAL_LIMIT_ANONYMOUS;
      return super.handleRequest({ ...props, limit, getTracker: () => who.tracker });
    }

    // Route limits apply only where a route or its controller asks for them
    if (!this.declares(context, name)) return true;

    // A strict limit on a sign-in style route counts per account as well as per IP: guessing one
    // account's password stays limited, while a computer lab of students signing in isn't blocked.
    // Spraying many accounts from one IP is still capped by the app-wide budget.
    const account = who.signedIn ? null : this.accountNamed(req);
    const tracker = account ? `${who.tracker}:acct:${account}` : who.tracker;
    return super.handleRequest({ ...props, getTracker: () => tracker });
  }

  /** The app-wide bucket is shared by all routes; a route limit has a bucket per route. */
  protected generateKey(context: ExecutionContext, tracker: string, name: string): string {
    if (name === GLOBAL_THROTTLER) return `throttle:${name}:${tracker}`;
    return `throttle:${name}:${context.getClass().name}.${context.getHandler().name}:${tracker}`;
  }

  protected async throwThrottlingException(context: ExecutionContext, detail: ThrottlerLimitDetail): Promise<void> {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    // The library reports these in seconds already
    const retryAfter = Math.max(1, Math.ceil(detail.timeToBlockExpire || detail.timeToExpire));
    res.setHeader('Retry-After', retryAfter.toString());
    this.metricsService.throttlerRejectedRequestsTotal.inc({
      tier: detail.key.split(':')[1] || 'unknown',
      // The route pattern, not the URL: ids in URLs would explode the metric's labels
      route: (req as any).route?.path ?? 'unknown',
    });
    await super.throwThrottlingException(context, detail);
  }

  /** Does this route or its controller set this limit with @Throttle (even as `{}`)? */
  private declares(context: ExecutionContext, name: string): boolean {
    const key = `THROTTLER:LIMIT${name}`;
    return Reflect.hasMetadata(key, context.getHandler()) || Reflect.hasMetadata(key, context.getClass());
  }

  private identify(req: Request): Identity {
    const cached = (req as any)[IDENTITY] as Identity | undefined;
    if (cached) return cached;
    let who: Identity = { tracker: `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`, signedIn: false, superAdmin: false };
    const auth = req.headers.authorization;
    const secret = process.env.JWT_SECRET;
    if (auth?.startsWith('Bearer ') && secret) {
      try {
        // Verified, not just decoded: a made-up token must not buy a fresh bucket
        const payload = jwt.verify(auth.slice(7), secret) as jwt.JwtPayload;
        if (payload?.sub) {
          who = { tracker: `user:${payload.sub}`, signedIn: true, superAdmin: payload.role === 'SUPER_ADMIN' };
        }
      } catch {
        // Expired or bad token: counted by IP like any visitor; the route's own guard rejects it
      }
    }
    (req as any)[IDENTITY] = who;
    return who;
  }

  private accountNamed(req: Request): string | null {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object') return null;
    for (const field of ACCOUNT_FIELDS) {
      const v = body[field];
      if (typeof v === 'string' && v.trim()) {
        return createHash('sha256').update(v.trim().toLowerCase()).digest('hex').slice(0, 16);
      }
    }
    return null;
  }
}
