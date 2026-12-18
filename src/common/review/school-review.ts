import { applyDecorators, CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UseGuards } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../database/prisma.service';

/**
 * A newly registered school uses its dashboard while a super admin reviews it.
 * Setting up inside the school is open. Anything public, anything involving money and
 * anything that reaches people outside the school waits until the school is verified.
 * Rejected schools stay fully blocked at login.
 */

/** How many people a school under review can add, so it can try Schoolbud without loading a whole school. */
export const REVIEW_CAPS = { staff: 10, students: 50 } as const;

export const UNDER_REVIEW = 'UNAPPROVED';
export const SCHOOL_UNDER_REVIEW = 'SCHOOL_UNDER_REVIEW';

export class SchoolUnderReviewException extends ForbiddenException {
  constructor(message: string) {
    super({ statusCode: 403, error: SCHOOL_UNDER_REVIEW, message });
  }
}

export async function isUnderReview(prisma: PrismaService, schoolId: string) {
  const school = await prisma.school.findUnique({ where: { id: schoolId }, select: { registrationStatus: true } });
  return school?.registrationStatus === UNDER_REVIEW;
}

/**
 * Refuse to add more staff or students than a school under review may have.
 * Cheap for verified schools: one indexed read.
 */
export async function assertReviewRoom(prisma: PrismaService, schoolId: string, kind: keyof typeof REVIEW_CAPS, adding = 1) {
  if (!(await isUnderReview(prisma, schoolId))) return;
  const cap = REVIEW_CAPS[kind];
  const have =
    kind === 'students'
      ? await prisma.enrollment.count({ where: { schoolId, isActive: true } })
      : (
          await Promise.all([
            prisma.teacher.count({ where: { schoolId } }),
            prisma.schoolAdmin.count({ where: { schoolId } }),
          ])
        ).reduce((a, b) => a + b, 0);
  if (have + adding > cap) {
    throw new SchoolUnderReviewException(
      `While your school is under review you can add up to ${cap} ${kind === 'staff' ? 'staff (admins and teachers together)' : 'students'}. ` +
        'The limit lifts as soon as your school is verified.',
    );
  }
}

const REVIEW_LOCK = 'review:lock';
type ReviewLock = { message: string; writesOnly: boolean };

/**
 * Lock a controller or route until the school is verified.
 * `writesOnly` leaves GET requests open, so pages can still load and explain the lock.
 */
export const RequiresVerifiedSchool = (message: string, opts: { writesOnly?: boolean } = {}) =>
  SetMetadata(REVIEW_LOCK, { message, writesOnly: !!opts.writesOnly } satisfies ReviewLock);

type ReqLike = {
  method: string;
  params?: Record<string, string>;
  schoolId?: string;
  user?: { currentSchoolId?: string | null; schoolId?: string | null; role?: string };
};

/** Pairs with @RequiresVerifiedSchool. Put it after the auth guard so the user is known. */
@Injectable()
export class VerifiedSchoolGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const lock = this.reflector.getAllAndOverride<ReviewLock | undefined>(REVIEW_LOCK, [ctx.getHandler(), ctx.getClass()]);
    if (!lock) return true;
    const req = ctx.switchToHttp().getRequest<ReqLike>();
    if (lock.writesOnly && (req.method === 'GET' || req.method === 'HEAD')) return true;
    if (req.user?.role === 'SUPER_ADMIN') return true;
    const schoolId = req.params?.schoolId || req.schoolId || req.user?.currentSchoolId || req.user?.schoolId;
    if (!schoolId) return true; // other guards reject requests without a school
    if (await isUnderReview(this.prisma, schoolId)) throw new SchoolUnderReviewException(lock.message);
    return true;
  }
}

/** Lock one route until the school is verified (adds the guard too; it runs after the controller's own guards). */
export const LockedUntilVerified = (message: string, opts: { writesOnly?: boolean } = {}) =>
  applyDecorators(RequiresVerifiedSchool(message, opts), UseGuards(VerifiedSchoolGuard));

/** The messages each locked area shows, so the wording stays the same everywhere. */
export const REVIEW_LOCKS = {
  bursary: 'Bursary and fee payments open once your school is verified.',
  admissions: 'Admissions open once your school is verified.',
  bulkImport: 'Bulk import opens once your school is verified. Until then you can add people one at a time.',
  transfers: 'Student transfers open once your school is verified.',
  customDomain: 'A custom domain can be connected once your school is verified.',
} as const;
