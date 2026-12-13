import { BadRequestException } from '@nestjs/common';
import { OverviewInsightsService } from './overview-insights.service';

function setup(o: { tier?: string; perms?: string[]; finance?: boolean; reports?: any[] } = {}) {
  const prisma: any = {
    schoolAdmin: { findFirst: jest.fn().mockResolvedValue({ id: `adm-${o.tier ?? 'p'}-${(o.perms ?? []).join()}`, accessTier: o.tier ?? 'PRINCIPAL' }) },
    staffPermission: {
      findMany: jest.fn().mockResolvedValue((o.perms ?? []).map((p) => ({ permission: { resource: p.split(':')[0], type: p.split(':')[1] } }))),
    },
    term: {
      findMany: jest.fn().mockResolvedValue([
        { id: 't1', name: '1st Term', number: 1, status: 'ACTIVE', startDate: new Date('2026-09-01'), academicSessionId: 's1', academicSession: { name: '2026/2027', schoolType: 'SECONDARY' } },
      ]),
    },
    classArm: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'a1', name: 'A', classLevelId: 'L1', classTeacherId: 'tc1', classLevel: { name: 'JSS 1', type: 'SECONDARY' } },
        { id: 'a2', name: 'B', classLevelId: 'L1', classTeacherId: null, classLevel: { name: 'JSS 1', type: 'SECONDARY' } },
      ]),
    },
    enrollment: {
      findMany: jest.fn().mockResolvedValue([
        { classArmId: 'a1', createdAt: new Date('2026-09-05'), student: { gender: 'Female' } },
        { classArmId: 'a1', createdAt: new Date('2026-01-05'), student: { gender: 'Male' } },
        { classArmId: 'a2', createdAt: new Date('2026-09-05'), student: { gender: null } },
      ]),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    classResult: { findFirst: jest.fn().mockResolvedValue(o.reports ? { termId: 't1' } : null) },
    studentTermReport: { findMany: jest.fn().mockResolvedValue(o.reports ?? []) },
    gradingPolicy: { findUnique: jest.fn().mockResolvedValue({ passMark: 50 }) },
    teacher: { findMany: jest.fn().mockResolvedValue([{ id: 'tc1', firstName: 'Ada', lastName: 'O' }, { id: 'tc2', firstName: 'Chidi', lastName: 'N' }]) },
    timetablePeriod: { groupBy: jest.fn().mockResolvedValue([{ teacherId: 'tc2', _count: { _all: 12 } }]) },
    classTeacher: { findMany: jest.fn().mockResolvedValue([{ teacherId: 'tc1', classArmId: 'a1', subjectId: 'math' }]) },
    subjectPlanEntry: { findMany: jest.fn().mockResolvedValue([{ classLevelId: 'L1', subjectId: 'math' }, { classLevelId: 'L1', subjectId: 'eng' }]) },
    invoice: {
      findMany: jest.fn().mockResolvedValue([
        { studentId: 's1', totalAmount: 100, adjustmentsTotal: 0, amountPaid: 100, balance: 0 },
        { studentId: 's2', totalAmount: 100, adjustmentsTotal: -20, amountPaid: 20, balance: 60 },
      ]),
    },
  };
  const finance: any = { access: jest.fn().mockResolvedValue({ canView: o.finance ?? true }) };
  return { service: new OverviewInsightsService(prisma, finance), user: { id: 'u1', role: 'SCHOOL_ADMIN' } as any };
}

describe('OverviewInsightsService', () => {
  it('counts students, gender and per-class sizes for the section', async () => {
    const { service, user } = setup();
    const { students } = await service.insights('s', user, 'SECONDARY');
    expect(students).toMatchObject({ total: 3, female: 1, male: 1, newThisTerm: 2 });
    expect(students!.classes).toEqual([
      { name: 'JSS 1 A', students: 2, female: 1, male: 1 },
      { name: 'JSS 1 B', students: 1, female: 0, male: 0 },
    ]);
  });

  it('reads results from released report cards and ranks subjects', async () => {
    const reports = [
      { classArmId: 'a1', snapshot: { average: 70, subjects: [{ name: 'Maths', total: 60 }, { name: 'English', total: 80 }] } },
      { classArmId: 'a1', snapshot: { average: 40, subjects: [{ name: 'Maths', total: 30 }, { name: 'English', total: 50 }] } },
    ];
    const { service, user } = setup({ reports });
    const { academics } = await service.insights('s', user, 'SECONDARY');
    expect(academics).toMatchObject({ average: 55, passRate: 0.5, passMark: 50, students: 2, classesReleased: 1 });
    expect(academics!.subjects.map((x) => x.name)).toEqual(['English', 'Maths']);
  });

  it('measures staffing cover and the busiest teachers', async () => {
    const { service, user } = setup();
    const { staffing } = await service.insights('s', user, 'SECONDARY');
    expect(staffing).toMatchObject({ teachers: 2, studentsPerTeacher: 1.5, classTeachers: { covered: 1, total: 2 }, plan: { covered: 1, total: 4 } });
    expect(staffing!.busiest[0]).toEqual({ name: 'Chidi N', periods: 12, subjects: 0 });
  });

  it('shows fees only to people allowed into revenue figures', async () => {
    const allowed = await setup().service.insights('s', setup().user, 'SECONDARY');
    expect(allowed.fees).toMatchObject({ billed: 180, collected: 120, outstanding: 60, studentsOwing: 1 });
    const blocked = await setup({ finance: false }).service.insights('s', setup().user, 'SECONDARY');
    expect(blocked.fees).toBeNull();
  });

  it('leaves out areas a limited admin cannot see', async () => {
    const { service, user } = setup({ tier: 'STAFF', perms: ['STUDENTS:READ'], finance: false });
    const r = await service.insights('s', user, 'SECONDARY');
    expect(r.students).not.toBeNull();
    expect(r.academics).toBeUndefined();
    expect([r.staffing, r.fees]).toEqual([null, null]);
  });

  it('rejects an unknown section', async () => {
    const { service, user } = setup();
    await expect(service.insights('s', user, 'TERTIARY')).rejects.toBeInstanceOf(BadRequestException);
  });
});
