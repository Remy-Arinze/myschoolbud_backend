import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../database/prisma.service';
import { SchoolRepository } from '../schools/domain/repositories/school.repository';
import {
  CreateTimetablePeriodDto,
  CreateMasterScheduleDto,
  ReplaceTimetableDto,
} from './dto/create-timetable-period.dto';
import { TimetablePeriodDto, ConflictInfo } from './dto/timetable.dto';
import { DayOfWeek, PeriodType } from './dto/create-timetable-period.dto';
import { NotificationInboxService } from '../notification/notification-inbox.service';
import { buildTimetableNotices, type ChangeReason, type ClassChange } from './timetable-change-notice';

/** The fields a before/after timetable comparison needs. */
const NOTICE_SELECT = { dayOfWeek: true, startTime: true, type: true, subjectId: true, courseId: true, teacherId: true, optionBlockId: true } as const;

/**
 * Service for managing timetables with conflict detection
 */
/** Timetables of a term that has ended are kept for reference and can't be changed. */
export const TERM_ENDED_MESSAGE =
  "This term has ended. Its timetables are kept for reference and can't be changed.";
function assertTermOpen(term: { status?: string | null }) {
  if (term.status === 'COMPLETED' || term.status === 'ARCHIVED') {
    throw new ForbiddenException(TERM_ENDED_MESSAGE);
  }
}

/** An option block lesson's options, for every reader that shows it */
const BLOCK_INCLUDE = {
  select: {
    id: true,
    name: true,
    options: {
      select: {
        subjectId: true,
        teacherId: true,
        subject: { select: { name: true } },
        teacher: { select: { firstName: true, lastName: true } },
      },
    },
  },
} as const;

@Injectable()
export class TimetableService {
  private readonly logger = new Logger(TimetableService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly schoolRepository: SchoolRepository,
    private readonly notificationInbox: NotificationInboxService,
  ) { }

  // Access Prisma models using bracket notation for reserved keywords
  private get timetablePeriodModel() {
    return (this.prisma as any)['timetablePeriod'];
  }

  /**
   * Create a timetable period with conflict detection
   */
  async createPeriod(schoolId: string, dto: CreateTimetablePeriodDto): Promise<TimetablePeriodDto> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Validate term exists and belongs to school
    const term = await this.prisma.term.findUnique({
      where: { id: dto.termId },
      include: { academicSession: true },
    });

    if (!term || term.academicSession.schoolId !== school.id) {
      throw new NotFoundException('Term not found');
    }
    assertTermOpen(term);

    // Validate either classId or classArmId is provided
    if (!dto.classId && !dto.classArmId) {
      throw new BadRequestException('Either classId or classArmId must be provided');
    }

    // Validate class exists if classId is provided
    if (dto.classId) {
      const classData = await this.prisma.class.findUnique({
        where: { id: dto.classId },
      });

      if (!classData || classData.schoolId !== school.id) {
        throw new NotFoundException('Class not found');
      }
    }

    // Validate class arm exists if classArmId is provided
    let classArmForPeriod: { classLevel: { type: string; schoolId: string } } | null = null;
    if (dto.classArmId) {
      classArmForPeriod = await this.prisma.classArm.findUnique({
        where: { id: dto.classArmId },
        include: { classLevel: true },
      });

      if (!classArmForPeriod || classArmForPeriod.classLevel.schoolId !== school.id) {
        throw new NotFoundException('Class arm not found');
      }
    }

    // Check for conflicts
    const conflict = await this.detectConflicts(dto, school.id);
    if (conflict) {
      throw new ConflictException(conflict.message);
    }

    // Validate time format
    this.validateTimeFormat(dto.startTime);
    this.validateTimeFormat(dto.endTime);

    // Validate time range
    if (dto.startTime >= dto.endTime) {
      throw new BadRequestException('Start time must be before end time');
    }

    // REQ-P3: For PRIMARY LESSON periods with no explicit teacherId, auto-fill the class teacher
    let resolvedTeacherId = dto.teacherId || null;
    if (dto.classArmId && !dto.teacherId && classArmForPeriod) {
      const periodType = dto.type || PeriodType.LESSON;
      if (classArmForPeriod.classLevel.type === 'PRIMARY' && periodType === PeriodType.LESSON) {
        resolvedTeacherId = await this.resolvePrimaryTeacher(dto.classArmId);
      }
    }

    // An option block lesson: the block must be this arm's level's, and its teachers free then
    if (dto.optionBlockId) {
      const arm = dto.classArmId
        ? await this.prisma.classArm.findUnique({ where: { id: dto.classArmId }, select: { classLevelId: true } })
        : null;
      const block = arm
        ? await this.prisma.optionBlock.findFirst({ where: { id: dto.optionBlockId, schoolId, classLevelId: arm.classLevelId }, select: { id: true } })
        : null;
      if (!block) throw new BadRequestException("That option block doesn't belong to this class's level.");
      const clashes = await this.findTeacherClashes(dto.termId, { classArmId: dto.classArmId }, [
        { dayOfWeek: dto.dayOfWeek, startTime: dto.startTime, endTime: dto.endTime, type: PeriodType.LESSON, teacherId: null, optionBlockId: dto.optionBlockId },
      ]);
      if (clashes.length) throw new ConflictException(`Some teachers would be in two classes at once: ${clashes[0]}.`);
      resolvedTeacherId = null as any;
    }

    // Create period
    const period = await this.timetablePeriodModel.create({
      data: {
        dayOfWeek: dto.dayOfWeek,
        startTime: dto.startTime,
        endTime: dto.endTime,
        type: dto.type || PeriodType.LESSON,
        subjectId: dto.optionBlockId ? null : dto.subjectId || null,
        optionBlockId: dto.optionBlockId || null,
        courseId: dto.courseId || null,
        teacherId: resolvedTeacherId,
        roomId: dto.roomId || null,
        classId: dto.classId || null,
        classArmId: dto.classArmId || null,
        termId: dto.termId,
      },
      include: {
        subject: true,
        course: true,
        class: true,
        teacher: true,
        room: true,
        classArm: {
          include: {
            classLevel: true,
          },
        },
      },
    });

    const periodDto = this.mapToPeriodDto(period);

    void this.notifyTimetableChange(schoolId, {
      classId: dto.classId,
      classArmId: dto.classArmId,
      teacherId: resolvedTeacherId || undefined,
    });

    // REQ-2 + REQ-3: For SECONDARY periods with a subject, classArm, and teacher —
    // sync the ClassTeacher record and warn if it diverges from an existing designation.
    const warnings: string[] = [];
    if (
      period.subjectId &&
      period.classArmId &&
      period.teacherId &&
      period.type === 'LESSON'
    ) {
      warnings.push(...(await this.syncClassTeacherFromPeriod(period)));
    }

    if (warnings.length > 0) {
      (periodDto as any).warnings = warnings;
    }

    return periodDto;
  }

  /**
   * REQ-2 + REQ-3: Sync a ClassTeacher record from a timetable period.
   * - If no ClassTeacher exists for (classArmId, subjectId, sessionId), create one.
   * - If one exists with a DIFFERENT teacher, update it (timetable is source of truth)
   *   and return a warning message.
   * - Returns an array of warning strings (empty if no mismatch).
   */
  private async syncClassTeacherFromPeriod(period: any): Promise<string[]> {
    const warnings: string[] = [];

    // Only applies to SECONDARY class arms
    const classArm = await this.prisma.classArm.findUnique({
      where: { id: period.classArmId },
      include: { classLevel: true },
    });
    if (!classArm || classArm.classLevel.type !== 'SECONDARY') {
      return warnings;
    }

    // Find the active session for this term
    const term = await this.prisma.term.findUnique({
      where: { id: period.termId },
      include: { academicSession: true },
    });
    if (!term) return warnings;

    const sessionId = term.academicSessionId;
    const { subjectId, classArmId, teacherId } = period;

    const existing = await this.prisma.classTeacher.findFirst({
      where: { subjectId, classArmId, sessionId },
      include: {
        teacher: { select: { firstName: true, lastName: true } },
        subjectRef: { select: { name: true } },
        classArm: { include: { classLevel: { select: { name: true } } } },
      },
    });

    if (!existing) {
      // No assignment yet — create one
      await this.prisma.classTeacher.upsert({
        where: {
          classArmId_subjectId_sessionId: { classArmId, subjectId, sessionId },
        },
        create: {
          classArmId,
          subjectId,
          sessionId,
          teacherId,
          isPrimary: false,
          isFormTeacher: false,
        },
        update: { teacherId },
      });
    } else if (existing.teacherId !== teacherId) {
      // Mismatch — update to match timetable and warn
      const oldTeacherName = existing.teacher
        ? `${existing.teacher.firstName} ${existing.teacher.lastName}`
        : existing.teacherId;
      const subjectName = existing.subjectRef?.name || subjectId;
      const className = existing.classArm
        ? `${existing.classArm.classLevel.name} ${existing.classArm.name}`
        : classArmId;

      await this.prisma.classTeacher.update({
        where: { id: existing.id },
        data: { teacherId },
      });

      warnings.push(
        `Class assignment updated: "${subjectName}" in ${className} was designated to ${oldTeacherName}. ` +
          `Timetable assignment has been synced to the new teacher.`
      );
    }
    // If existing.teacherId === teacherId, no action needed

    return warnings;
  }

  /**
   * REQ-P3: Resolve the primary class teacher for a PRIMARY class arm.
   * Returns the teacherId of the ClassTeacher with isPrimary=true, or null if none exists.
   */
  private async resolvePrimaryTeacher(classArmId: string): Promise<string | null> {
    const ct = await this.prisma.classTeacher.findFirst({
      where: { classArmId, isPrimary: true },
      select: { teacherId: true },
    });
    return ct?.teacherId ?? null;
  }

  async createMasterSchedule(
    schoolId: string,
    dto: CreateMasterScheduleDto
  ): Promise<{ created: number; skipped: number }> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Validate term
    const term = await this.prisma.term.findUnique({
      where: { id: dto.termId },
      include: { academicSession: true },
    });

    if (!term || term.academicSession.schoolId !== school.id) {
      throw new NotFoundException('Term not found');
    }
    assertTermOpen(term);

    let targets: Array<{ classId?: string; classArmId?: string }> = [];

    if (dto.classId) {
      // Validate class exists
      const classData = await this.prisma.class.findUnique({
        where: { id: dto.classId },
      });
      if (!classData || classData.schoolId !== school.id) {
        throw new NotFoundException('Class not found');
      }
      targets.push({ classId: dto.classId });
    } else if (dto.classArmId) {
      // Validate class arm exists
      const classArm = await this.prisma.classArm.findUnique({
        where: { id: dto.classArmId },
        include: { classLevel: true },
      });
      if (!classArm || classArm.classLevel.schoolId !== school.id) {
        throw new NotFoundException('Class arm not found');
      }
      targets.push({ classArmId: dto.classArmId });
    } else {
      // Fallback: Get all active class arms for the school
      const classArms = await this.prisma.classArm.findMany({
        where: {
          classLevel: {
            schoolId: school.id,
          },
          isActive: true,
        },
      });
      targets = classArms.map((ca) => ({ classArmId: ca.id }));
    }

    const periodsToCreate: any[] = [];

    for (const target of targets) {
      for (const periodDef of dto.periods) {
        periodsToCreate.push({
          dayOfWeek: periodDef.dayOfWeek,
          startTime: periodDef.startTime,
          endTime: periodDef.endTime,
          type: periodDef.type || PeriodType.LESSON,
          classId: target.classId || null,
          classArmId: target.classArmId || null,
          termId: dto.termId,
        });
      }
    }

    let created = 0;
    let skipped = 0;

    if (periodsToCreate.length > 0) {
      const result = await this.timetablePeriodModel.createMany({
        data: periodsToCreate,
        skipDuplicates: true,
      });

      created = result.count;
      skipped = periodsToCreate.length - created;
    }

    return { created, skipped };
  }

  /**
   * Get timetable for a class arm
   */
  async getTimetableForClassArm(
    schoolId: string,
    classArmId: string,
    termId: string
  ): Promise<TimetablePeriodDto[]> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    const periods = await this.timetablePeriodModel.findMany({
      where: {
        classArmId: classArmId,
        termId: termId,
      },
      include: {
        optionBlock: BLOCK_INCLUDE,
        subject: true,
        course: true,
        class: true,
        teacher: true,
        room: true,
        classArm: {
          include: {
            classLevel: true,
          },
        },
      },
      orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
    });

    return periods.map((p: any) => this.mapToPeriodDto(p));
  }

  /**
   * Get timetable for a teacher
   * Returns all periods where the teacher is assigned, grouped by day
   * Includes:
   * 1. Periods where teacherId is explicitly set
   * 2. Periods for classes where teacher is assigned (via ClassTeacher)
   *    - For PRIMARY: All periods for assigned classes
   *    - For SECONDARY: Periods where subject matches teacher's assignment
   *    - For TERTIARY: Periods for assigned courses
   */
  async getTimetableForTeacher(
    schoolId: string,
    teacherId: string,
    termId: string
  ): Promise<TimetablePeriodDto[]> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Validate teacher exists and belongs to school
    // Note: teacherId parameter can be either the database id or the unique teacherId field
    const teacher = await this.prisma.teacher.findFirst({
      where: {
        OR: [{ id: teacherId }, { teacherId: teacherId }],
        schoolId: school.id,
      },
      include: {
        classTeachers: {
          include: {
            class: true,
            classArm: {
              include: {
                classLevel: true,
              },
            },
          },
        },
      },
    });

    if (!teacher) {
      throw new NotFoundException('Teacher not found');
    }

    // Build conditions for periods where teacher is assigned
    const orConditions: any[] = [
      // Periods where teacherId is explicitly set to this teacher
      // This covers SECONDARY timetable-based assignments and any direct teacher assignment
      { teacherId: teacher.id },
      // Option block lessons where this teacher takes one of the groups
      { optionBlock: { options: { some: { teacherId: teacher.id } } } },
    ];

    // Add conditions for each class/classArm assignment based on school type
    for (const ct of teacher.classTeachers) {
      if (ct.classArmId && ct.classArm) {
        const classType = ct.classArm.classLevel?.type;

        if (classType === 'PRIMARY') {
          // PRIMARY: The class teacher teaches ALL subjects in this class,
          // so include every period for the full class timetable
          orConditions.push({ classArmId: ct.classArmId });
        }
        // SECONDARY: Do NOT add classArmId here.
        // A form teacher does NOT teach every subject in their class.
        // Their teaching periods are already covered by the teacherId match above,
        // because the timetable links teachers to periods directly.
      } else if (ct.classId && ct.class) {
        if (ct.class.type === 'TERTIARY') {
          // TERTIARY: Match by courseId
          orConditions.push({ courseId: ct.classId });
        } else if (ct.class.type === 'PRIMARY') {
          // PRIMARY (legacy Class, not ClassArm): Include all periods
          orConditions.push({ classId: ct.classId });
        }
        // SECONDARY legacy Class — same principle: don't include all periods
      }
    }

    // Get all periods for this teacher
    const periods = await this.timetablePeriodModel.findMany({
      where: {
        termId: termId,
        OR: orConditions,
      },
      include: {
        optionBlock: BLOCK_INCLUDE,
        subject: true,
        course: true,
        class: true,
        teacher: true,
        room: true,
        classArm: {
          include: {
            classLevel: true,
          },
        },
        term: true,
      },
      orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
    });

    // A block lesson sits in every arm of the level at once; the teacher has one group there
    const seenBlock = new Set<string>();
    const result: TimetablePeriodDto[] = [];
    for (const p of periods as any[]) {
      if (!p.optionBlock) {
        result.push(this.mapToPeriodDto(p));
        continue;
      }
      const mine = p.optionBlock.options.find((o: any) => o.teacherId === teacher.id);
      if (!mine) continue;
      const key = `${p.optionBlock.id}|${p.dayOfWeek}|${p.startTime}`;
      if (seenBlock.has(key)) continue;
      seenBlock.add(key);
      const dto = this.mapToPeriodDto(p);
      dto.subjectId = mine.subjectId;
      dto.subjectName = mine.subject.name;
      dto.teacherId = teacher.id;
      dto.teacherName = `${teacher.firstName} ${teacher.lastName}`;
      dto.classArmName = `${p.classArm?.classLevel?.name ?? ''} · ${p.optionBlock.name}`.trim();
      result.push(dto);
    }
    return this.detectTimeConflicts(result);
  }

  /**
   * Get timetable for a class or classArm
   * The classId parameter can be either a Class ID or a ClassArm ID
   */
  async getTimetableForClass(
    schoolId: string,
    classId: string,
    termId: string
  ): Promise<TimetablePeriodDto[]> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Check if this is a ClassArm ID first
    const classArm = await this.prisma.classArm.findUnique({
      where: { id: classId },
    });

    // Build where clause based on whether it's a ClassArm or Class
    const whereClause: any = {
      termId: termId,
    };

    if (classArm) {
      // It's a ClassArm ID
      whereClause.classArmId = classId;
    } else {
      // It's a Class ID - check both classId and courseId for TERTIARY
      whereClause.OR = [{ classId: classId }, { courseId: classId }];
    }

    const periods = await this.timetablePeriodModel.findMany({
      where: whereClause,
      include: {
        optionBlock: BLOCK_INCLUDE,
        subject: true,
        course: true,
        class: true,
        teacher: true,
        room: true,
        classArm: {
          include: {
            classLevel: true,
          },
        },
      },
      orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
    });

    return periods.map((p: any) => this.mapToPeriodDto(p));
  }

  /**
   * Get timetable for a student (Hybrid approach for TERTIARY)
   * For PRIMARY/SECONDARY: Returns timetable for student's class level (existing logic)
   * For TERTIARY: Merges home class timetable + course registration subjects
   */
  async getTimetableForStudent(
    schoolId: string,
    studentId: string,
    termId: string
  ): Promise<TimetablePeriodDto[]> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Get student with enrollment
    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: {
        enrollments: {
          where: {
            schoolId: school.id,
            isActive: true,
          },
          include: {
            class: true,
            classArm: {
              include: {
                classLevel: true,
              },
            },
          },
          take: 1,
        },
      },
    });

    if (!student || student.enrollments.length === 0) {
      throw new NotFoundException('Student not found or not enrolled in this school');
    }

    const enrollment = student.enrollments[0];
    const classData = enrollment.class;

    // Check if this is a TERTIARY institution
    const isTertiary = school.hasTertiary && classData?.type === 'TERTIARY';

    if (!isTertiary) {
      // PRIMARY/SECONDARY: Check if enrollment has ClassArm (for schools using ClassArms)
      if (enrollment.classArmId && enrollment.classArm) {
        // School uses ClassArms - get timetable for ClassArm
        const periods = await this.getTimetableForClassArm(schoolId, enrollment.classArmId, termId);
        return this.personaliseBlocks(periods, student.id, enrollment.classArmId, termId);
      }
      // Fallback to Class timetable (for schools without ClassArms - backward compatibility)
      if (classData?.id) {
        return this.getTimetableForClass(schoolId, classData.id, termId);
      }
      // If no class either, return empty timetable
      return [];
    }

    // TERTIARY: Hybrid approach - merge home class timetable + course registrations
    const [homeClassTimetable, courseRegistrations] = await Promise.all([
      // 1. Get home class timetable (e.g., 400 Level)
      this.getTimetableForClass(schoolId, classData.id, termId),
      // 2. Get active course registrations for this student and term
      (this.prisma as any).courseRegistration.findMany({
        where: {
          studentId: student.id,
          termId: termId,
          isActive: true,
        },
        include: {
          subject: {
            select: {
              id: true,
              name: true,
              code: true,
            },
          },
        },
      }),
    ]);

    // 3. Get timetable slots for registered subjects (carry-overs)
    const registeredSubjectIds = courseRegistrations.map((cr: any) => cr.subjectId);
    let registeredSubjectTimetable: TimetablePeriodDto[] = [];

    if (registeredSubjectIds.length > 0) {
      const registeredPeriods = await this.timetablePeriodModel.findMany({
        where: {
          termId: termId,
          subjectId: { in: registeredSubjectIds },
        },
        include: {
          subject: true,
          course: true,
          class: true,
          teacher: true,
          room: true,
          classArm: {
            include: {
              classLevel: true,
            },
          },
        },
        orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
      });

      registeredSubjectTimetable = registeredPeriods.map((p: any) => {
        const dto = this.mapToPeriodDto(p);
        // Mark as from course registration
        (dto as any).isFromCourseRegistration = true;
        return dto;
      });
    }

    // 4. Merge both timetables
    const mergedTimetable = [...homeClassTimetable, ...registeredSubjectTimetable];

    // 5. Detect conflicts (time overlaps)
    const timetableWithConflicts = this.detectTimeConflicts(mergedTimetable);

    return timetableWithConflicts;
  }

  /**
   * Detect time conflicts in a merged timetable
   * Two periods conflict if they overlap in time on the same day
   */
  private detectTimeConflicts(periods: TimetablePeriodDto[]): TimetablePeriodDto[] {
    const periodsWithConflicts = periods.map((period) => ({ ...period }));

    for (let i = 0; i < periodsWithConflicts.length; i++) {
      const period1 = periodsWithConflicts[i];
      const conflicts: string[] = [];
      let conflictMessage = '';

      for (let j = i + 1; j < periodsWithConflicts.length; j++) {
        const period2 = periodsWithConflicts[j];

        // Check if periods are on the same day and overlap in time
        if (
          period1.dayOfWeek === period2.dayOfWeek &&
          this.doPeriodsOverlap(
            period1.startTime,
            period1.endTime,
            period2.startTime,
            period2.endTime
          )
        ) {
          conflicts.push(period2.id);
          const message = `${this.periodClashLabel(period1)} overlaps ${this.periodClashLabel(period2)} at ${period1.startTime} on ${this.formatDayLabel(period1.dayOfWeek)}`;
          period2.hasConflict = true;
          period2.conflictingPeriodIds = period2.conflictingPeriodIds || [];
          if (!period2.conflictingPeriodIds.includes(period1.id)) {
            period2.conflictingPeriodIds.push(period1.id);
          }
          period2.conflictMessage = period2.conflictMessage
            ? `${period2.conflictMessage} ${message}`
            : message;
          conflictMessage = conflictMessage ? `${conflictMessage} ${message}` : message;
        }
      }

      if (conflicts.length > 0) {
        period1.hasConflict = true;
        period1.conflictingPeriodIds = [
          ...new Set([...(period1.conflictingPeriodIds || []), ...conflicts]),
        ];
        if (conflictMessage && !period1.conflictMessage?.includes(conflictMessage)) {
          period1.conflictMessage = period1.conflictMessage
            ? `${period1.conflictMessage} ${conflictMessage}`
            : conflictMessage;
        }
      }
    }

    return periodsWithConflicts;
  }

  private periodClashLabel(period: TimetablePeriodDto): string {
    const subject = period.subjectName || period.courseName || 'Lesson';
    const cls = period.classArmName || period.className;
    return cls ? `${subject} in ${cls}` : subject;
  }

  private formatDayLabel(day: string): string {
    if (!day) return '';
    return day.charAt(0).toUpperCase() + day.slice(1).toLowerCase();
  }

  /**
   * Check if two time periods overlap
   * Periods overlap if: startTime1 < endTime2 AND endTime1 > startTime2
   */
  private doPeriodsOverlap(start1: string, end1: string, start2: string, end2: string): boolean {
    // Times are in HH:mm format, so string comparison works for lexicographic ordering
    return start1 < end2 && end1 > start2;
  }

  /**
   * Get all timetables for a school type (grouped by class)
   */
  async getTimetablesForSchoolType(
    schoolId: string,
    schoolType?: 'PRIMARY' | 'SECONDARY' | 'TERTIARY',
    termId?: string
  ): Promise<Record<string, TimetablePeriodDto[]>> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Build where clause that handles both Class and ClassArm periods
    const orConditions: any[] = [];

    // Condition for periods linked to Class records
    const classCondition: any = {
      class: {
        schoolId: school.id,
        ...(schoolType ? { type: schoolType } : {}),
      },
    };
    orConditions.push(classCondition);

    // Condition for periods linked to ClassArm records (for PRIMARY/SECONDARY)
    if (!schoolType || schoolType === 'PRIMARY' || schoolType === 'SECONDARY') {
      const classArmCondition: any = {
        classArm: {
          classLevel: {
            schoolId: school.id,
            ...(schoolType ? { type: schoolType } : {}),
          },
        },
      };
      orConditions.push(classArmCondition);
    }

    const where: any = {
      OR: orConditions,
    };

    if (termId) {
      where.termId = termId;
    }

    const periods = await this.timetablePeriodModel.findMany({
      where,
      include: {
        optionBlock: BLOCK_INCLUDE,
        subject: true,
        course: true,
        class: true,
        teacher: true,
        room: true,
        classArm: {
          include: {
            classLevel: true,
          },
        },
        term: true,
      },
      orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
    });

    // Group periods by class or classArm
    const timetablesByClass: Record<string, TimetablePeriodDto[]> = {};
    periods.forEach((period: any) => {
      // Use classArmId for ClassArm periods, classId for Class periods
      const groupId = period.classArmId || period.classId;
      if (groupId) {
        if (!timetablesByClass[groupId]) {
          timetablesByClass[groupId] = [];
        }
        timetablesByClass[groupId].push(this.mapToPeriodDto(period));
      }
    });

    return timetablesByClass;
  }

  /**
   * Update a timetable period
   */
  async updatePeriod(
    schoolId: string,
    periodId: string,
    dto: Partial<CreateTimetablePeriodDto>
  ): Promise<TimetablePeriodDto> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    const period = await this.timetablePeriodModel.findUnique({
      where: { id: periodId },
      include: {
        term: {
          include: {
            academicSession: true,
          },
        },
      },
    });

    if (!period || period.term.academicSession.schoolId !== school.id) {
      throw new NotFoundException('Timetable period not found');
    }
    assertTermOpen(period.term);

    // Check for conflicts if teacher or room is being updated
    if (dto.teacherId || dto.roomId) {
      const conflict = await this.detectConflicts(
        {
          ...period,
          ...dto,
          dayOfWeek: dto.dayOfWeek || period.dayOfWeek,
          startTime: dto.startTime || period.startTime,
          endTime: dto.endTime || period.endTime,
          classArmId: dto.classArmId || period.classArmId,
          termId: dto.termId || period.termId,
        } as CreateTimetablePeriodDto,
        school.id,
        periodId
      );

      if (conflict) {
        throw new ConflictException(conflict.message);
      }
    }

    // Option blocks: placing one clears the subject and teacher; placing a subject clears the block
    if (dto.optionBlockId) {
      const arm = period.classArmId
        ? await this.prisma.classArm.findUnique({ where: { id: period.classArmId }, select: { classLevelId: true } })
        : null;
      const block = await this.prisma.optionBlock.findFirst({
        where: { id: dto.optionBlockId, schoolId: school.id, ...(arm ? { classLevelId: arm.classLevelId } : {}) },
        select: { id: true },
      });
      if (!block || !arm) throw new BadRequestException("That option block doesn't belong to this class's level.");
    }
    // A teacher (or a block's teachers) can't be in two rooms at once, block lessons included
    if (dto.teacherId || dto.optionBlockId) {
      const clashes = await this.findTeacherClashes(
        period.termId,
        period.classArmId ? { classArmId: period.classArmId } : { classId: period.classId ?? undefined },
        [{
          dayOfWeek: dto.dayOfWeek ?? period.dayOfWeek,
          startTime: dto.startTime ?? period.startTime,
          endTime: dto.endTime ?? period.endTime,
          type: PeriodType.LESSON,
          teacherId: dto.optionBlockId ? null : dto.teacherId ?? null,
          optionBlockId: dto.optionBlockId ?? null,
        }],
      );
      if (clashes.length) throw new ConflictException(`Some teachers would be in two classes at once: ${clashes[0]}.`);
    }

    // Check for same-class time overlaps when start or end time is being changed
    if (dto.startTime !== undefined || dto.endTime !== undefined) {
      const effectiveClassArmIdForOverlap = dto.classArmId ?? period.classArmId;
      const effectiveClassIdForOverlap = dto.classId ?? period.classId;
      const effectiveDay = dto.dayOfWeek ?? period.dayOfWeek;
      const effectiveTerm = dto.termId ?? period.termId;
      const effectiveStart = dto.startTime ?? period.startTime;
      const effectiveEnd = dto.endTime ?? period.endTime;

      // Build query to find other periods in the same class/arm + day + term
      const sameClassWhere: any = {
        id: { not: periodId },
        dayOfWeek: effectiveDay,
        termId: effectiveTerm,
      };

      if (effectiveClassArmIdForOverlap) {
        sameClassWhere.classArmId = effectiveClassArmIdForOverlap;
      } else if (effectiveClassIdForOverlap) {
        sameClassWhere.classId = effectiveClassIdForOverlap;
      }

      const sameDayPeriods = await this.timetablePeriodModel.findMany({
        where: sameClassWhere,
      });

      const overlappingPeriod = sameDayPeriods.find((p: any) =>
        this.doPeriodsOverlap(effectiveStart, effectiveEnd, p.startTime, p.endTime)
      );

      if (overlappingPeriod) {
        throw new ConflictException(
          `Time slot ${effectiveStart}–${effectiveEnd} on ${effectiveDay} overlaps with an existing period (${overlappingPeriod.startTime}–${overlappingPeriod.endTime})`
        );
      }
    }

    // Build update data object, only including fields that are provided
    const updateData: any = {};
    if (dto.dayOfWeek !== undefined) updateData.dayOfWeek = dto.dayOfWeek;
    if (dto.startTime !== undefined) updateData.startTime = dto.startTime;
    if (dto.endTime !== undefined) updateData.endTime = dto.endTime;
    if (dto.type !== undefined) updateData.type = dto.type;
    if (dto.subjectId !== undefined) updateData.subjectId = dto.subjectId;
    if (dto.courseId !== undefined) updateData.courseId = dto.courseId;
    if (dto.classId !== undefined) updateData.classId = dto.classId;
    if (dto.teacherId !== undefined) updateData.teacherId = dto.teacherId;
    if (dto.roomId !== undefined) updateData.roomId = dto.roomId;
    if (dto.optionBlockId) {
      updateData.optionBlockId = dto.optionBlockId;
      updateData.subjectId = null;
      updateData.teacherId = null;
      updateData.type = PeriodType.LESSON;
    } else if (dto.subjectId !== undefined || dto.optionBlockId === null) {
      updateData.optionBlockId = null;
    }
    if (dto.classArmId !== undefined) updateData.classArmId = dto.classArmId;

    // Validate time format if times are being updated
    if (updateData.startTime) {
      this.validateTimeFormat(updateData.startTime);
    }
    if (updateData.endTime) {
      this.validateTimeFormat(updateData.endTime);
    }

    // Validate time range if both times are provided
    if (updateData.startTime && updateData.endTime) {
      if (updateData.startTime >= updateData.endTime) {
        throw new BadRequestException('Start time must be before end time');
      }
    } else if (updateData.startTime && period.endTime) {
      if (updateData.startTime >= period.endTime) {
        throw new BadRequestException('Start time must be before end time');
      }
    } else if (updateData.endTime && period.startTime) {
      if (period.startTime >= updateData.endTime) {
        throw new BadRequestException('Start time must be before end time');
      }
    }

    // REQ-P3: For PRIMARY LESSON periods with no teacher, auto-fill the class teacher
    const effectiveClassArmId = updateData.classArmId ?? period.classArmId;
    const effectiveType = updateData.type ?? period.type;
    const effectiveTeacherId = updateData.teacherId ?? period.teacherId;

    if (effectiveClassArmId && !effectiveTeacherId && effectiveType === PeriodType.LESSON) {
      const arm = await this.prisma.classArm.findUnique({
        where: { id: effectiveClassArmId },
        include: { classLevel: true },
      });
      if (arm?.classLevel.type === 'PRIMARY') {
        const primaryTeacherId = await this.resolvePrimaryTeacher(effectiveClassArmId);
        if (primaryTeacherId) {
          updateData.teacherId = primaryTeacherId;
        }
      }
    }

    const updated = await this.timetablePeriodModel.update({
      where: { id: periodId },
      data: updateData,
      include: {
        subject: true,
        course: true,
        class: true,
        teacher: true,
        room: true,
        classArm: {
          include: {
            classLevel: true,
          },
        },
      },
    });

    const updatedDto = this.mapToPeriodDto(updated);

    // REQ-2 + REQ-3: Sync ClassTeacher when teacher is explicitly set on an update
    const warnings: string[] = [];
    if (
      updated.subjectId &&
      updated.classArmId &&
      updated.teacherId &&
      updated.type === 'LESSON'
    ) {
      warnings.push(...(await this.syncClassTeacherFromPeriod(updated)));
    }

    if (warnings.length > 0) {
      (updatedDto as any).warnings = warnings;
    }

    return updatedDto;
  }

  /**
   * Delete a timetable period
   */
  async deletePeriod(schoolId: string, periodId: string): Promise<void> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    const period = await this.timetablePeriodModel.findUnique({
      where: { id: periodId },
      include: {
        term: {
          include: {
            academicSession: true,
          },
        },
      },
    });

    if (!period || period.term.academicSession.schoolId !== school.id) {
      throw new NotFoundException('Timetable period not found');
    }
    assertTermOpen(period.term);

    await this.timetablePeriodModel.delete({
      where: { id: periodId },
    });
  }

  /**
   * Delete all timetable periods for a class and term (delete entire timetable)
   */
  async deleteTimetableForClass(schoolId: string, classId: string, termId: string): Promise<void> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Check if this is a ClassArm ID first
    const classArm = await this.prisma.classArm.findUnique({
      where: { id: classId },
      include: { classLevel: true },
    });

    let isClassArm = false;

    if (classArm) {
      // Validate ClassArm belongs to school
      if (classArm.classLevel.schoolId !== school.id) {
        throw new NotFoundException('Class not found');
      }
      isClassArm = true;
    } else {
      // Check if it's a Class ID
      const classData = await this.prisma.class.findUnique({
        where: { id: classId },
      });

      if (!classData || classData.schoolId !== school.id) {
        throw new NotFoundException('Class not found');
      }
    }

    // Validate term exists and belongs to school
    const term = await this.prisma.term.findUnique({
      where: { id: termId },
      include: {
        academicSession: true,
      },
    });

    if (!term || term.academicSession.schoolId !== school.id) {
      throw new NotFoundException('Term not found');
    }
    assertTermOpen(term);

    // Delete all periods for this class/classArm and term
    if (isClassArm) {
      await this.timetablePeriodModel.deleteMany({
        where: {
          classArmId: classId,
          termId: termId,
        },
      });
    } else {
      await this.timetablePeriodModel.deleteMany({
        where: {
          classId: classId,
          termId: termId,
        },
      });
    }
  }

  /**
   * Replace the entire timetable for a class/classArm+term atomically.
   *
   * Executes in a single Prisma transaction:
   *   1. Delete all existing periods for this class/arm + term
   *   2. Insert all new periods from the payload
   *
   * This replaces the N-request waterfall from the frontend edit table with
   * a single round-trip, eliminating partial-save failures and race conditions.
   *
   * Before writing, teacher clashes with other classes are checked (findTeacherClashes) and the
   * save is refused if any teacher would be in two rooms at once. After writing, a Secondary
   * class's subject teachers ("who teaches what") are synced from its lessons, as the one-lesson
   * create/update does, so score sheets follow the timetable.
   */
  async replaceTimetable(
    schoolId: string,
    dto: ReplaceTimetableDto,
    reason: ChangeReason = 'edit',
  ): Promise<{ replaced: number; notices: string[] }> {
    if (!dto.classId && !dto.classArmId) {
      throw new BadRequestException('Either classId or classArmId must be provided');
    }
    // Validate times before touching the database
    const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
    for (const p of dto.periods) {
      if (!TIME_RE.test(p.startTime)) {
        throw new BadRequestException(`Invalid startTime format: ${p.startTime}`);
      }
      if (!TIME_RE.test(p.endTime)) {
        throw new BadRequestException(`Invalid endTime format: ${p.endTime}`);
      }
      if (p.startTime >= p.endTime) {
        throw new BadRequestException(
          `Period ${p.startTime}–${p.endTime}: start must be before end`
        );
      }
    }

    const whereClause: any = { termId: dto.termId };
    if (dto.classArmId) {
      whereClause.classArmId = dto.classArmId;
    } else {
      whereClause.classId = dto.classId;
    }
    // Only real lessons (a subject or course) put a teacher in the room
    const lessonsForClash = dto.periods.map((p) => ({
      dayOfWeek: p.dayOfWeek,
      startTime: p.startTime,
      endTime: p.endTime,
      type: p.type || PeriodType.LESSON,
      teacherId: p.subjectId || p.courseId ? p.teacherId || null : null,
      optionBlockId: !p.subjectId && p.optionBlockId ? p.optionBlockId : null,
    }));

    // Independent lookups run together (each is a round trip to the database)
    const [school, term, classData, classArm, clashes, before] = await Promise.all([
      this.schoolRepository.findById(schoolId),
      this.prisma.term.findUnique({ where: { id: dto.termId }, include: { academicSession: true } }),
      dto.classId ? this.prisma.class.findUnique({ where: { id: dto.classId } }) : Promise.resolve(null),
      dto.classArmId
        ? this.prisma.classArm.findUnique({ where: { id: dto.classArmId }, include: { classLevel: true } })
        : Promise.resolve(null),
      this.findTeacherClashes(dto.termId, whereClause, lessonsForClash),
      (this.prisma as any).timetablePeriod.findMany({ where: whereClause, select: NOTICE_SELECT }),
    ]);
    if (!school) {
      throw new BadRequestException('School not found');
    }
    if (!term || term.academicSession.schoolId !== school.id) {
      throw new NotFoundException('Term not found');
    }
    assertTermOpen(term);
    if (dto.classId && (!classData || classData.schoolId !== school.id)) {
      throw new NotFoundException('Class not found');
    }
    if (dto.classArmId && (!classArm || classArm.classLevel.schoolId !== school.id)) {
      throw new NotFoundException('Class arm not found');
    }
    // A teacher cannot be in two classes at once
    if (clashes.length > 0) {
      const shown = clashes.slice(0, 3).join('; ');
      const more = clashes.length > 3 ? ` (and ${clashes.length - 3} more)` : '';
      throw new ConflictException(`Some teachers would be in two classes at once: ${shown}${more}.`);
    }

    // Atomic: delete existing + bulk-insert new
    const periodsToCreate = dto.periods.map((p) => ({
      dayOfWeek: p.dayOfWeek,
      startTime: p.startTime,
      endTime: p.endTime,
      type: p.type || PeriodType.LESSON,
      subjectId: p.subjectId || null,
      courseId: p.courseId || null,
      teacherId: p.teacherId || null,
      roomId: p.roomId || null,
      classId: dto.classId || p.classId || null,
      classArmId: dto.classArmId || p.classArmId || null,
      // A block lesson has no single subject or teacher: its options carry them
      optionBlockId: p.optionBlockId && !p.subjectId ? p.optionBlockId : null,
      termId: dto.termId,
    }));
    const blockIds = [...new Set(periodsToCreate.map((p) => p.optionBlockId).filter((b): b is string => !!b))];
    if (blockIds.length) {
      const levelId = classArm?.classLevelId;
      const ok = await this.prisma.optionBlock.count({ where: { id: { in: blockIds }, schoolId, ...(levelId ? { classLevelId: levelId } : {}) } });
      if (ok !== blockIds.length) throw new BadRequestException("An option block doesn't belong to this class's level.");
      for (const p of periodsToCreate) if (p.optionBlockId) p.teacherId = null;
    }

    const [, createResult] = await this.prisma.$transaction([
      (this.prisma as any).timetablePeriod.deleteMany({ where: whereClause }),
      (this.prisma as any).timetablePeriod.createMany({
        data: periodsToCreate,
        skipDuplicates: false,
      }),
    ]);

    // Who teaches what follows the timetable (Secondary arms; Primary has one class teacher)
    const notices =
      classArm && classArm.classLevel.type === 'SECONDARY'
        ? await this.syncSubjectTeachers(classArm.id, term.academicSessionId, periodsToCreate)
        : [];

    if (dto.notify !== false) {
      this.announceChanges(schoolId, term, [
        { classId: dto.classArmId ? null : dto.classId, classArmId: dto.classArmId, label: '', before, after: periodsToCreate },
      ], reason);
    }
    return { replaced: createResult.count, notices };
  }

  /**
   * Make a Secondary arm's subject assignments match its saved lessons, in one read and one
   * write. Each subject goes to the teacher who takes most of its lessons. Missing assignments
   * are created; one held by someone else moves over, with a notice naming both. Subjects no
   * longer on the timetable keep their assignment (the one-lesson path never removes either).
   */
  private async syncSubjectTeachers(
    classArmId: string,
    sessionId: string,
    periods: Array<{ type: string; subjectId: string | null; teacherId: string | null; optionBlockId?: string | null }>,
  ): Promise<string[]> {
    const counts = new Map<string, Map<string, number>>();
    for (const p of periods) {
      if (p.type !== PeriodType.LESSON || !p.subjectId || !p.teacherId || p.optionBlockId) continue;
      const bySubject = counts.get(p.subjectId) ?? new Map<string, number>();
      bySubject.set(p.teacherId, (bySubject.get(p.teacherId) ?? 0) + 1);
      counts.set(p.subjectId, bySubject);
    }
    if (!counts.size) return [];
    const wanted = new Map<string, string>();
    for (const [subjectId, byTeacher] of counts) {
      wanted.set(subjectId, [...byTeacher.entries()].sort((a, b) => b[1] - a[1])[0][0]);
    }

    const [existing, teachers, subjects, arm] = await Promise.all([
      this.prisma.classTeacher.findMany({
        where: { classArmId, sessionId, subjectId: { in: [...wanted.keys()] } },
        select: { id: true, subjectId: true, teacherId: true },
      }),
      this.prisma.teacher.findMany({
        where: { id: { in: [...new Set(wanted.values())] } },
        select: { id: true, firstName: true, lastName: true },
      }),
      this.prisma.subject.findMany({ where: { id: { in: [...wanted.keys()] } }, select: { id: true, name: true } }),
      this.prisma.classArm.findUnique({ where: { id: classArmId }, select: { name: true, classLevel: { select: { name: true } } } }),
    ]);
    const held = new Map(existing.map((e) => [e.subjectId as string, e]));
    const moving = existing.filter((e) => e.teacherId !== wanted.get(e.subjectId as string));
    const previous = moving.length
      ? await this.prisma.teacher.findMany({
          where: { id: { in: [...new Set(moving.map((e) => e.teacherId))] } },
          select: { id: true, firstName: true, lastName: true },
        })
      : [];
    const nameOf = new Map([...teachers, ...previous].map((t) => [t.id, `${t.firstName} ${t.lastName}`.trim()]));
    const subjectName = new Map(subjects.map((x) => [x.id, x.name]));
    const className = arm ? `${arm.classLevel.name} ${arm.name}` : 'this class';

    const create = [...wanted.entries()]
      .filter(([subjectId]) => !held.has(subjectId))
      .map(([subjectId, teacherId]) => ({ classArmId, subjectId, sessionId, teacherId, isPrimary: false, isFormTeacher: false }));
    const ops: any[] = [];
    if (create.length) ops.push(this.prisma.classTeacher.createMany({ data: create, skipDuplicates: true }));
    for (const e of moving) {
      ops.push(this.prisma.classTeacher.update({ where: { id: e.id }, data: { teacherId: wanted.get(e.subjectId as string)! } }));
    }
    if (ops.length) await this.prisma.$transaction(ops);

    return moving.map(
      (e) =>
        `${subjectName.get(e.subjectId as string) ?? 'A subject'} in ${className} moved from ${nameOf.get(e.teacherId) ?? 'another teacher'} ` +
        `to ${nameOf.get(wanted.get(e.subjectId as string)!) ?? 'the timetabled teacher'}, to match the timetable.`,
    );
  }

  /** Throws unless the term belongs to the school and hasn't ended. */
  async assertTermEditable(schoolId: string, termId: string) {
    const term = await this.prisma.term.findUnique({ where: { id: termId }, include: { academicSession: true } });
    if (!term || term.academicSession.schoolId !== schoolId) throw new NotFoundException('Term not found');
    assertTermOpen(term);
    return term;
  }

  /**
   * Copy one term's timetables into another, class by class. Classes that already have a
   * timetable in the target term are left alone unless `overwrite`. A teacher who has left,
   * or who would be in two classes at once, is dropped from that lesson (the subject stays).
   */
  async copyTerm(
    schoolId: string,
    dto: { fromTermId: string; toTermId: string; schoolType?: string; overwrite?: boolean },
  ): Promise<{ classesCopied: number; classesSkipped: number; lessons: number; teachersCleared: number }> {
    if (dto.fromTermId === dto.toTermId) throw new BadRequestException('Pick a different term to copy from.');
    const [from, to] = await Promise.all([
      this.prisma.term.findUnique({ where: { id: dto.fromTermId }, include: { academicSession: true } }),
      this.prisma.term.findUnique({ where: { id: dto.toTermId }, include: { academicSession: true } }),
    ]);
    if (!from || from.academicSession.schoolId !== schoolId) throw new NotFoundException('Term to copy from not found');
    if (!to || to.academicSession.schoolId !== schoolId) throw new NotFoundException('Term not found');
    assertTermOpen(to);

    const typeFilter = dto.schoolType
      ? { OR: [{ classArm: { classLevel: { type: dto.schoolType } } }, { class: { type: dto.schoolType } }] }
      : {};
    const select = {
      dayOfWeek: true, startTime: true, endTime: true, type: true, subjectId: true, courseId: true,
      teacherId: true, roomId: true, classId: true, classArmId: true, optionBlockId: true,
    };
    const [source, existing, teachers] = await Promise.all([
      (this.prisma as any).timetablePeriod.findMany({ where: { termId: from.id, ...typeFilter }, select }),
      (this.prisma as any).timetablePeriod.findMany({ where: { termId: to.id }, select }),
      this.prisma.teacher.findMany({ where: { schoolId }, select: { id: true } }),
    ]);
    const stillHere = new Set(teachers.map((t) => t.id));
    const keyOf = (p: { classId: string | null; classArmId: string | null }) =>
      p.classArmId ? `arm:${p.classArmId}` : `class:${p.classId}`;

    const bySource = new Map<string, any[]>();
    for (const p of source) {
      const k = keyOf(p);
      if (!bySource.has(k)) bySource.set(k, []);
      bySource.get(k)!.push(p);
    }
    const hasTarget = new Set(existing.map(keyOf));
    const toCopy = new Set([...bySource.keys()].filter((k) => dto.overwrite || !hasTarget.has(k)));

    // Teachers already busy in the target term, in classes we're not replacing
    const busy: Array<{ teacherId: string; dayOfWeek: string; startTime: string; endTime: string }> = existing
      .filter((p: any) => !toCopy.has(keyOf(p)) && p.teacherId && p.type === PeriodType.LESSON)
      .map((p: any) => ({ teacherId: p.teacherId, dayOfWeek: p.dayOfWeek, startTime: p.startTime, endTime: p.endTime }));
    const clashes = (p: any, teacherId: string) =>
      busy.some((b) => b.teacherId === teacherId && b.dayOfWeek === p.dayOfWeek && b.startTime < p.endTime && b.endTime > p.startTime);

    let teachersCleared = 0;
    let lessons = 0;
    const ops: any[] = [];
    const notices: ClassChange[] = [];
    for (const k of toCopy) {
      const rows = bySource.get(k)!.map((p: any) => {
        let teacherId: string | null = p.teacherId && stillHere.has(p.teacherId) ? p.teacherId : null;
        if (teacherId && p.type === PeriodType.LESSON && clashes(p, teacherId)) teacherId = null;
        if (p.teacherId && !teacherId) teachersCleared++;
        if (teacherId && p.type === PeriodType.LESSON) {
          busy.push({ teacherId, dayOfWeek: p.dayOfWeek, startTime: p.startTime, endTime: p.endTime });
        }
        if (p.type === PeriodType.LESSON && (p.subjectId || p.courseId || p.optionBlockId)) lessons++;
        return { ...p, teacherId, termId: to.id };
      });
      const where = k.startsWith('arm:') ? { termId: to.id, classArmId: k.slice(4) } : { termId: to.id, classId: k.slice(6) };
      ops.push((this.prisma as any).timetablePeriod.deleteMany({ where }));
      ops.push((this.prisma as any).timetablePeriod.createMany({ data: rows }));
      notices.push({
        classId: (where as any).classId ?? null, classArmId: (where as any).classArmId ?? null, label: '',
        before: existing.filter((p: any) => keyOf(p) === k), after: rows,
      });
    }
    if (ops.length) await this.prisma.$transaction(ops);
    this.announceChanges(schoolId, to, notices, 'copy');
    return { classesCopied: toCopy.size, classesSkipped: bySource.size - toCopy.size, lessons, teachersCleared };
  }

  /**
   * Move every timetable in a term onto new school-day times. Each day's lessons keep their
   * order (the 1st lesson stays 1st); breaks, lunch and assembly come from the new day. A
   * class with more placed lessons in a day than the new day has room for is left unchanged.
   */
  async retimeTerm(
    schoolId: string,
    dto: { termId: string; schoolType: string; periods: Array<{ startTime: string; endTime: string; type: string; days?: string[] }> },
  ): Promise<{ moved: number; skipped: string[] }> {
    const term = await this.assertTermEditable(schoolId, dto.termId);
    const day = [...dto.periods].sort((a, b) => a.startTime.localeCompare(b.startTime));
    const lessonSlots = day.filter((p) => p.type === 'LESSON');
    const others = day.filter((p) => p.type !== 'LESSON');
    if (lessonSlots.length === 0) throw new BadRequestException('The school day needs at least one lesson.');

    const rows = await (this.prisma as any).timetablePeriod.findMany({
      where: {
        termId: term.id,
        OR: [{ classArm: { classLevel: { type: dto.schoolType } } }, { class: { type: dto.schoolType } }],
      },
      select: {
        dayOfWeek: true, startTime: true, endTime: true, type: true, subjectId: true, courseId: true,
        teacherId: true, roomId: true, classId: true, classArmId: true, optionBlockId: true,
        optionBlock: { select: { options: { select: { teacherId: true } } } },
        classArm: { select: { name: true, classLevelId: true, classLevel: { select: { name: true } } } },
        class: { select: { name: true } },
      },
    });
    const byClass = new Map<string, any[]>();
    for (const r of rows) {
      const k = r.classArmId ? `arm:${r.classArmId}` : `class:${r.classId}`;
      if (!byClass.has(k)) byClass.set(k, []);
      byClass.get(k)!.push(r);
    }

    const skipped: string[] = [];
    const ops: any[] = [];
    const used = new Set<string>(); // teacher|day|start: one class per teacher per slot
    const notices: ClassChange[] = [];
    // Option blocks sit at the same time in every arm of a level. The first arm of a level
    // decides where each block lands (level|day|old start -> new slot index); the other arms
    // put theirs in the same slot and fit their other lessons around it.
    const blockAnchors = new Map<string, number>();
    const blockTeachersPlaced = new Set<string>(); // block|day|start: its teachers counted once
    const hasBlock = (list: any[]) => list.some((p: any) => p.optionBlockId);
    const classLists = [...byClass.values()].sort((a, b) => Number(hasBlock(b)) - Number(hasBlock(a)));
    let moved = 0;
    for (const list of classLists) {
      const first = list[0];
      const label = first.classArm
        ? `${first.classArm.classLevel?.name ?? ''} ${first.classArm.name}`.trim()
        : first.class?.name ?? 'A class';
      const days = [...new Set(list.map((p: any) => p.dayOfWeek as string))];
      const lessonsOn = (d: string) =>
        list
          .filter((p: any) => p.dayOfWeek === d && p.type === PeriodType.LESSON)
          .sort((a: any, b: any) => a.startTime.localeCompare(b.startTime));
      const placedOn = (d: string) => lessonsOn(d).filter((p: any) => p.subjectId || p.courseId || p.optionBlockId).length;
      // A shorter day (e.g. Friday) has fewer slots
      const runs = (p: { days?: string[] }, d: string) => !p.days?.length || p.days.includes(d);
      const slotsOn = (d: string) => lessonSlots.filter((s) => runs(s, d));
      if (days.some((d) => placedOn(d) > slotsOn(d).length)) {
        skipped.push(label);
        continue;
      }
      const owner = { classId: first.classId, classArmId: first.classArmId, termId: term.id };
      const data: any[] = [];
      for (const d of days) {
        // Keep placed lessons in order; if the day got shorter, drop free lessons first
        let lessons = lessonsOn(d);
        const daySlots = slotsOn(d);
        const levelId: string | undefined = first.classArm?.classLevelId;
        const anchorKey = (p: any) => `${levelId}|${d}|${p.optionBlockId}|${p.startTime}`;
        // Blocks a sibling arm already placed go to that same slot
        const pinned = new Map<number, any>();
        if (levelId) {
          for (const p of lessons) {
            const at = p.optionBlockId ? blockAnchors.get(anchorKey(p)) : undefined;
            if (at !== undefined && at < daySlots.length && !pinned.has(at)) pinned.set(at, p);
          }
        }
        let rest = lessons.filter((p: any) => ![...pinned.values()].includes(p));
        while (rest.length + pinned.size > daySlots.length) {
          const i = rest.findIndex((p: any) => !p.subjectId && !p.courseId && !p.optionBlockId);
          if (i < 0) break;
          rest = rest.filter((_: any, j: number) => j !== i);
        }
        const placed: any[] = [];
        for (let i = 0, r = 0; i < daySlots.length; i++) placed.push(pinned.has(i) ? pinned.get(i) : rest[r++]);
        lessons = placed;
        daySlots.forEach((slot, i) => {
          const old = lessons[i];
          if (old?.optionBlockId && levelId) {
            const k = anchorKey(old);
            if (!blockAnchors.has(k)) blockAnchors.set(k, i);
            // The block's group teachers are busy at this new time
            const once = `${old.optionBlockId}|${d}|${slot.startTime}`;
            if (!blockTeachersPlaced.has(once)) {
              blockTeachersPlaced.add(once);
              for (const o of old.optionBlock?.options ?? []) if (o.teacherId) used.add(`${o.teacherId}|${d}|${slot.startTime}`);
            }
          }
          let teacherId: string | null = old?.teacherId ?? null;
          const key = `${teacherId}|${d}|${slot.startTime}`;
          if (teacherId && used.has(key)) teacherId = null;
          if (teacherId) used.add(key);
          data.push({
            ...owner, dayOfWeek: d, startTime: slot.startTime, endTime: slot.endTime, type: PeriodType.LESSON,
            subjectId: old?.subjectId ?? null, courseId: old?.courseId ?? null, teacherId, roomId: old?.roomId ?? null,
            optionBlockId: old?.optionBlockId ?? null,
          });
        });
        for (const o of others.filter((o) => runs(o, d))) {
          data.push({ ...owner, dayOfWeek: d, startTime: o.startTime, endTime: o.endTime, type: o.type });
        }
      }
      const where = first.classArmId
        ? { termId: term.id, classArmId: first.classArmId }
        : { termId: term.id, classId: first.classId };
      ops.push((this.prisma as any).timetablePeriod.deleteMany({ where }));
      ops.push((this.prisma as any).timetablePeriod.createMany({ data }));
      notices.push({ classId: first.classId, classArmId: first.classArmId, label, before: list, after: data });
      moved++;
    }
    if (ops.length) await this.prisma.$transaction(ops);
    this.announceChanges(schoolId, term, notices, 'retime');
    return { moved, skipped };
  }

  /** Lessons in `periods` whose teacher already teaches another class at an overlapping time. */
  private async findTeacherClashes(
    termId: string,
    ownClass: { classArmId?: string; classId?: string },
    periods: Array<{ dayOfWeek: string; startTime: string; endTime: string; type: string; teacherId: string | null; optionBlockId?: string | null }>,
  ): Promise<string[]> {
    // A block lesson puts every option's teacher in a room at that time
    const blockIds = [...new Set(periods.map((p) => p.optionBlockId).filter((b): b is string => !!b))];
    const blockTeachers = new Map<string, string[]>();
    if (blockIds.length) {
      const opts = await this.prisma.optionBlockOption.findMany({
        where: { blockId: { in: blockIds }, teacherId: { not: null } },
        select: { blockId: true, teacherId: true },
      });
      for (const o of opts) blockTeachers.set(o.blockId, [...(blockTeachers.get(o.blockId) ?? []), o.teacherId!]);
    }
    const lessons = periods
      .filter((p) => p.type === PeriodType.LESSON)
      .flatMap((p) =>
        p.optionBlockId
          ? (blockTeachers.get(p.optionBlockId) ?? []).map((teacherId) => ({ ...p, teacherId }))
          : p.teacherId ? [p] : [],
      );
    const teacherIds = [...new Set(lessons.map((p) => p.teacherId as string))];
    if (teacherIds.length === 0) return [];
    const rows = await (this.prisma as any).timetablePeriod.findMany({
      where: {
        termId,
        type: PeriodType.LESSON,
        OR: [
          { teacherId: { in: teacherIds }, OR: [{ subjectId: { not: null } }, { courseId: { not: null } }] },
          { optionBlock: { options: { some: { teacherId: { in: teacherIds } } } } },
        ],
      },
      select: {
        teacherId: true,
        optionBlockId: true,
        optionBlock: { select: { options: { select: { teacherId: true } } } },
        classArmId: true,
        classId: true,
        dayOfWeek: true,
        startTime: true,
        endTime: true,
        teacher: { select: { firstName: true, lastName: true } },
        classArm: { select: { name: true, classLevel: { select: { name: true } } } },
        class: { select: { name: true } },
      },
    });
    // Block rows stand for each of their option teachers
    const others = rows.flatMap((o: any) =>
      o.optionBlockId
        ? (o.optionBlock?.options ?? []).filter((x: any) => x.teacherId).map((x: any) => ({ ...o, teacherId: x.teacherId, teacher: null }))
        : [o],
    );
    const isOwn = (o: any) =>
      ownClass.classArmId ? o.classArmId === ownClass.classArmId : !!ownClass.classId && o.classId === ownClass.classId;
    const elsewhere = others.filter((o: any) => !isOwn(o));
    const out: string[] = [];
    for (const p of lessons) {
      const hit = elsewhere.find(
        (o: any) =>
          o.teacherId === p.teacherId && o.dayOfWeek === p.dayOfWeek && o.startTime < p.endTime && o.endTime > p.startTime &&
          // The same block in a sibling arm is the same lesson, not a clash
          !(p.optionBlockId && o.optionBlockId === p.optionBlockId && o.startTime === p.startTime),
      );
      if (!hit) continue;
      const who = hit.teacher ? `${hit.teacher.firstName} ${hit.teacher.lastName}`.trim() : 'An option block teacher';
      const where = hit.classArm ? `${hit.classArm.classLevel?.name ?? ''} ${hit.classArm.name}`.trim() : hit.class?.name ?? 'another class';
      const day = p.dayOfWeek.charAt(0) + p.dayOfWeek.slice(1, 3).toLowerCase();
      out.push(`${who} teaches ${where} on ${day} at ${hit.startTime}`);
    }
    return out;
  }

  /**
   * Detect conflicts for teacher and room
   * Time overlap: periods overlap if startTime < other.endTime AND endTime > other.startTime
   * Since times are in HH:mm format, string comparison works for lexicographic ordering
   */
  private async detectConflicts(
    dto: CreateTimetablePeriodDto,
    schoolId: string,
    excludePeriodId?: string
  ): Promise<ConflictInfo | null> {
    // Only check conflicts for LESSON periods with teacher/room assigned
    if (dto.type !== PeriodType.LESSON || (!dto.teacherId && !dto.roomId)) {
      return null;
    }

    // A teacher or room is double-booked when another class has them at an overlapping
    // time the same day this term. Look across every class (the term belongs to one
    // school), and only at periods that use this teacher or room.
    const where: any = {
      termId: dto.termId,
      dayOfWeek: dto.dayOfWeek,
      type: PeriodType.LESSON,
      ...(excludePeriodId && { id: { not: excludePeriodId } }),
      OR: [
        ...(dto.teacherId ? [{ teacherId: dto.teacherId }] : []),
        ...(dto.roomId ? [{ roomId: dto.roomId }] : []),
      ],
    };

    // Get all periods for the same day and term
    const allPeriods = await this.timetablePeriodModel.findMany({
      where,
      include: {
        class: true,
        classArm: {
          include: {
            classLevel: true,
          },
        },
        teacher: true,
        room: true,
      },
    });

    // Overlapping in time, and in another class (its own class's lessons are not a clash).
    // Filtered here rather than with NOT in SQL, which would also drop rows with a null column.
    const ownClass = (p: any) =>
      dto.classArmId ? p.classArmId === dto.classArmId : !!dto.classId && p.classId === dto.classId;
    const overlappingPeriods = allPeriods.filter((period: any) =>
      !ownClass(period) && period.startTime < dto.endTime && period.endTime > dto.startTime,
    );

    // Check teacher conflict
    if (dto.teacherId) {
      const teacherConflict = overlappingPeriods.find((p: any) => p.teacherId === dto.teacherId);

      if (teacherConflict) {
        const teacherName = teacherConflict.teacher
          ? `${teacherConflict.teacher.firstName} ${teacherConflict.teacher.lastName}`
          : 'Unknown';
        const classArmName = teacherConflict.classArm
          ? `${teacherConflict.classArm.classLevel.name} ${teacherConflict.classArm.name}`
          : 'Unknown';

        return {
          type: 'TEACHER',
          message: `${teacherName} is already teaching ${classArmName} at ${teacherConflict.startTime} on ${dto.dayOfWeek}`,
          conflictingPeriodId: teacherConflict.id,
        };
      }
    }

    // Check room conflict
    if (dto.roomId) {
      const roomConflict = overlappingPeriods.find((p: any) => p.roomId === dto.roomId);

      if (roomConflict) {
        const roomName = roomConflict.room?.name || 'Unknown';
        const classArmName = roomConflict.classArm
          ? `${roomConflict.classArm.classLevel.name} ${roomConflict.classArm.name}`
          : roomConflict.class
            ? roomConflict.class.name
            : 'Unknown';

        return {
          type: 'ROOM',
          message: `${roomName} is already occupied by ${classArmName} at ${roomConflict.startTime} on ${dto.dayOfWeek}`,
          conflictingPeriodId: roomConflict.id,
        };
      }
    }

    return null;
  }

  /**
   * Validate time format (HH:mm)
   */
  private validateTimeFormat(time: string): void {
    const timeRegex = /^([0-1][0-9]|2[0-3]):[0-5][0-9]$/;
    if (!timeRegex.test(time)) {
      throw new BadRequestException(
        `Invalid time format: ${time}. Expected HH:mm format (e.g., "08:00")`
      );
    }
  }

  /**
   * Automatically delete timetables older than 1 year
   * Runs daily at midnight
   */
  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async handleAutoDeletion() {
    const oneYearAgo = new Date();
    oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);

    const deleted = await this.timetablePeriodModel.deleteMany({
      where: {
        createdAt: {
          lt: oneYearAgo,
        },
      },
    });

    if (deleted.count > 0) {
      console.log(`[TimetableService] Auto-deleted ${deleted.count} timetable periods older than 1 year.`);
    }
  }

  /**
   * Map Prisma period to DTO
   */
  /**
   * Get current activities for multiple entities (staff or students)
   */

  /** Show a student the option they take in each block (their own choice, else their arm's track). */
  private async personaliseBlocks(
    periods: TimetablePeriodDto[],
    studentId: string,
    classArmId: string,
    termId: string,
  ): Promise<TimetablePeriodDto[]> {
    if (!periods.some((p) => p.optionBlockId)) return periods;
    const [term, arm] = await Promise.all([
      this.prisma.term.findUnique({ where: { id: termId }, select: { academicSessionId: true } }),
      this.prisma.classArm.findUnique({ where: { id: classArmId }, select: { track: { select: { subjectIds: true } } } }),
    ]);
    const own = term
      ? await this.prisma.studentSubjectChoice.findMany({
          where: { studentId, academicSessionId: term.academicSessionId },
          select: { subjectId: true },
        })
      : [];
    const takes = new Set(own.length ? own.map((c) => c.subjectId) : arm?.track?.subjectIds ?? []);
    return periods.map((p) => {
      const mine = p.blockOptions?.find((o) => takes.has(o.subjectId));
      if (!mine) return p;
      return {
        ...p,
        subjectId: mine.subjectId,
        subjectName: mine.subjectName,
        teacherId: mine.teacherId ?? undefined,
        teacherName: mine.teacherName ?? undefined,
      };
    });
  }

  private mapToPeriodDto(period: any): TimetablePeriodDto {
    const dto: TimetablePeriodDto = {
      id: period.id,
      dayOfWeek: period.dayOfWeek,
      startTime: period.startTime,
      endTime: period.endTime,
      type: period.type,
      subjectId: period.subjectId,
      subjectName: period.subject?.name,
      courseId: period.courseId,
      courseName: period.course?.name,
      teacherId: period.teacherId,
      teacherName: period.teacher
        ? `${period.teacher.firstName} ${period.teacher.lastName}`
        : undefined,
      // Include full teacher details for secondary school class detail pages
      teacher: period.teacher
        ? {
          id: period.teacher.id,
          firstName: period.teacher.firstName,
          lastName: period.teacher.lastName,
          email: period.teacher.email || '',
          phone: period.teacher.phone || '',
          profileImage: period.teacher.profileImage || null,
        }
        : undefined,
      roomId: period.roomId,
      roomName: period.room?.name,
      classArmId: period.classArmId,
      classArmName: period.classArm
        ? `${period.classArm.classLevel.name} ${period.classArm.name}`
        : '',
      termId: period.termId,
      createdAt: period.createdAt,
    };

    if (period.optionBlock) {
      dto.optionBlockId = period.optionBlock.id;
      dto.subjectName = period.optionBlock.name;
      dto.blockOptions = period.optionBlock.options.map((o: any) => ({
        subjectId: o.subjectId,
        subjectName: o.subject.name,
        teacherId: o.teacherId,
        teacherName: o.teacher ? `${o.teacher.firstName} ${o.teacher.lastName}` : null,
      }));
    }

    // Add optional fields if they exist
    if (period.hasConflict !== undefined) {
      (dto as any).hasConflict = period.hasConflict;
    }
    if (period.conflictMessage) {
      (dto as any).conflictMessage = period.conflictMessage;
    }
    if (period.conflictingPeriodIds) {
      (dto as any).conflictingPeriodIds = period.conflictingPeriodIds;
    }
    if (period.isFromCourseRegistration !== undefined) {
      (dto as any).isFromCourseRegistration = period.isFromCourseRegistration;
    }

    return dto;
  }

  /**
   * Tell the teachers and students whose week changed, after the save, without slowing it.
   * Only for the term that is running: drafting next term's timetables stays quiet.
   */
  announceChanges(
    schoolId: string,
    term: { id: string; status: string },
    changes: ClassChange[],
    reason: ChangeReason,
  ): void {
    if (term.status !== 'ACTIVE' || changes.length === 0) return;
    void (async () => {
      try {
        const subjectIds = new Set<string>();
        const classIds = new Set<string>();
        const armIds = new Set<string>();
        const blockIds = new Set<string>();
        // A block lesson reads as its own "subject" (block:<id>), named after the block
        for (const c of changes) {
          for (const r of [...c.before, ...c.after] as any[]) {
            if (r.optionBlockId && !r.subjectId) {
              r.subjectId = `block:${r.optionBlockId}`;
              blockIds.add(r.optionBlockId);
            }
          }
        }
        for (const c of changes) {
          if (c.classArmId) armIds.add(c.classArmId);
          else if (c.classId) classIds.add(c.classId);
          for (const r of [...c.before, ...c.after]) {
            if (r.subjectId && !r.subjectId.startsWith('block:')) subjectIds.add(r.subjectId);
            if (r.courseId) classIds.add(r.courseId);
          }
        }
        const [subjects, classes, arms, blocks] = await Promise.all([
          subjectIds.size ? this.prisma.subject.findMany({ where: { id: { in: [...subjectIds] } }, select: { id: true, name: true } }) : [],
          classIds.size ? this.prisma.class.findMany({ where: { id: { in: [...classIds] } }, select: { id: true, name: true } }) : [],
          armIds.size
            ? this.prisma.classArm.findMany({ where: { id: { in: [...armIds] } }, select: { id: true, name: true, classLevel: { select: { name: true } } } })
            : [],
          blockIds.size
            ? this.prisma.optionBlock.findMany({
                where: { id: { in: [...blockIds] } },
                select: { id: true, name: true, options: { select: { subject: { select: { name: true } } } } },
              })
            : [],
        ]);
        const names = new Map<string, string>([...subjects, ...classes].map((x: any): [string, string] => [x.id, x.name]));
        for (const b of blocks as any[]) {
          const opts = b.options.map((o: any) => o.subject.name).join(', ');
          names.set(`block:${b.id}`, opts ? `${b.name} (${opts})` : b.name);
        }
        const armLabel = new Map<string, string>(arms.map((a: any): [string, string] => [a.id, `${a.classLevel?.name ?? ''} ${a.name}`.trim()]));
        for (const c of changes) {
          if (!c.label) c.label = (c.classArmId ? armLabel.get(c.classArmId) : names.get(c.classId ?? '')) ?? 'Your class';
        }
        const notices = buildTimetableNotices(changes, (id) => names.get(id) ?? 'a lesson', reason);
        if (notices.teachers.length === 0 && notices.classes.length === 0) return;

        const [teacherUsers, studentLists] = await Promise.all([
          notices.teachers.length
            ? this.prisma.teacher.findMany({
                where: { id: { in: notices.teachers.map((t) => t.teacherId) } },
                select: { id: true, userId: true },
              })
            : [],
          Promise.all(
            notices.classes.map((c) =>
              this.notificationInbox.getStudentUserIdsInClass({
                schoolId,
                classId: c.classArmId ? undefined : c.classId || undefined,
                classArmId: c.classArmId || undefined,
              }),
            ),
          ),
        ]);
        const userOf = new Map<string, string | null>(teacherUsers.map((t: any): [string, string | null] => [t.id, t.userId ?? null]));
        await this.notificationInbox.createAndFanOut([
          ...notices.teachers.flatMap((t) => {
            const userId = userOf.get(t.teacherId);
            return userId
              ? [{ userId, schoolId, role: 'TEACHER', type: 'TIMETABLE_UPDATED', title: t.title, body: t.body, link: '/dashboard/teacher/timetables' }]
              : [];
          }),
          ...notices.classes.flatMap((c, i) =>
            studentLists[i].map((userId) => ({
              userId, schoolId, role: 'STUDENT', type: 'TIMETABLE_UPDATED', title: c.title, body: c.body, link: '/dashboard/student/timetables',
            })),
          ),
        ]);
      } catch (err: any) {
        this.logger.warn(`Timetable notices failed: ${err?.message || err}`);
      }
    })();
  }

  private async notifyTimetableChange(
    schoolId: string,
    opts: { classId?: string | null; classArmId?: string | null; teacherId?: string | null },
  ) {
    try {
      const studentIds = await this.notificationInbox.getStudentUserIdsInClass({
        schoolId,
        classId: opts.classId || undefined,
        classArmId: opts.classArmId || undefined,
      });
      const teacherUserIds = new Set<string>(
        await this.notificationInbox.getTeacherUserIdsForClass({
          schoolId,
          classId: opts.classId || undefined,
          classArmId: opts.classArmId || undefined,
        }),
      );
      if (opts.teacherId) {
        const uid = await this.notificationInbox.getTeacherUserId(opts.teacherId);
        if (uid) teacherUserIds.add(uid);
      }

      let className = 'Your class';
      if (opts.classArmId) {
        const arm = await this.prisma.classArm.findUnique({
          where: { id: opts.classArmId },
          select: { name: true, classLevel: { select: { name: true } } },
        });
        if (arm) className = [arm.classLevel?.name, arm.name].filter(Boolean).join(' ');
      } else if (opts.classId) {
        const cls = await this.prisma.class.findUnique({
          where: { id: opts.classId },
          select: { name: true },
        });
        if (cls?.name) className = cls.name;
      }
      const title = 'Timetable changed';
      const subtitle = className;
      const body = `A lesson was added or changed on the ${className} timetable.`;
      await this.notificationInbox.createAndFanOut([
        ...[...teacherUserIds].map((userId) => ({
          userId,
          schoolId,
          role: 'TEACHER',
          type: 'TIMETABLE_UPDATED',
          title,
          subtitle,
          body,
          link: '/dashboard/teacher/timetables',
        })),
        ...studentIds.map((userId) => ({
          userId,
          schoolId,
          role: 'STUDENT',
          type: 'TIMETABLE_UPDATED',
          title,
          subtitle,
          body,
          link: '/dashboard/student/timetables',
        })),
      ]);
    } catch (err: any) {
      this.logger.warn(`Timetable notify failed: ${err?.message || err}`);
    }
  }
}
