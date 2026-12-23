import { StaffImportService } from './staff-import.service';

describe('staff import row checks', () => {
  const prisma = {
    teacher: { findMany: jest.fn().mockResolvedValue([{ email: 'old@x.com', phone: '08031111111' }]) },
    schoolAdmin: { findMany: jest.fn().mockResolvedValue([]) },
    subject: { findMany: jest.fn().mockResolvedValue([{ id: 'm', name: 'Mathematics', code: 'MTH' }, { id: 'p', name: 'Physics', code: null }]) },
    classArm: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'p3a', name: 'A', academicYear: '2026/2027', classTeacherId: null, classLevel: { name: 'Primary 3', type: 'PRIMARY' } },
      ]),
    },
    roleTemplate: { findMany: jest.fn().mockResolvedValue([{ id: 'bur', name: 'Bursar', suggestedRole: 'Bursar' }]) },
    school: { findUnique: jest.fn().mockResolvedValue({ registrationStatus: 'VERIFIED' }) },
  };
  const subs = {
    checkTeacherLimit: jest.fn().mockResolvedValue({ canAdd: true, currentCount: 1, maxAllowed: 4 }),
    checkAdminLimit: jest.fn().mockResolvedValue({ canAdd: true, currentCount: 0, maxAllowed: -1 }),
  };
  const svc = new StaffImportService(prisma as any, {} as any, {} as any, subs as any);
  const t = (n: number, extra: Record<string, string> = {}) => ({ type: 'teacher', firstName: 'ade', lastName: 'bello', email: `t${n}@x.com`, phone: `0803000000${n}`, ...extra });

  it('explains problems, maps subjects, classes and admin roles', async () => {
    const p = await (svc as any).checkRows('s', [
      t(1, { subject: 'mathematics, MTH, Chemistry' }),
      t(2, { email: 'old@x.com' }),
      t(3, { phone: '0803 111 1111' }),
      t(4, { classArm: 'primary 3a' }),
      { type: 'admin', firstName: 'b', lastName: 'c', email: 'a1@x.com', phone: '08035550001', role: 'bursar' },
      { type: 'admin', firstName: 'b', lastName: 'd', email: 'a2@x.com', phone: '08035550002', role: 'Head of Sports' },
      { type: 'admin', firstName: 'b', lastName: 'e', email: 'a3@x.com', phone: '08035550003' },
      t(5, { classArm: 'JSS 9 Z' }),
      t(6),
      t(7),
      { type: 'cook', firstName: 'x', lastName: 'y', email: 'c@x.com', phone: '08039990000' },
    ]);
    const by = (row: number) => p.rows.find((r: any) => r.row === row);
    expect(by(2).ok).toBe(true);
    expect(by(2).summary).toBe('Teacher · Mathematics');
    expect(by(2).notes[0]).toMatch(/Chemistry/);
    expect(by(3).problems[0]).toMatch(/already on your staff/);
    expect(by(4).problems[0]).toMatch(/Phone .* already on your staff/);
    expect(by(5).ok).toBe(true);
    expect(by(5).summary).toMatch(/class teacher/);
    expect(by(6).summary).toMatch(/Bursar access/);
    expect(by(7).ok).toBe(true);
    expect(by(7).notes[0]).toMatch(/No access yet/);
    expect(by(8).problems[0]).toMatch(/Missing role/);
    expect(by(9).problems[0]).toMatch(/No class called "JSS 9 Z"/);
    expect(by(10).ok).toBe(true);
    expect(by(11).problems[0]).toMatch(/teacher limit/);
    expect(by(12).problems[0]).toMatch(/Type "cook"/);
  });
});

describe('staff import, Primary files', () => {
  it('reads an old-style class in "subject" only when it names a class', async () => {
    const prisma = {
      teacher: { findMany: jest.fn().mockResolvedValue([]) },
      schoolAdmin: { findMany: jest.fn().mockResolvedValue([]) },
      subject: { findMany: jest.fn().mockResolvedValue([{ id: 'm', name: 'Mathematics', code: null }]) },
      classArm: { findMany: jest.fn().mockResolvedValue([{ id: 'p1a', name: 'A', academicYear: '2026/2027', classTeacherId: null, classLevel: { name: 'Primary 1', type: 'PRIMARY' } }]) },
      roleTemplate: { findMany: jest.fn().mockResolvedValue([]) },
      school: { findUnique: jest.fn().mockResolvedValue({ registrationStatus: 'VERIFIED' }) },
    };
    const subs = { checkTeacherLimit: jest.fn().mockResolvedValue({ maxAllowed: -1, currentCount: 0 }), checkAdminLimit: jest.fn().mockResolvedValue({ maxAllowed: -1, currentCount: 0 }) };
    const svc = new StaffImportService(prisma as any, {} as any, {} as any, subs as any);
    const p = await (svc as any).checkRows(
      's',
      [
        { type: 'teacher', firstName: 'a', lastName: 'b', email: 'a@x.com', phone: '08030000001', subject: 'Primary 1A' },
        { type: 'teacher', firstName: 'c', lastName: 'd', email: 'c@x.com', phone: '08030000002', subject: 'Mathematics' },
      ],
      'PRIMARY',
    );
    expect(p.rows[0].ok).toBe(true);
    expect(p.rows[0].summary).toBe('Teacher · class teacher');
    expect(p.rows[1].ok).toBe(true);
    expect(p.rows[1].summary).toBe('Teacher · Mathematics');
  });
});
