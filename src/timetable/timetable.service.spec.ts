import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException, ConflictException, ForbiddenException } from '@nestjs/common';
import { TimetableService } from './timetable.service';
import { PrismaService } from '../database/prisma.service';
import { SchoolRepository } from '../schools/domain/repositories/school.repository';
import { NotificationInboxService } from '../notification/notification-inbox.service';
import { TestUtils } from '../common/test/test-utils';
import { CreateTimetablePeriodDto, DayOfWeek, PeriodType } from './dto/create-timetable-period.dto';

describe('TimetableService', () => {
  let service: TimetableService;
  let prisma: jest.Mocked<PrismaService>;
  let schoolRepository: jest.Mocked<SchoolRepository>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TimetableService,
        {
          provide: PrismaService,
          useValue: TestUtils.createMockPrismaService(),
        },
        {
          provide: SchoolRepository,
          useValue: {
            findById: jest.fn(),
          },
        },
        {
          provide: NotificationInboxService,
          useValue: { createAndFanOut: jest.fn() },
        },
      ],
    }).compile();

    service = module.get<TimetableService>(TimetableService);
    prisma = module.get(PrismaService);
    schoolRepository = module.get(SchoolRepository);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createPeriod', () => {
    const mockSchoolId = 'school-1';
    const mockDto: CreateTimetablePeriodDto = {
      termId: 'term-1',
      classId: 'class-1',
      dayOfWeek: DayOfWeek.MONDAY,
      startTime: '08:00',
      endTime: '09:00',
      type: PeriodType.LESSON,
      subjectId: 'subject-1',
      teacherId: 'teacher-1',
    };

    it('should successfully create a timetable period', async () => {
      const mockSchool = TestUtils.createMockSchool({ id: mockSchoolId });
      const mockTerm = {
        id: 'term-1',
        academicSession: { schoolId: mockSchoolId },
      };
      const mockClass = {
        id: 'class-1',
        schoolId: mockSchoolId,
      };
      const mockPeriod = {
        id: 'period-1',
        ...mockDto,
        schoolId: mockSchoolId,
      };

      schoolRepository.findById.mockResolvedValue(mockSchool as any);
      (prisma.term.findUnique as jest.Mock).mockResolvedValue(mockTerm as any);
      (prisma.class.findUnique as jest.Mock).mockResolvedValue(mockClass as any);
      (prisma as any).timetablePeriod = {
        findMany: jest.fn().mockResolvedValue([]), // No conflicts
        create: jest.fn().mockResolvedValue(mockPeriod),
      };

      const result = await service.createPeriod(mockSchoolId, mockDto);

      expect(schoolRepository.findById).toHaveBeenCalledWith(mockSchoolId);
      expect(result).toHaveProperty('id', 'period-1');
    });

    it('should throw BadRequestException if school not found', async () => {
      schoolRepository.findById.mockResolvedValue(null);

      await expect(service.createPeriod(mockSchoolId, mockDto)).rejects.toThrow(
        BadRequestException
      );
    });

    it('should throw NotFoundException if term not found', async () => {
      const mockSchool = TestUtils.createMockSchool({ id: mockSchoolId });
      schoolRepository.findById.mockResolvedValue(mockSchool as any);
      (prisma.term.findUnique as jest.Mock).mockResolvedValue(null);

      await expect(service.createPeriod(mockSchoolId, mockDto)).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException if neither classId nor classArmId provided', async () => {
      const mockSchool = TestUtils.createMockSchool({ id: mockSchoolId });
      const mockTerm = {
        id: 'term-1',
        academicSession: { schoolId: mockSchoolId },
      };

      schoolRepository.findById.mockResolvedValue(mockSchool as any);
      (prisma.term.findUnique as jest.Mock).mockResolvedValue(mockTerm as any);

      const invalidDto = { ...mockDto };
      delete invalidDto.classId;

      await expect(service.createPeriod(mockSchoolId, invalidDto)).rejects.toThrow(
        BadRequestException
      );
    });
  });

  describe('detectConflicts', () => {
    it('should detect teacher conflicts', async () => {
      const mockSchoolId = 'school-1';
      const mockDto: CreateTimetablePeriodDto = {
        termId: 'term-1',
        classId: 'class-1',
        dayOfWeek: DayOfWeek.MONDAY,
        startTime: '08:00',
        endTime: '09:00',
        type: PeriodType.LESSON,
        subjectId: 'subject-1',
        teacherId: 'teacher-1',
      };

      const conflictingPeriod = {
        id: 'period-2',
        teacherId: 'teacher-1',
        dayOfWeek: DayOfWeek.MONDAY,
        startTime: '08:00',
        endTime: '09:00',
      };

      (prisma as any).timetablePeriod = {
        findMany: jest.fn().mockResolvedValue([conflictingPeriod]),
      };

      const conflict = await (service as any).detectConflicts(mockDto, mockSchoolId);

      expect(conflict).toBeDefined();
      expect(conflict.type).toBe('TEACHER');
    });

    it('looks across every class, not just this one', async () => {
      const findMany = jest.fn().mockResolvedValue([]);
      (prisma as any).timetablePeriod = { findMany };
      await (service as any).detectConflicts(
        {
          termId: 'term-1', classArmId: 'arm-3a', dayOfWeek: DayOfWeek.MONDAY,
          startTime: '08:15', endTime: '09:00', type: PeriodType.LESSON, teacherId: 'ada',
        },
        'school-1',
        'p-1',
      );
      const where = findMany.mock.calls[0][0].where;
      expect(where.classArmId).toBeUndefined();
      expect(where.classId).toBeUndefined();
      expect(where.OR).toEqual([{ teacherId: 'ada' }]);
    });

    it('finds the teacher busy in another class, but not in its own class', async () => {
      const dto = {
        termId: 'term-1', classArmId: 'arm-3a', dayOfWeek: DayOfWeek.MONDAY,
        startTime: '08:15', endTime: '09:00', type: PeriodType.LESSON, teacherId: 'ada',
      };
      (prisma as any).timetablePeriod = {
        findMany: jest.fn().mockResolvedValue([
          { id: 'own', classArmId: 'arm-3a', teacherId: 'ada', startTime: '08:15', endTime: '09:00' },
        ]),
      };
      expect(await (service as any).detectConflicts(dto, 'school-1', 'p-1')).toBeNull();

      (prisma as any).timetablePeriod = {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'other', classArmId: 'arm-1a', teacherId: 'ada', startTime: '08:15', endTime: '09:00',
            teacher: { firstName: 'Ada', lastName: 'Okafor' }, classArm: { name: 'A', classLevel: { name: 'JSS 1' } },
          },
        ]),
      };
      const clash = await (service as any).detectConflicts(dto, 'school-1', 'p-1');
      expect(clash?.type).toBe('TEACHER');
      expect(clash?.message).toContain('Ada Okafor');
    });
  });

  describe('findTeacherClashes (whole-week save)', () => {
    it('reports lessons whose teacher is in another class at the same time, in one query', async () => {
      const findMany = jest.fn().mockResolvedValue([
        {
          teacherId: 'ada', classArmId: 'arm-1a', classId: null, dayOfWeek: 'MONDAY', startTime: '08:15', endTime: '09:00',
          teacher: { firstName: 'Ada', lastName: 'Okafor' }, classArm: { name: 'A', classLevel: { name: 'JSS 1' } }, class: null,
        },
        // Same teacher in this class: replaced by the save, never a clash
        {
          teacherId: 'ada', classArmId: 'arm-3a', classId: null, dayOfWeek: 'TUESDAY', startTime: '08:15', endTime: '09:00',
          teacher: { firstName: 'Ada', lastName: 'Okafor' }, classArm: { name: 'A', classLevel: { name: 'JSS 3' } }, class: null,
        },
      ]);
      (prisma as any).timetablePeriod = { findMany };
      const clashes = await (service as any).findTeacherClashes('term-1', { classArmId: 'arm-3a' }, [
        { dayOfWeek: 'MONDAY', startTime: '08:15', endTime: '09:00', type: 'LESSON', teacherId: 'ada' },
        { dayOfWeek: 'TUESDAY', startTime: '08:15', endTime: '09:00', type: 'LESSON', teacherId: 'ada' },
        { dayOfWeek: 'MONDAY', startTime: '10:30', endTime: '11:00', type: 'BREAK', teacherId: null },
      ]);
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(clashes).toEqual(['Ada Okafor teaches JSS 1 A on Mon at 08:15']);
    });
  });

  describe('ended terms', () => {
    it('refuses changes to a term that has ended', async () => {
      (prisma as any).term = {
        findUnique: jest.fn().mockResolvedValue({ id: 't1', status: 'COMPLETED', academicSession: { schoolId: 's1' } }),
      };
      await expect(service.assertTermEditable('s1', 't1')).rejects.toThrow(ForbiddenException);
    });

    it('allows the current and later terms', async () => {
      for (const status of ['ACTIVE', 'DRAFT']) {
        (prisma as any).term = {
          findUnique: jest.fn().mockResolvedValue({ id: 't1', status, academicSession: { schoolId: 's1' } }),
        };
        await expect(service.assertTermEditable('s1', 't1')).resolves.toBeDefined();
      }
    });
  });

  describe('copyTerm', () => {
    const lesson = (o: any) => ({
      dayOfWeek: 'MONDAY', startTime: '08:15', endTime: '09:00', type: 'LESSON', subjectId: 'maths',
      courseId: null, roomId: null, classId: null, teacherId: null, ...o,
    });
    function setup(source: any[], existing: any[], teachers = ['ada', 'chidi']) {
      const created: any[] = [];
      const deleted: any[] = [];
      (prisma as any).term = {
        findUnique: jest.fn(({ where }: any) =>
          Promise.resolve({ id: where.id, status: where.id === 'to' ? 'DRAFT' : 'COMPLETED', academicSession: { schoolId: 's1' } }),
        ),
      };
      (prisma as any).timetablePeriod = {
        findMany: jest.fn(({ where }: any) => Promise.resolve(where.termId === 'from' ? source : existing)),
        createMany: jest.fn((a: any) => { created.push(...a.data); return a; }),
        deleteMany: jest.fn((a: any) => { deleted.push(a.where); return a; }),
      };
      (prisma as any).teacher = { findMany: jest.fn().mockResolvedValue(teachers.map((id) => ({ id }))) };
      (prisma as any).$transaction = jest.fn().mockResolvedValue([]);
      return { created, deleted };
    }

    it('copies every class that has no timetable yet, into the new term', async () => {
      const { created } = setup(
        [lesson({ classArmId: 'a1', teacherId: 'ada' }), lesson({ classArmId: 'a2', teacherId: 'chidi', subjectId: 'eng' })],
        [],
      );
      const res = await service.copyTerm('s1', { fromTermId: 'from', toTermId: 'to' });
      expect(res).toEqual({ classesCopied: 2, classesSkipped: 0, lessons: 2, teachersCleared: 0 });
      expect(created.every((p) => p.termId === 'to')).toBe(true);
    });

    it('leaves classes that already have a timetable alone, and avoids clashes with them', async () => {
      const { created } = setup(
        [lesson({ classArmId: 'a1', teacherId: 'ada' }), lesson({ classArmId: 'a2', teacherId: 'ada' })],
        [lesson({ classArmId: 'a2', teacherId: 'ada', termId: 'to' })],
      );
      const res = await service.copyTerm('s1', { fromTermId: 'from', toTermId: 'to' });
      expect(res.classesCopied).toBe(1);
      expect(res.classesSkipped).toBe(1);
      // a1's Monday 08:15 would put Ada in two classes: the lesson stays, the teacher is cleared
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ classArmId: 'a1', subjectId: 'maths', teacherId: null });
      expect(res.teachersCleared).toBe(1);
    });

    it('drops teachers who have left the school', async () => {
      const { created } = setup([lesson({ classArmId: 'a1', teacherId: 'gone' })], [], ['ada']);
      await service.copyTerm('s1', { fromTermId: 'from', toTermId: 'to' });
      expect(created[0].teacherId).toBeNull();
    });

    it('will not copy into an ended term', async () => {
      setup([], []);
      (prisma as any).term.findUnique = jest.fn().mockResolvedValue({ id: 'x', status: 'COMPLETED', academicSession: { schoolId: 's1' } });
      await expect(service.copyTerm('s1', { fromTermId: 'from', toTermId: 'to' })).rejects.toThrow(ForbiddenException);
    });
  });

  describe('retimeTerm', () => {
    const day = [
      { startTime: '07:45', endTime: '08:30', type: 'LESSON' },
      { startTime: '08:30', endTime: '09:15', type: 'LESSON' },
      { startTime: '09:15', endTime: '09:45', type: 'BREAK' },
      { startTime: '09:45', endTime: '10:30', type: 'LESSON' },
    ];
    function setup(rows: any[]) {
      const created: any[] = [];
      (prisma as any).term = {
        findUnique: jest.fn().mockResolvedValue({ id: 't1', status: 'ACTIVE', academicSession: { schoolId: 's1' } }),
      };
      (prisma as any).timetablePeriod = {
        findMany: jest.fn().mockResolvedValue(rows),
        createMany: jest.fn((a: any) => { created.push(...a.data); return a; }),
        deleteMany: jest.fn((a: any) => a),
      };
      (prisma as any).$transaction = jest.fn().mockResolvedValue([]);
      return created;
    }
    const row = (o: any) => ({
      dayOfWeek: 'MONDAY', type: 'LESSON', subjectId: null, courseId: null, teacherId: null, roomId: null,
      classId: null, classArmId: 'a1', classArm: { name: 'A', classLevel: { name: 'JSS 1' } }, ...o,
    });

    it('keeps each lesson in its place in the day and uses the new times and breaks', async () => {
      const created = setup([
        row({ startTime: '08:15', endTime: '09:00', subjectId: 'maths', teacherId: 'ada' }),
        row({ startTime: '09:00', endTime: '09:45', subjectId: 'eng' }),
        row({ startTime: '10:30', endTime: '11:00', type: 'BREAK' }),
        row({ startTime: '11:00', endTime: '11:45', subjectId: 'bio' }),
      ]);
      const res = await service.retimeTerm('s1', { termId: 't1', schoolType: 'SECONDARY', periods: day });
      expect(res).toEqual({ moved: 1, skipped: [] });
      const lessons = created.filter((p) => p.type === 'LESSON');
      expect(lessons.map((p) => [p.startTime, p.subjectId, p.teacherId])).toEqual([
        ['07:45', 'maths', 'ada'],
        ['08:30', 'eng', null],
        ['09:45', 'bio', null],
      ]);
      expect(created.filter((p) => p.type === 'BREAK').map((p) => p.startTime)).toEqual(['09:15']);
    });

    it('leaves a class alone when its day has more lessons than the new day', async () => {
      const created = setup([
        row({ startTime: '08:15', endTime: '09:00', subjectId: 'a' }),
        row({ startTime: '09:00', endTime: '09:45', subjectId: 'b' }),
        row({ startTime: '09:45', endTime: '10:30', subjectId: 'c' }),
        row({ startTime: '11:00', endTime: '11:45', subjectId: 'd' }),
      ]);
      const res = await service.retimeTerm('s1', { termId: 't1', schoolType: 'SECONDARY', periods: day });
      expect(res).toEqual({ moved: 0, skipped: ['JSS 1 A'] });
      expect(created).toHaveLength(0);
    });

    it('gives a shorter Friday fewer lessons and no late break', async () => {
      const created = setup([
        row({ startTime: '08:15', endTime: '09:00', subjectId: 'maths' }),
        row({ dayOfWeek: 'FRIDAY', startTime: '08:15', endTime: '09:00', subjectId: 'eng' }),
        row({ dayOfWeek: 'FRIDAY', startTime: '09:00', endTime: '09:45' }),
      ]);
      const shortFriday = day.map((p) => (p.startTime >= '09:15' ? { ...p, days: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY'] } : p));
      const res = await service.retimeTerm('s1', { termId: 't1', schoolType: 'SECONDARY', periods: shortFriday });
      expect(res).toEqual({ moved: 1, skipped: [] });
      const friday = created.filter((p) => p.dayOfWeek === 'FRIDAY').map((p) => [p.startTime, p.type]);
      expect(friday).toEqual([['07:45', 'LESSON'], ['08:30', 'LESSON']]);
      expect(created.filter((p) => p.dayOfWeek === 'MONDAY')).toHaveLength(4);
    });

    it('leaves a class alone when its Friday has more lessons than the shorter Friday allows', async () => {
      const created = setup([
        row({ dayOfWeek: 'FRIDAY', startTime: '08:15', endTime: '09:00', subjectId: 'a' }),
        row({ dayOfWeek: 'FRIDAY', startTime: '09:00', endTime: '09:45', subjectId: 'b' }),
        row({ dayOfWeek: 'FRIDAY', startTime: '11:00', endTime: '11:45', subjectId: 'c' }),
      ]);
      const shortFriday = day.map((p) => (p.startTime >= '09:15' ? { ...p, days: ['MONDAY'] } : p));
      const res = await service.retimeTerm('s1', { termId: 't1', schoolType: 'SECONDARY', periods: shortFriday });
      expect(res.skipped).toEqual(['JSS 1 A']);
      expect(created).toHaveLength(0);
    });
  });
});
