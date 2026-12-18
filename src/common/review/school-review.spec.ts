import { Reflector } from '@nestjs/core';
import { assertReviewRoom, REVIEW_CAPS, RequiresVerifiedSchool, SCHOOL_UNDER_REVIEW, SchoolUnderReviewException, VerifiedSchoolGuard } from './school-review';

function prismaFor(status: string, counts: { enrollments?: number; teachers?: number; admins?: number } = {}) {
  return {
    school: { findUnique: jest.fn().mockResolvedValue({ registrationStatus: status }) },
    enrollment: { count: jest.fn().mockResolvedValue(counts.enrollments ?? 0) },
    teacher: { count: jest.fn().mockResolvedValue(counts.teachers ?? 0) },
    schoolAdmin: { count: jest.fn().mockResolvedValue(counts.admins ?? 0) },
  } as any;
}

class Locked {
  @RequiresVerifiedSchool('Payments open once your school is verified.')
  pay() {}

  @RequiresVerifiedSchool('Bursary opens once verified.', { writesOnly: true })
  bursary() {}

  open() {}
}

function ctxFor(handler: keyof Locked, req: Record<string, unknown>) {
  return {
    getHandler: () => Locked.prototype[handler],
    getClass: () => Locked,
    switchToHttp: () => ({ getRequest: () => req }),
  } as any;
}

describe('VerifiedSchoolGuard', () => {
  const req = (method = 'POST') => ({ method, params: { schoolId: 's1' }, user: { role: 'SCHOOL_ADMIN' } });

  it('blocks a locked route for a school under review, with the code the UI looks for', async () => {
    const guard = new VerifiedSchoolGuard(new Reflector(), prismaFor('UNAPPROVED'));
    const run = guard.canActivate(ctxFor('pay', req()));
    await expect(run).rejects.toBeInstanceOf(SchoolUnderReviewException);
    await expect(guard.canActivate(ctxFor('pay', req()))).rejects.toMatchObject({
      response: { error: SCHOOL_UNDER_REVIEW, message: 'Payments open once your school is verified.' },
    });
  });

  it('lets a verified school through', async () => {
    const guard = new VerifiedSchoolGuard(new Reflector(), prismaFor('VERIFIED'));
    await expect(guard.canActivate(ctxFor('pay', req()))).resolves.toBe(true);
  });

  it('leaves unlocked routes alone without reading the school', async () => {
    const prisma = prismaFor('UNAPPROVED');
    const guard = new VerifiedSchoolGuard(new Reflector(), prisma);
    await expect(guard.canActivate(ctxFor('open', req()))).resolves.toBe(true);
    expect(prisma.school.findUnique).not.toHaveBeenCalled();
  });

  it('lets pages load on a writes-only lock but blocks the change', async () => {
    const guard = new VerifiedSchoolGuard(new Reflector(), prismaFor('UNAPPROVED'));
    await expect(guard.canActivate(ctxFor('bursary', req('GET')))).resolves.toBe(true);
    await expect(guard.canActivate(ctxFor('bursary', req('POST')))).rejects.toBeInstanceOf(SchoolUnderReviewException);
  });

  it('never stops a super admin', async () => {
    const guard = new VerifiedSchoolGuard(new Reflector(), prismaFor('UNAPPROVED'));
    await expect(guard.canActivate(ctxFor('pay', { method: 'POST', params: { schoolId: 's1' }, user: { role: 'SUPER_ADMIN' } }))).resolves.toBe(true);
  });
});

describe('assertReviewRoom', () => {
  it('allows students up to the cap while under review', async () => {
    await expect(assertReviewRoom(prismaFor('UNAPPROVED', { enrollments: REVIEW_CAPS.students - 1 }), 's1', 'students')).resolves.toBeUndefined();
  });

  it('refuses the student past the cap', async () => {
    await expect(assertReviewRoom(prismaFor('UNAPPROVED', { enrollments: REVIEW_CAPS.students }), 's1', 'students')).rejects.toThrow(/up to 50 students/);
  });

  it('counts admins and teachers together for staff', async () => {
    await expect(assertReviewRoom(prismaFor('UNAPPROVED', { teachers: 7, admins: 3 }), 's1', 'staff')).rejects.toThrow(/up to 10 staff/);
    await expect(assertReviewRoom(prismaFor('UNAPPROVED', { teachers: 6, admins: 3 }), 's1', 'staff')).resolves.toBeUndefined();
  });

  it('has no cap once verified, and does not count', async () => {
    const prisma = prismaFor('VERIFIED', { enrollments: 5000 });
    await expect(assertReviewRoom(prisma, 's1', 'students')).resolves.toBeUndefined();
    expect(prisma.enrollment.count).not.toHaveBeenCalled();
  });
});
