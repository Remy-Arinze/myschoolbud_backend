import { OnboardingService, parseBirthDate } from './onboarding.service';

describe('parseBirthDate', () => {
  it('reads ISO, day-first and written dates', () => {
    expect(parseBirthDate('2014-05-03')).toBe('2014-05-03');
    expect(parseBirthDate('03/05/2014')).toBe('2014-05-03');
    expect(parseBirthDate('3-5-2014')).toBe('2014-05-03');
    expect(parseBirthDate('3 May 2014')).toBe('2014-05-03');
  });
  it('refuses dates that do not exist', () => {
    expect(parseBirthDate('31/02/2014')).toBeNull();
    expect(parseBirthDate('next week')).toBeNull();
  });
});

describe('import row checks', () => {
  const arm = (id: string, name: string, enrolled = 0, capacity: number | null = null) => ({
    id,
    name,
    academicYear: '2026/2027',
    capacity,
    _count: { enrollments: enrolled },
  });
  const prisma = {
    classLevel: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'p1', name: 'Primary 1', code: 'PRY1', classArms: [arm('p1a', 'A')] },
        { id: 'j1', name: 'JSS 1', code: null, classArms: [arm('j1a', 'A', 1, 2), arm('j1b', 'B')] },
      ]),
    },
    user: { findMany: jest.fn().mockResolvedValue([{ email: 'taken@x.com' }]) },
    enrollment: { count: jest.fn().mockResolvedValue(10) },
    school: { findUnique: jest.fn().mockResolvedValue({ reviewStatus: null, verificationStatus: 'VERIFIED' }) },
  };
  const subs = { checkStudentLimit: jest.fn().mockResolvedValue({ canAdd: true, currentCount: 10, maxAllowed: 14 }) };
  const svc = new OnboardingService(prisma as any, {} as any, subs as any);
  const base = { firstName: 'Ada', lastName: 'Obi', dateOfBirth: '03/05/2014', gender: 'F', parentPhone: '08031234567', nationality: 'Nigerian', state: 'Lagos' };

  it('explains each problem and places rows it can', async () => {
    const p = await (svc as any).checkRows('s', [
      { ...base, email: 'a@x.com', class: 'primary 1' }, // only arm: placed
      { ...base, email: 'b@x.com', class: 'JSS 1' }, // two arms, none named
      { ...base, email: 'c@x.com', class: 'JSS 1', classArm: 'C' }, // no such arm
      { ...base, email: 'taken@x.com', class: 'PRY1' }, // already on Schoolbud
      { ...base, email: 'a@x.com', class: 'Primary 1' }, // same email as row 2
      { ...base, email: 'd@x.com', class: 'JSS 1', classArm: 'a' }, // fits (1 of 2 used)
      { ...base, email: 'e@x.com', class: 'JSS 1', classArm: 'A' }, // arm now full
      { ...base, email: 'f@x.com', class: 'SS 9', gender: 'X', dateOfBirth: '31/02/2014' },
      { ...base, email: 'g@x.com', class: 'JSS 1', classArm: 'B' }, // ready
      { ...base, email: 'h@x.com', class: 'JSS 1', classArm: 'B' }, // ready (4th: room is 4)
      { ...base, email: 'i@x.com', class: 'JSS 1', classArm: 'B' }, // over the plan
      { firstName: 'No', email: 'j@x.com' },
    ]);
    const by = (row: number) => p.rows.find((r: any) => r.row === row);
    expect(by(2).ok).toBe(true);
    expect(by(2).className).toBe('Primary 1 A');
    expect(by(3).problems[0]).toMatch(/2 arms/);
    expect(by(4).problems[0]).toMatch(/no arm "C"/);
    expect(by(5).problems[0]).toMatch(/already on Schoolbud/);
    expect(by(6).problems[0]).toMatch(/Same email as row 2/);
    expect(by(7).ok).toBe(true);
    expect(by(8).problems[0]).toMatch(/full/);
    expect(by(9).problems.join(' ')).toMatch(/not a date.*Gender.*No class called "SS 9"/);
    expect(by(10).ok).toBe(true);
    expect(by(11).ok).toBe(true);
    expect(by(12).problems[0]).toMatch(/plan/);
    expect(by(13).problems[0]).toMatch(/^Missing last name, date of birth, class, gender, parent phone, nationality, state/);
    expect(p.ready).toBe(4);
    expect(p.room).toBe(4);
  });
});
