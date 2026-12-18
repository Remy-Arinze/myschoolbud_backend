import { ClassTeachingService } from './class-teaching.service';

const arm = (type: 'PRIMARY' | 'SECONDARY', classTeacherId: string | null = null) => ({
  id: 'a1',
  name: 'A',
  classLevelId: 'L1',
  classTeacherId,
  classLevel: { name: type === 'PRIMARY' ? 'Primary 1' : 'SS 1', type, schoolId: 's' },
});

function setup(o: { rows?: any[]; primaryRows?: any[]; blocks?: any[]; lessons?: any[] } = {}) {
  const prisma: any = {
    academicSession: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'sess', name: '2026/2027', schoolType: 'PRIMARY', terms: [] },
        { id: 'sess2', name: '2026/2027', schoolType: 'SECONDARY', terms: [] },
      ]),
    },
    subjectPlanEntry: {
      findMany: jest.fn().mockResolvedValue([
        { classLevelId: 'L1', subjectId: 'math', kind: 'COMPULSORY', periodsPerWeek: 5, subject: { name: 'Mathematics' } },
        { classLevelId: 'L1', subjectId: 'eng', kind: 'COMPULSORY', periodsPerWeek: 5, subject: { name: 'English' } },
        { classLevelId: 'L1', subjectId: 'phy', kind: 'ELECTIVE', periodsPerWeek: 4, subject: { name: 'Physics' } },
      ]),
    },
    classTeacher: {
      findMany: jest.fn().mockImplementation(({ where }) =>
        Promise.resolve(where.isPrimary ? o.primaryRows ?? [] : o.rows ?? []),
      ),
    },
    optionBlock: { findMany: jest.fn().mockResolvedValue(o.blocks ?? []) },
    timetablePeriod: { groupBy: jest.fn().mockResolvedValue(o.lessons ?? []) },
    teacher: {
      findMany: jest.fn().mockResolvedValue(
        ['old', 'new', 'spec', 'ct', 'legacy', 'bt'].map((id) => ({ id, firstName: id.toUpperCase(), lastName: 'T', profileImage: null })),
      ),
    },
  };
  return new ClassTeachingService(prisma);
}

describe('ClassTeachingService', () => {
  it('prefers this session’s assignment over an older one', async () => {
    const svc = setup({
      rows: [
        { classArmId: 'a1', subjectId: 'math', sessionId: null, teacherId: 'old' },
        { classArmId: 'a1', subjectId: 'math', sessionId: 'sess2', teacherId: 'new' },
      ],
    });
    const [t] = await svc.forArms('s', [arm('SECONDARY')]);
    expect(t.subjects.find((x) => x.subjectId === 'math')!.teacher!.id).toBe('new');
    expect(t.subjects.find((x) => x.subjectId === 'eng')!.teacher).toBeNull();
  });

  it('lists compulsory subjects first and counts this term’s lessons', async () => {
    const svc = setup({ lessons: [{ classArmId: 'a1', subjectId: 'eng', _count: { _all: 3 } }] });
    const [t] = await svc.forArms('s', [arm('SECONDARY')]);
    expect(t.subjects.map((x) => x.name)).toEqual(['English', 'Mathematics', 'Physics']);
    expect(t.subjects[0]).toMatchObject({ periods: 5, scheduled: 3 });
  });

  it('lets the Primary class teacher cover subjects with no teacher of their own', async () => {
    const svc = setup({ rows: [{ classArmId: 'a1', subjectId: 'eng', sessionId: 'sess', teacherId: 'spec' }] });
    const [t] = await svc.forArms('s', [arm('PRIMARY', 'ct')]);
    expect(t.formTeacher!.id).toBe('ct');
    expect(t.subjects.find((x) => x.subjectId === 'math')).toMatchObject({ viaClassTeacher: true, teacher: { id: 'ct' } });
    expect(t.subjects.find((x) => x.subjectId === 'eng')).toMatchObject({ viaClassTeacher: false, teacher: { id: 'spec' } });
  });

  it('falls back to a class teacher saved the older way', async () => {
    const svc = setup({ primaryRows: [{ classArmId: 'a1', teacherId: 'legacy' }] });
    const [t] = await svc.forArms('s', [arm('PRIMARY')]);
    expect(t.formTeacher!.id).toBe('legacy');
  });

  it('takes option-block subjects from the block', async () => {
    const svc = setup({ blocks: [{ name: 'Block A', classLevelId: 'L1', periodsPerWeek: 4, options: [{ subjectId: 'phy', teacherId: 'bt' }] }] });
    const [t] = await svc.forArms('s', [arm('SECONDARY')]);
    expect(t.subjects.find((x) => x.subjectId === 'phy')).toMatchObject({ block: 'Block A', teacher: { id: 'bt' }, periods: 4 });
  });
});
