import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { PlanPausedException } from '../../subscriptions/plan-access';

/** Things a view-only admin may still do: their own sign-in and settings, notifications, nudging the principal. */
const STILL_ALLOWED = [
  /\/auth\//,
  /\/notifications?(\/|$|\?)/,
  /\/push\//,
  /\/subscriptions\/billing\/remind-principal/,
  /\/users\/me(\/|$|\?)/,
  /\/profile(\/|$|\?)/,
];

/**
 * When a school moves to Free, admins beyond Free's seats (never a principal or the owner)
 * become view-only: they still sign in and look things up, but can't change anything until the
 * school renews. The flag is on their admin profile (`billingSuspended`), already loaded with the
 * signed-in user, so this costs no database read.
 *
 * Runs after the auth guards, so `req.user` is loaded.
 */
@Injectable()
export class ViewOnlyAdminInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== 'http') return next.handle();
    const req = ctx.switchToHttp().getRequest();
    if (isViewOnlyRequest(req)) {
      throw new PlanPausedException(
        'You can look things up, but changes are paused: your school is on the Free plan, which has two admin seats. ' +
          'Ask your principal to renew to make changes again.',
      );
    }
    return next.handle();
  }
}

export function isViewOnlyRequest(req: any): boolean {
  const method = String(req?.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  const user = req?.user;
  if (!user || user.role !== 'SCHOOL_ADMIN') return false;
  const admins: Array<{ id: string; schoolId: string; billingSuspended?: boolean }> = Array.isArray(user.schoolAdmins) ? user.schoolAdmins : [];
  const admin =
    admins.find((a) => a.id === user.currentProfileId) ??
    admins.find((a) => a.schoolId === (user.currentSchoolId || user.schoolId));
  if (!admin?.billingSuspended) return false;
  const url = String(req.originalUrl ?? req.url ?? '');
  return !STILL_ALLOWED.some((re) => re.test(url));
}
