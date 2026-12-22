import { ForbiddenException } from '@nestjs/common';
import { SchoolDataAccessGuard } from './school-data-access.guard';

const S1 = 'school-1';
const S2 = 'school-2';

function setup() {
  const prisma = {
    schoolAdmin: { findFirst: jest.fn().mockResolvedValue(null) },
    teacher: { findFirst: jest.fn().mockResolvedValue(null) },
    enrollment: { findFirst: jest.fn().mockResolvedValue(null) },
    student: { findUnique: jest.fn().mockResolvedValue(null) },
  };
  const guard = new SchoolDataAccessGuard(prisma as any);
  const run = (user: Record<string, unknown>, params: Record<string, string> = {}) => {
    const request: Record<string, unknown> = { user, params, body: {} };
    const ctx = { switchToHttp: () => ({ getRequest: () => request }) } as any;
    return { result: guard.canActivate(ctx), request };
  };
  return { prisma, run };
}

describe('SchoolDataAccessGuard', () => {
  it('lets a teacher in on the profiles sign-in loaded, without asking the database', async () => {
    const { prisma, run } = setup();
    const { result, request } = run({ id: 'u1', role: 'TEACHER', currentSchoolId: S1, teacherProfiles: [{ schoolId: S1 }] }, { schoolId: S1 });
    await expect(result).resolves.toBe(true);
    expect(request.schoolId).toBe(S1);
    expect(prisma.teacher.findFirst).not.toHaveBeenCalled();
    expect(prisma.schoolAdmin.findFirst).not.toHaveBeenCalled();
  });

  it('refuses a teacher removed from the school (no loaded profile, none in the database)', async () => {
    const { prisma, run } = setup();
    const { result } = run({ id: 'u1', role: 'TEACHER', currentSchoolId: S1, teacherProfiles: [] }, { schoolId: S1 });
    await expect(result).rejects.toThrow(ForbiddenException);
    expect(prisma.teacher.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 'u1', schoolId: S1 } }));
  });

  it('refuses a teacher from another school, whether the token or the URL names it', async () => {
    const { run } = setup();
    // Token for a school they don't teach at
    await expect(run({ id: 'u1', role: 'TEACHER', currentSchoolId: S2, teacherProfiles: [{ schoolId: S1 }] }).result).rejects.toThrow(ForbiddenException);
    // Their own school in the token, another school in the URL
    await expect(
      run({ id: 'u1', role: 'TEACHER', currentSchoolId: S1, teacherProfiles: [{ schoolId: S1 }] }, { schoolId: S2 }).result,
    ).rejects.toThrow('You can only access data from your own school');
  });

  it('still lets a teacher in when the database has a profile the cache missed', async () => {
    const { prisma, run } = setup();
    prisma.teacher.findFirst.mockResolvedValue({ id: 't1' });
    await expect(run({ id: 'u1', role: 'TEACHER', currentSchoolId: S1, teacherProfiles: [] }).result).resolves.toBe(true);
  });

  it('asks for the admin and teacher profiles together, not one after the other', async () => {
    const { prisma, run } = setup();
    let adminDone = false;
    prisma.schoolAdmin.findFirst.mockImplementation(() => new Promise((r) => setTimeout(() => { adminDone = true; r(null); }, 20)));
    prisma.teacher.findFirst.mockImplementation(() => {
      expect(adminDone).toBe(false);
      return Promise.resolve({ id: 't1' });
    });
    await expect(run({ id: 'u1', role: 'SCHOOL_ADMIN', currentSchoolId: S1, schoolAdmins: [] }).result).resolves.toBe(true);
  });

  it('keeps the school admin shortcut', async () => {
    const { prisma, run } = setup();
    await expect(run({ id: 'u2', role: 'SCHOOL_ADMIN', currentSchoolId: S1, schoolAdmins: [{ schoolId: S1 }] }).result).resolves.toBe(true);
    expect(prisma.schoolAdmin.findFirst).not.toHaveBeenCalled();
  });

  it('a loaded teacher profile does not stand in for an admin', async () => {
    const { prisma, run } = setup();
    // No admin profile here and none in the database: refused, the teacher profile isn't trusted for an admin token
    await expect(
      run({ id: 'u2', role: 'SCHOOL_ADMIN', currentSchoolId: S1, schoolAdmins: [], teacherProfiles: [{ schoolId: S1 }] }).result,
    ).rejects.toThrow(ForbiddenException);
    expect(prisma.schoolAdmin.findFirst).toHaveBeenCalled();
  });

  describe('students', () => {
    it('checks for a current enrollment of this user in this school, in one query', async () => {
      const { prisma, run } = setup();
      prisma.enrollment.findFirst.mockResolvedValue({ id: 'e1' });
      await expect(run({ id: 'u3', role: 'STUDENT', currentSchoolId: S1 }).result).resolves.toBe(true);
      expect(prisma.enrollment.findFirst).toHaveBeenCalledWith({ where: { schoolId: S1, isActive: true, student: { userId: 'u3' } }, select: { id: true } });
      expect(prisma.student.findUnique).not.toHaveBeenCalled();
    });

    it('refuses a student with no enrollment in this school', async () => {
      const { run } = setup();
      await expect(run({ id: 'u3', role: 'STUDENT', currentSchoolId: S1 }).result).rejects.toThrow(ForbiddenException);
    });

    it('refuses a school they have left: only an inactive enrollment there', async () => {
      const { prisma, run } = setup();
      // Only an old enrollment exists, so a query asking for a current one finds nothing
      prisma.enrollment.findFirst.mockImplementation(({ where }: { where: Record<string, unknown> }) => Promise.resolve(where.isActive === true ? null : { id: 'old' }));
      await expect(run({ id: 'u3', role: 'STUDENT', currentSchoolId: S1 }).result).rejects.toThrow(ForbiddenException);
    });

    it('lets a student with no school in their token through, to their own records', async () => {
      const { run } = setup();
      await expect(run({ id: 'u3', role: 'STUDENT', currentSchoolId: null }).result).resolves.toBe(true);
    });

    it('a student with no school in their token cannot open a school they have left', async () => {
      const { run } = setup();
      await expect(run({ id: 'u3', role: 'STUDENT', currentSchoolId: null }, { schoolId: S1 }).result).rejects.toThrow(ForbiddenException);
    });

    it('a student with no school in their token gets their current school', async () => {
      const { prisma, run } = setup();
      prisma.student.findUnique.mockResolvedValue({ enrollments: [{ schoolId: S2 }] });
      const { result, request } = run({ id: 'u3', role: 'STUDENT', currentSchoolId: null }, { schoolId: S2 });
      await expect(result).resolves.toBe(true);
      expect(request.schoolId).toBe(S2);
    });

    it('refuses a student from another school', async () => {
      const { run } = setup();
      await expect(run({ id: 'u3', role: 'STUDENT', currentSchoolId: S1 }, { schoolId: S2 }).result).rejects.toThrow(ForbiddenException);
    });
  });
});
