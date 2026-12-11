import { TimetableService } from './timetable.service';

/** A block lesson as it sits in one arm, with its three groups */
const blockRow = (arm: string, day = 'TUESDAY', start = '12:00') => ({
  id: `p-${arm}-${day}-${start}`,
  dayOfWeek: day,
  startTime: start,
  endTime: '12:45',
  type: 'LESSON',
  subjectId: null,
  teacherId: null,
  classArmId: arm,
  termId: 't1',
  classArm: { name: arm.slice(-1), classLevel: { name: 'SS 1' } },
  optionBlock: {
    id: 'b1',
    name: 'Block A',
    options: [
      { subjectId: 'phy', teacherId: 'chidi', subject: { name: 'Physics' }, teacher: { firstName: 'Chidi', lastName: 'H' } },
      { subjectId: 'lit', teacherId: 'ada', subject: { name: 'Literature' }, teacher: { firstName: 'Ada', lastName: 'O' } },
    ],
  },
});

function makeService(prisma: any) {
  const schools = { findById: jest.fn().mockResolvedValue({ id: 's1' }) };
  return new TimetableService(prisma, schools as any, {} as any);
}

describe('option blocks in timetables', () => {
  it("gives a teacher their own group once per block time, not once per arm", async () => {
    const prisma: any = {
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'chidi', firstName: 'Chidi', lastName: 'H', classTeachers: [] }) },
      timetablePeriod: {
        findMany: jest.fn().mockResolvedValue([blockRow('arm-A'), blockRow('arm-B'), blockRow('arm-A', 'FRIDAY', '08:15'), blockRow('arm-B', 'FRIDAY', '08:15')]),
      },
    };
    const out = await makeService(prisma).getTimetableForTeacher('s1', 'chidi', 't1');
    expect(out).toHaveLength(2);
    expect(out.every((p) => p.subjectName === 'Physics' && p.teacherId === 'chidi')).toBe(true);
    expect(out[0].classArmName).toBe('SS 1 · Block A');
  });

  it("shows a student the option they chose, else their arm's track", async () => {
    const prisma: any = {
      timetablePeriod: { findMany: jest.fn().mockResolvedValue([blockRow('arm-A')]) },
      term: { findUnique: jest.fn().mockResolvedValue({ academicSessionId: 'sess' }) },
      classArm: { findUnique: jest.fn().mockResolvedValue({ track: { subjectIds: ['lit'] } }) },
      studentSubjectChoice: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = makeService(prisma);
    const viaTrack = await (service as any).personaliseBlocks(await service.getTimetableForClassArm('s1', 'arm-A', 't1'), 'st1', 'arm-A', 't1');
    expect(viaTrack[0]).toMatchObject({ subjectId: 'lit', subjectName: 'Literature', teacherId: 'ada' });

    prisma.studentSubjectChoice.findMany.mockResolvedValue([{ subjectId: 'phy' }]);
    const own = await (service as any).personaliseBlocks(await service.getTimetableForClassArm('s1', 'arm-A', 't1'), 'st1', 'arm-A', 't1');
    expect(own[0]).toMatchObject({ subjectId: 'phy', subjectName: 'Physics', teacherId: 'chidi' });
  });

  it('shows the class timetable the block with every option', async () => {
    const prisma: any = { timetablePeriod: { findMany: jest.fn().mockResolvedValue([blockRow('arm-A')]) } };
    const [p] = await makeService(prisma).getTimetableForClassArm('s1', 'arm-A', 't1');
    expect(p.optionBlockId).toBe('b1');
    expect(p.subjectName).toBe('Block A');
    expect(p.blockOptions?.map((o) => o.subjectName)).toEqual(['Physics', 'Literature']);
  });
});

describe('changing the school day with option blocks', () => {
  const lesson = (arm: string, start: string, extra: Record<string, any>) => ({
    dayOfWeek: 'FRIDAY', startTime: start, endTime: '', type: 'LESSON', subjectId: null, courseId: null,
    teacherId: null, roomId: null, classId: null, classArmId: arm, optionBlockId: null, optionBlock: null,
    classArm: { name: arm.slice(-1), classLevelId: 'ss1', classLevel: { name: 'SS 1' } }, ...extra,
  });
  const block = { optionBlockId: 'b1', optionBlock: { options: [{ teacherId: 'chidi' }] } };

  it('keeps a block at the same time in every arm when the day gets shorter', async () => {
    // Arm A: free, maths, BLOCK, english.  Arm B: maths, english, BLOCK, free.
    const rows = [
      lesson('arm-A', '08:00', {}),
      lesson('arm-A', '09:00', { subjectId: 'mth' }),
      lesson('arm-A', '10:00', block),
      lesson('arm-A', '11:00', { subjectId: 'eng' }),
      lesson('arm-B', '08:00', { subjectId: 'mth', teacherId: 'chidi' }),
      lesson('arm-B', '09:00', { subjectId: 'eng' }),
      lesson('arm-B', '10:00', block),
      lesson('arm-B', '11:00', {}),
    ];
    const created: any[] = [];
    const prisma: any = {
      timetablePeriod: {
        findMany: jest.fn().mockResolvedValue(rows),
        deleteMany: jest.fn(() => 'del'),
        createMany: jest.fn(({ data }) => (created.push(...data), 'create')),
      },
      $transaction: jest.fn().mockResolvedValue([]),
    };
    const service = makeService(prisma);
    jest.spyOn(service, 'assertTermEditable').mockResolvedValue({ id: 't1', status: 'PLANNED' } as any);
    // Friday now has three lessons, not four
    const res = await service.retimeTerm('s1', {
      termId: 't1', schoolType: 'SECONDARY',
      periods: ['08:00', '09:00', '10:00'].map((s) => ({ startTime: s, endTime: s, type: 'LESSON' })),
    });
    expect(res.moved).toBe(2);
    const blockAt = (arm: string) => created.find((p) => p.classArmId === arm && p.optionBlockId)?.startTime;
    expect(blockAt('arm-A')).toBe(blockAt('arm-B'));
    const keeps = (arm: string) => created.filter((p) => p.classArmId === arm && (p.subjectId || p.optionBlockId)).length;
    expect(keeps('arm-A')).toBe(3);
    expect(keeps('arm-B')).toBe(3);
    // Chidi's group in the block means he can't also keep maths at that same time
    const clash = created.find((p) => p.teacherId === 'chidi' && p.startTime === blockAt('arm-B'));
    expect(clash).toBeUndefined();
  });
});
