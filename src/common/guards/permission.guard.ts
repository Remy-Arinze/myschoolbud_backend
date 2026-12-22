import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { authCache } from '../../auth/auth-cache';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../database/prisma.service';
import { UserWithContext } from '../../auth/types/user-with-context.type';
import { OPEN_TO_KEY, PERMISSION_KEY } from '../decorators/permission.decorator';
import { ROLES_KEY } from '../decorators/roles.decorator';
import {
  PermissionResource,
  PermissionType,
  hasPrincipalAccess,
} from '../../schools/dto/permission.dto';

export const VIEW_ONLY_MESSAGE =
  'You can look things up, but changes are paused: your school is on the Free plan, which has two admin seats. Ask your principal to renew to make changes again.';

const AREA: Record<string, string> = {
  OVERVIEW: 'the overview', ANALYTICS: 'reports', SUBSCRIPTIONS: 'the plan', STUDENTS: 'students', STAFF: 'staff',
  CLASSES: 'classes', SUBJECTS: 'subjects', TIMETABLES: 'timetables', CALENDAR: 'the calendar', ADMISSIONS: 'admissions',
  SESSIONS: 'terms and school years', EVENTS: 'the calendar', GRADES: 'results', CURRICULUM: 'schemes of work',
  SCHEME_OF_WORK: 'schemes of work', RESOURCES: 'class resources', TRANSFERS: 'transfers', INTEGRATIONS: 'integrations',
  SETTINGS: 'settings', BURSARY: 'Bursary', CLEARANCE: 'clearance',
};

/** "You can't change students. Ask your principal for access." */
export function noAccessMessage(resource: string, type: string) {
  const area = AREA[resource] ?? 'this';
  const verb = type === 'READ' ? 'see' : type === 'WRITE' ? 'change' : 'manage';
  return `You can't ${verb} ${area}. Ask your principal to give you access.`;
}

@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredPermission = this.reflector.get<{
      resource: PermissionResource;
      type: PermissionType;
    }>(PERMISSION_KEY, context.getHandler());

    // If no permission required, allow access
    if (!requiredPermission) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const user: UserWithContext = request.user;

    // Super admin has all permissions
    if (user.role === 'SUPER_ADMIN') {
      return true;
    }

    // For school admins, check permissions
    if (user.role === 'SCHOOL_ADMIN') {
      const schoolId = request.schoolId || user.currentSchoolId;

      if (!schoolId) {
        throw new ForbiddenException('School context required');
      }

      // Find the admin profile: the JWT strategy loaded it earlier in this same request.
      const loaded = (user as { schoolAdmins?: Array<{ id: string; schoolId: string; accessTier: string | null; billingSuspended?: boolean }> }).schoolAdmins;
      const admin = Array.isArray(loaded)
        ? loaded.find((a) => a.schoolId === schoolId) ?? null
        : await this.prisma.schoolAdmin.findFirst({
        where: {
          userId: user.id,
          schoolId: schoolId,
        },
        select: { id: true, accessTier: true, billingSuspended: true },
      });

      if (!admin) {
        throw new ForbiddenException('Admin profile not found');
      }

      // Principal-tier admins bypass the permission tables. Read the stored
      // tier, never the title — a typed title must not decide authority.
      if (hasPrincipalAccess(admin)) {
        return true;
      }

      // Beyond the Free plan's admin seats: everything they hold becomes view-only
      if ((admin as { billingSuspended?: boolean }).billingSuspended && requiredPermission.type !== PermissionType.READ) {
        throw new ForbiddenException({ code: 'VIEW_ONLY', message: VIEW_ONLY_MESSAGE });
      }

      // Everything this admin holds, once per few seconds (cleared on any permission change).
      const held = await authCache.get(`perms:${admin.id}`, async () => {
        const rows = await this.prisma.staffPermission.findMany({
          where: { adminId: admin.id },
          select: { permission: { select: { resource: true, type: true } } },
        });
        return rows.map((r) => `${r.permission.resource}:${r.permission.type}`);
      });

      // ADMIN on a resource covers everything; WRITE covers READ.
      const allowedTypes: PermissionType[] = [PermissionType.ADMIN];
      if (requiredPermission.type === PermissionType.WRITE) {
        allowedTypes.push(PermissionType.WRITE);
      } else if (requiredPermission.type === PermissionType.READ) {
        allowedTypes.push(PermissionType.WRITE, PermissionType.READ);
      }
      const hasPermission = allowedTypes.some((t) => held.includes(`${requiredPermission.resource}:${t}`));

      if (!hasPermission) {
        throw new ForbiddenException({ code: 'NO_ACCESS', message: noAccessMessage(requiredPermission.resource, requiredPermission.type) });
      }

      return true;
    }

    // Teachers and students only reach admin routes marked for them (their service decides the rest)
    if (user.role === 'TEACHER' || user.role === 'STUDENT') {
      const targets = [context.getHandler(), context.getClass()];
      const openTo = this.reflector.getAllAndOverride<string[]>(OPEN_TO_KEY, targets) ?? [];
      const roles = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, targets) ?? [];
      if (openTo.includes(user.role) || roles.includes(user.role)) return true;
      throw new ForbiddenException({ code: 'NO_ACCESS', message: 'This is only for your school’s admins.' });
    }

    // For other roles, deny by default
    throw new ForbiddenException('Permission denied');
  }
}
