import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { authCache } from '../../auth/auth-cache';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../database/prisma.service';
import { UserWithContext } from '../../auth/types/user-with-context.type';
import { PERMISSION_KEY } from '../decorators/permission.decorator';
import {
  PermissionResource,
  PermissionType,
  hasPrincipalAccess,
} from '../../schools/dto/permission.dto';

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
      const loaded = (user as { schoolAdmins?: Array<{ id: string; schoolId: string; accessTier: string | null }> }).schoolAdmins;
      const admin = Array.isArray(loaded)
        ? loaded.find((a) => a.schoolId === schoolId) ?? null
        : await this.prisma.schoolAdmin.findFirst({
        where: {
          userId: user.id,
          schoolId: schoolId,
        },
        select: { id: true, accessTier: true },
      });

      if (!admin) {
        throw new ForbiddenException('Admin profile not found');
      }

      // Principal-tier admins bypass the permission tables. Read the stored
      // tier, never the title — a typed title must not decide authority.
      if (hasPrincipalAccess(admin)) {
        return true;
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
        throw new ForbiddenException(
          `You do not have ${requiredPermission.type} permission for ${requiredPermission.resource}`
        );
      }

      return true;
    }

    // TEACHER role: Teachers have their own authorization logic in services
    // They don't use the admin permission system
    if (user.role === 'TEACHER') {
      return true;
    }

    // STUDENT role: Students have their own access controls
    if (user.role === 'STUDENT') {
      return true;
    }

    // For other roles, deny by default
    throw new ForbiddenException('Permission denied');
  }
}
