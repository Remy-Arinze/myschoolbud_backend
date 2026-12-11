import { CallHandler, ExecutionContext, ForbiddenException, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { isSchoolOwnerRole } from '../../schools/dto/permission.dto';

const SECTION_NAME: Record<string, string> = { PRIMARY: 'Primary', SECONDARY: 'Secondary', TERTIARY: 'Tertiary' };

type AdminRow = { schoolId: string; schoolType?: string | null; role?: string | null; isOwner?: boolean };

/**
 * An admin assigned to one section (e.g. Secondary) only ever works in that section.
 * The dashboard locks its section switcher for them; this makes the server agree:
 *  - a request naming another section (`schoolType` in the query or body) is refused;
 *  - a request naming none is scoped to the admin's section, so "all sections" never leaks.
 * The school owner, and admins with no section, are not restricted.
 *
 * Runs after the auth guards (so `req.user` is loaded) and before validation pipes.
 */
@Injectable()
export class SectionScopeInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== 'http') return next.handle();
    const req = ctx.switchToHttp().getRequest();
    const section = scopedSection(req);
    if (!section) return next.handle();

    const asked = pick(req.query?.schoolType) ?? pick(isPlainObject(req.body) ? req.body.schoolType : undefined);
    if (asked && asked.toUpperCase() !== section) {
      throw new ForbiddenException(
        `You manage the ${SECTION_NAME[section] ?? section} section only. Ask the school owner for access to ${SECTION_NAME[asked.toUpperCase()] ?? asked}.`,
      );
    }

    // Fill in the admin's section where the request left it out. Express 5's `req.query` is a getter,
    // so shadow it with a plain copy. Body keys a DTO doesn't declare are stripped by the whitelist.
    if (!pick(req.query?.schoolType)) {
      Object.defineProperty(req, 'query', { value: { ...(req.query ?? {}), schoolType: section }, writable: true, configurable: true });
    }
    if (isPlainObject(req.body) && !pick(req.body.schoolType)) {
      req.body.schoolType = section;
    }
    return next.handle();
  }
}

/** The section this request's admin is locked to, or null when they're not locked. */
export function scopedSection(req: any): string | null {
  const user = req?.user;
  if (!user || user.role !== 'SCHOOL_ADMIN') return null;
  const schoolId: string | undefined = req.params?.schoolId || req.schoolId || user.currentSchoolId || user.schoolId;
  const admins: AdminRow[] = Array.isArray(user.schoolAdmins) ? user.schoolAdmins : [];
  const admin = (schoolId && admins.find((a) => a.schoolId === schoolId)) || (admins.length === 1 ? admins[0] : undefined);
  if (!admin?.schoolType) return null;
  if (admin.isOwner || isSchoolOwnerRole(admin.role)) return null;
  return admin.schoolType.toUpperCase();
}

function pick(v: unknown): string | undefined {
  if (Array.isArray(v)) v = v[0];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
