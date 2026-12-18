import { ForbiddenException } from '@nestjs/common';
import { PersonCardService } from './person-card.service';

jest.mock('../auth/auth-cache', () => ({ authCache: { get: (_k: string, load: () => unknown) => load() } }));

const teacherRow = {
  id: 'T1', firstName: 'Ada', lastName: 'Okafor', profileImage: null, publicId: 'HA-T1', email: 'ada@x.test', phone: '0800',
  schoolType: 'SECONDARY', user: { accountStatus: 'SHADOW', lastLoginAt: null },
};
const studentRow = (armId: string, classTeacherId: string | null) => ({
  id: 'S1', firstName: 'Bayo', lastName: 'Two', profileImage: null, publicId: 'HA-S1', gender: 'MALE', dateOfBirth: new Date('2014-01-01'),
  user: { accountStatus: 'ACTIVE', lastLoginAt: null },
  enrollments: [{ classArm: { id: armId, name: 'A', classTeacherId, classLevel: { name: 'JSS 1', type: 'SECONDARY' }, classTeacher: { firstName: 'Ada', lastName: 'Okafor' } } }],
  guardians: [{ relationship: 'MOTHER', parent: { firstName: 'Mrs', lastName: 'Two', phone: '0811' } }],
});

function setup(o: { role: string; perms?: string[]; tier?: string; teacherArms?: string[]; studentArms?: string[]; student?: any } ) {
  const prisma: any = {
    schoolAdmin: { findFirst: jest.fn().mockResolvedValue({ id: 'A1', accessTier: o.tier ?? 'STAFF' }) },
    staffPermission: { findMany: jest.fn().mockResolvedValue((o.perms ?? []).map((p) => ({ permission: { resource: p, type: 'READ' } }))) },
    teacher: { findFirst: jest.fn().mockImplementation(({ where }) => Promise.resolve(where.userId ? { id: 'VIEW' } : teacherRow)) },
    enrollment: { findMany: jest.fn().mockResolvedValue((o.studentArms ?? []).map((a) => ({ classArmId: a }))) },
    classTeacher: {
      findMany: jest.fn().mockImplementation(({ where }) =>
        Promise.resolve(
          where.subjectId
            ? [{ classArmId: 'arm1', subjectRef: { name: 'Mathematics' } }, { classArmId: 'arm2', subjectRef: { name: 'History' } }]
            : (o.teacherArms ?? []).map((a) => ({ classArmId: a })),
        ),
      ),
    },
    classArm: {
      findMany: jest.fn().mockImplementation(({ where }) =>
        Promise.resolve(where.classTeacherId === 'T1' ? [{ id: 'arm1', name: 'A', classLevel: { name: 'JSS 1', type: 'SECONDARY' } }] : []),
      ),
    },
    timetablePeriod: { findMany: jest.fn().mockResolvedValue([]) },
    student: { findFirst: jest.fn().mockResolvedValue(o.student ?? studentRow('arm1', null)) },
  };
  return new PersonCardService(prisma);
}
const user = (role: string) => ({ id: 'U', role }) as any;

describe('PersonCardService', () => {
  it('shows admins account status and contact details', async () => {
    const card = await setup({ role: 'SCHOOL_ADMIN', perms: ['STAFF'] }).card('s', 'teacher', 'T1', user('SCHOOL_ADMIN'));
    expect(card).toMatchObject({ status: 'NOT_ACTIVATED', contact: { email: 'ada@x.test', phone: '0800' }, href: '/dashboard/school/staff/T1' });
    expect(card.facts.map((f) => f.label)).toEqual(['Form teacher', 'Teaches']);
  });

  it('refuses admins without staff access', async () => {
    await expect(setup({ role: 'SCHOOL_ADMIN', perms: ['STUDENTS'] }).card('s', 'teacher', 'T1', user('SCHOOL_ADMIN'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('gives a student only their own teacher, trimmed to their class, with no contact', async () => {
    const card = await setup({ role: 'STUDENT', studentArms: ['arm2'] }).card('s', 'teacher', 'T1', user('STUDENT'));
    expect(card.contact).toBeNull();
    expect(card.status).toBeNull();
    expect(card.facts).toEqual([{ label: 'Teaches', value: 'History' }]);
    await expect(setup({ role: 'STUDENT', studentArms: ['arm9'] }).card('s', 'teacher', 'T1', user('STUDENT'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('never lets students preview other students', async () => {
    await expect(setup({ role: 'STUDENT', studentArms: ['arm1'] }).card('s', 'student', 'S1', user('STUDENT'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lets a teacher see students in their classes, and the guardian only as form teacher', async () => {
    const subjectOnly = await setup({ role: 'TEACHER', teacherArms: ['arm1'] }).card('s', 'student', 'S1', user('TEACHER'));
    expect(subjectOnly.facts.some((f) => f.value.includes('0811'))).toBe(false);
    const form = await setup({ role: 'TEACHER', teacherArms: ['arm1'], student: studentRow('arm1', 'VIEW') }).card('s', 'student', 'S1', user('TEACHER'));
    expect(form.facts.find((f) => f.label === 'Mother')?.value).toBe('Mrs Two · 0811');
    await expect(setup({ role: 'TEACHER', teacherArms: ['arm7'] }).card('s', 'student', 'S1', user('TEACHER'))).rejects.toBeInstanceOf(ForbiddenException);
  });
});
