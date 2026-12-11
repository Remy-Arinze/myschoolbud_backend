import { AiCuratorToolsService } from './ai-curator-tools.service';
import { analyzeTeachingLoad } from '../timetable/teaching-load';

describe('AiCuratorToolsService.getTeachingLoad', () => {
  const policy = { max: 30, min: 18, nearFullPercent: 90 };
  const teachers = [
    { id: 'ada', name: 'Ada Okafor', overloadApprovedUpTo: null, overloadReason: null, loadNote: null },
    { id: 'bayo', name: 'Bayo Ade', overloadApprovedUpTo: 36, overloadReason: 'Exam class', loadNote: null },
    { id: 'chi', name: 'Chi Obi', overloadApprovedUpTo: null, overloadReason: null, loadNote: 'Vice principal' },
  ];
  const lesson = (subjectId: string, periods: number, teacherId: string | null) => ({
    classArmId: `${subjectId}-${Math.random()}`,
    className: 'JSS 1 A',
    subjectId,
    subjectName: subjectId,
    periods,
    teacherId,
    origin: 'MANUAL' as const,
  });
  const analysis = analyzeTeachingLoad({
    policy,
    teachers: [
      { id: 'ada', subjectIds: ['m'], max: 30, min: 18, overloadApprovedUpTo: null },
      { id: 'bayo', subjectIds: ['e'], max: 30, min: 18, overloadApprovedUpTo: 36 },
      { id: 'chi', subjectIds: ['b'], max: 12, min: 6, overloadApprovedUpTo: null },
    ] as any,
    lessons: [
      ...Array.from({ length: 7 }, () => lesson('m', 5, 'ada')),
      ...Array.from({ length: 7 }, () => lesson('e', 5, 'bayo')),
      lesson('b', 4, 'chi'),
    ] as any,
  });
  const getBoard = jest.fn().mockResolvedValue({ teachers, analysis });
  const prisma = { classLevel: { count: jest.fn() } };
  const service = new AiCuratorToolsService(prisma as any, {} as any, {} as any, {} as any, { get: () => ({ getBoard }) } as any);

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.classLevel.count.mockImplementation(({ where }: any) => Promise.resolve(where.type === 'SECONDARY' ? 6 : 0));
  });

  it('reports overloads, allowed overloads with reasons, and free time without ids or state names', async () => {
    const res = await service.getTeachingLoad({}, { schoolId: 's1' });
    const [sec] = (res.data as any).sections;
    expect((res.data as any).sections).toHaveLength(1);
    expect(sec.section).toBe('Secondary');
    expect(sec.tooManyLessons).toEqual([expect.objectContaining({ teacher: 'Ada Okafor', lessonsAWeek: 35, weeklyLimit: 30 })]);
    expect(sec.overloadAllowed).toEqual([
      expect.objectContaining({ teacher: 'Bayo Ade', overloadAllowed: true, allowedUpTo: 36, reason: 'Exam class' }),
    ]);
    expect(sec.freeTime).toEqual([expect.objectContaining({ teacher: 'Chi Obi', ownLimitReason: 'Vice principal' })]);
    expect(JSON.stringify(res.data)).not.toMatch(/"ada"|OVER_APPROVED|teacherId/);
    expect(getBoard).toHaveBeenCalledWith('s1', 'SECONDARY');
  });

  it('narrows to one teacher by name', async () => {
    const res = await service.getTeachingLoad({ teacherQuery: 'bayo' }, { schoolId: 's1' });
    const [sec] = (res.data as any).sections;
    expect(sec.tooManyLessons).toEqual([]);
    expect(sec.overloadAllowed).toHaveLength(1);
  });
});
