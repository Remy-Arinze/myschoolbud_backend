import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { UserWithContext } from '../../auth/types/user-with-context.type';

/**
 * Guard that enforces school-level data isolation
 *
 * For SCHOOL_ADMIN and TEACHER:
 * - Extracts schoolId from JWT (set at login based on public ID used)
 * - Verifies user has access to that school
 * - Attaches schoolId to request for use in services/repositories
 *
 * For SUPER_ADMIN:
 * - Allows access to any school (no restrictions)
 *
 * For STUDENT:
 * - Extracts schoolId from JWT (set at login based on active enrollment)
 * - If no schoolId in JWT, tries to find active enrollment
 * - A school's pages need an active enrollment there (one school at a time)
 * - With no school in the JWT, still let in: their own records live under students/me
 */
@Injectable()
export class SchoolDataAccessGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user: UserWithContext = request.user;
    const requestedSchoolId = request.params?.schoolId || request.body?.schoolId;

    // ✅ Super admin can access any school - no school context needed
    // Super admin JWT will NOT have schoolId (they log in with email)
    if (user.role === 'SUPER_ADMIN') {
      // Super admin can optionally specify schoolId in request to access specific school
      // If not specified, they can still access (for global operations)
      if (requestedSchoolId) {
        request.schoolId = requestedSchoolId;
      }
      // ✅ No schoolId restriction for super admin
      return true;
    }

    // ✅ Use schoolId from JWT (logged-in school context)
    // Note: SUPER_ADMIN won't have schoolId (they log in with email, not public ID)
    const userSchoolId = user.currentSchoolId;

    if (!userSchoolId) {
      // This code path should only be reached for non-SUPER_ADMIN roles
      // (SUPER_ADMIN is already handled above at line 32)

      // ✅ STUDENT: If no schoolId in JWT, try to find active enrollment
      if (user.role === 'STUDENT') {
        const student = await this.prisma.student.findUnique({
          where: { userId: user.id },
          include: {
            enrollments: {
              where: { isActive: true },
              orderBy: { enrollmentDate: 'desc' },
              take: 1,
            },
          },
        });

        const currentSchoolId = student?.enrollments[0]?.schoolId ?? null;
        // A school's own pages only for the school they study at now
        if (requestedSchoolId && requestedSchoolId !== currentSchoolId) {
          throw new ForbiddenException('You can only access data from your own school');
        }
        if (currentSchoolId) request.schoolId = currentSchoolId;
        // Student with no active enrollment - can still access transcripts
        return true;
      }

      // For SCHOOL_ADMIN/TEACHER, this means they logged in with email (legacy/backward compat)
      // Fallback: Try to extract from relations (for backward compatibility)
      const fallbackSchoolId = await this.extractSchoolIdFromUser(user);
      if (!fallbackSchoolId) {
        throw new ForbiddenException('User is not associated with any school');
      }
      request.schoolId = fallbackSchoolId;
      return true;
    }

    // ✅ Verify user belongs to the school they're trying to access
    if (requestedSchoolId && requestedSchoolId !== userSchoolId) {
      throw new ForbiddenException('You can only access data from your own school');
    }

    // ✅ Verify the schoolId in JWT is valid for this user
    // The JWT strategy loaded this user's admin and teacher profiles moments ago, in this same request,
    // from the sign-in cache: at most 15s old and cleared by any write to those tables (auth-cache.ts),
    // so a teacher removed from the school loses access on their next request.
    const loaded = user as { schoolAdmins?: Array<{ schoolId: string }>; teacherProfiles?: Array<{ schoolId: string }> };
    const holds = (rows?: Array<{ schoolId: string }>) => Array.isArray(rows) && rows.some((r) => r.schoolId === userSchoolId);
    const isValidSchool =
      (user.role === 'SCHOOL_ADMIN' && holds(loaded.schoolAdmins)) || (user.role === 'TEACHER' && holds(loaded.teacherProfiles))
        ? true
        : await this.verifyUserSchoolAccess(user.id, userSchoolId, user.role);
    if (!isValidSchool) {
      throw new ForbiddenException('Invalid school context');
    }

    // Attach school context to request
    request.schoolId = userSchoolId;
    return true;
  }

  private async verifyUserSchoolAccess(
    userId: string,
    schoolId: string,
    role: string
  ): Promise<boolean> {
    // For STUDENT, verify they study at this school now: one enrollment at a time. Records from
    // schools they've left reach them through their own account (students/me/...), not a school's pages.
    if (role === 'STUDENT') {
      const enrollment = await this.prisma.enrollment.findFirst({
        where: { schoolId, isActive: true, student: { userId } },
        select: { id: true },
      });
      return !!enrollment;
    }

    // For SCHOOL_ADMIN/TEACHER, verify they have a profile in this school (both asked at once)
    const [schoolAdmin, teacher] = await Promise.all([
      this.prisma.schoolAdmin.findFirst({ where: { userId, schoolId }, select: { id: true } }),
      this.prisma.teacher.findFirst({ where: { userId, schoolId }, select: { id: true } }),
    ]);
    return !!schoolAdmin || !!teacher;
  }

  private async extractSchoolIdFromUser(user: UserWithContext): Promise<string | null> {
    // Fallback method - only used if JWT doesn't have schoolId
    // Fetch school admin relation if user is SCHOOL_ADMIN
    if (user.role === 'SCHOOL_ADMIN') {
      const schoolAdmin = await this.prisma.schoolAdmin.findFirst({
        where: { userId: user.id },
        select: { schoolId: true },
      });
      if (schoolAdmin) {
        return schoolAdmin.schoolId;
      }
    }
    
    // Fetch teacher profile relation if user is TEACHER
    if (user.role === 'TEACHER') {
      const teacher = await this.prisma.teacher.findFirst({
        where: { userId: user.id },
        select: { schoolId: true },
      });
      if (teacher) {
        return teacher.schoolId;
      }
    }
    
    return null;
  }
}
