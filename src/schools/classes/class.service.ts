import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { ClassTeachingService } from './class-teaching.service';
import { PrismaService } from '../../database/prisma.service';
import { EmailService } from '../../email/email.service';
import { SchoolRepository } from '../domain/repositories/school.repository';
import { StaffRepository } from '../domain/repositories/staff.repository';
import { CreateClassDto, ClassType } from '../dto/create-class.dto';
import { AssignTeacherToClassDto } from '../dto/assign-teacher-to-class.dto';
import { ClassDto } from '../dto/class.dto';
import { SchoolValidatorService } from '../shared/school-validator.service';
import { NotificationService } from '../../notification/notification.service';
import { SchoolSettingsService } from '../../school-settings/school-settings.service';

/**
 * Service for managing classes/courses and teacher assignments
 */
@Injectable()
export class ClassService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly schoolRepository: SchoolRepository,
    private readonly staffRepository: StaffRepository,
    private readonly emailService: EmailService,
    private readonly schoolValidator: SchoolValidatorService,
    private readonly notificationService: NotificationService,
    private readonly schoolSettingsService: SchoolSettingsService,
    private readonly classTeaching: ClassTeachingService,
  ) { }

  // Access Prisma models using bracket notation for reserved keywords
  private get classModel() {
    return (this.prisma as any)['class'];
  }

  private get classTeacherModel() {
    return (this.prisma as any)['classTeacher'];
  }

  private get classArmModel() {
    return (this.prisma as any)['classArm'];
  }

  private get classLevelModel() {
    return (this.prisma as any)['classLevel'];
  }

  /**
   * Create a new class/course
   */
  async createClass(schoolId: string, classData: CreateClassDto): Promise<ClassDto> {
    // Validate school exists
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }
    await this.schoolValidator.validateSchoolActive(school.id);

    // PRIMARY/SECONDARY must use ClassArms — do not create legacy Class rows
    if (classData.type === 'PRIMARY' || classData.type === 'SECONDARY') {
      throw new BadRequestException(
        'Primary and secondary classes must be created as class arms (level + section). Use POST /timetable/class-arms or Generate Default Classes.',
      );
    }

    // Validate school type matches class type
    this.validateSchoolTypeForClass(school, classData.type);

    // Create class (TERTIARY courses)
    const newClass = await this.classModel.create({
      data: {
        name: classData.name,
        code: classData.code || null,
        classLevel: classData.classLevel || null,
        type: classData.type,
        academicYear: classData.academicYear,
        creditHours: classData.creditHours || null,
        description: classData.description || null,
        schoolId: school.id,
      },
      include: {
        classTeachers: {
          include: {
            teacher: true,
          },
        },
      },
    });

    return this.mapToClassDto(newClass);
  }

  /**
   * Get current academic year (e.g., "2024/2025")
   */
  private getCurrentAcademicYear(): string {
    const now = new Date();
    const currentYear = now.getFullYear();
    const month = now.getMonth(); // 0-11

    // Academic year typically starts in September (month 8)
    // If we're before September, use previous year as start
    if (month < 8) {
      return `${currentYear - 1}/${currentYear}`;
    } else {
      return `${currentYear}/${currentYear + 1}`;
    }
  }

  /**
   * The school's active session decides the academic year; the calendar guess is only a fallback
   * (otherwise a school still in 2025/2026 sees no classes once the calendar rolls over).
   */
  private async resolveAcademicYear(schoolId: string, schoolType?: string): Promise<string> {
    // One read: all active sessions (a school has one per type at most), then pick.
    const active = await this.prisma.academicSession.findMany({
      where: { schoolId, status: 'ACTIVE' },
      orderBy: { createdAt: 'desc' },
      select: { name: true, schoolType: true },
    });
    const session = (schoolType ? active.find((a) => a.schoolType === schoolType) : undefined) ?? active[0];
    return session?.name || this.getCurrentAcademicYear();
  }

  /**
   * Get classes assigned to a teacher
   * For PRIMARY: Returns ClassArms from ClassTeacher records (form teacher)
   * For SECONDARY: Returns ClassArms from TimetablePeriod records (timetable-based assignments)
   * For TERTIARY: Returns Classes (backward compatibility)
   */
  async getTeacherClasses(schoolId: string, teacherId: string): Promise<ClassDto[]> {
    // School, teacher and the school's set-up in one round (the dev DB is remote; trips add up)
    const [school, teacher, structure] = await Promise.all([
      this.schoolRepository.findById(schoolId),
      this.prisma.teacher.findFirst({
        where: { OR: [{ id: teacherId }, { teacherId: teacherId }], schoolId },
      }),
      this.schoolSettingsService.getStructureConfig(schoolId),
    ]);
    if (!school) {
      throw new BadRequestException('School not found');
    }
    if (!teacher) {
      throw new NotFoundException('Teacher not found in this school');
    }

    if (structure.teacherScope === 'ALL_SCHOOL') {
      // Each section's own running session decides its year
      const [arms, tertiary] = await Promise.all([
        this.getClasses(schoolId),
        this.getClasses(schoolId, undefined, ClassType.TERTIARY),
      ]);
      const byId = new Map<string, ClassDto>();
      for (const cls of [...arms, ...tertiary]) byId.set(cls.id, cls);
      return [...byId.values()];
    }

    // A teacher's classes: what they're assigned this session (subjects, form/class teacher,
    // option blocks) plus anything on the running term's timetable. Past terms don't count.
    const thisSession = { OR: [{ sessionId: null }, { session: { status: 'ACTIVE' as const } }] };
    const [armCount, assigned, formArms, blockOptions, timetabled] = await Promise.all([
      this.prisma.classArm.count({ where: { isActive: true, classLevel: { schoolId: school.id } } }),
      this.prisma.classTeacher.findMany({
        where: { teacherId: teacher.id, classArmId: { not: null }, ...thisSession },
        select: { classArmId: true },
      }),
      this.prisma.classArm.findMany({ where: { classTeacherId: teacher.id }, select: { id: true } }),
      this.prisma.optionBlockOption.findMany({
        where: { teacherId: teacher.id, block: { schoolId: school.id } },
        select: { block: { select: { classLevelId: true } } },
      }),
      this.prisma.timetablePeriod.findMany({
        where: { teacherId: teacher.id, classArmId: { not: null }, type: 'LESSON', term: { status: 'ACTIVE' } },
        // One row per class and subject: the subjects double as a fallback name below
        select: { classArmId: true, subject: { select: { name: true } } },
        distinct: ['classArmId', 'subjectId'],
      }),
    ]);

    // Schools with class arms (Primary/Secondary); the course-based path is further down
    if (armCount > 0) {
      const classArmIds = new Set<string>();
      for (const r of [...assigned, ...timetabled]) if (r.classArmId) classArmIds.add(r.classArmId);
      for (const a of formArms) classArmIds.add(a.id);
      const blockLevels = [...new Set(blockOptions.map((o) => o.block.classLevelId))];

      const classArms = classArmIds.size || blockLevels.length
        ? await this.prisma.classArm.findMany({
            where: {
              isActive: true,
              classLevel: { schoolId: school.id, isActive: true },
              OR: [{ id: { in: [...classArmIds] } }, ...(blockLevels.length ? [{ classLevelId: { in: blockLevels } }] : [])],
            },
            select: {
              id: true, name: true, classLevelId: true, classTeacherId: true, academicYear: true, isActive: true, createdAt: true, updatedAt: true,
              classLevel: { select: { name: true, type: true, schoolId: true } },
            },
            orderBy: [{ classLevel: { level: 'asc' } }, { name: 'asc' }],
          })
        : [];
      if (!classArms.length) return [];

      const armIds = classArms.map((arm) => arm.id);
      const [counts, teaching] = await Promise.all([
        this.prisma.enrollment.groupBy({
          by: ['classArmId'],
          where: { schoolId: school.id, classArmId: { in: armIds }, isActive: true },
          _count: { _all: true },
        }),
        this.classTeaching.forArms(school.id, classArms),
      ]);
      const countByArm = new Map(counts.map((c) => [c.classArmId, c._count._all]));
      // What they teach there per the running timetable, for classes they're only timetabled in
      const timetabledSubjects = new Map<string, string[]>();
      for (const p of timetabled) {
        if (!p.classArmId || !p.subject?.name) continue;
        const list = timetabledSubjects.get(p.classArmId) ?? [];
        if (!list.includes(p.subject.name)) list.push(p.subject.name);
        timetabledSubjects.set(p.classArmId, list);
      }
      const teachingByArm = new Map(teaching.map((t) => [t.classArmId, t]));

      return classArms
        .map((arm) => {
          const t = teachingByArm.get(arm.id)!;
          const assignedHere = t.subjects.filter((x) => x.teacher?.id === teacher.id && !x.viaClassTeacher).map((x) => x.name);
          const mine = assignedHere.length ? assignedHere : timetabledSubjects.get(arm.id) ?? [];
          const isForm = t.formTeacher?.id === teacher.id;
          // Option-block levels add every arm; keep only arms where they teach or lead the class
          if (!isForm && !mine.length && !classArmIds.has(arm.id)) return null;
          const others = t.subjects
            .filter((x) => x.teacher && x.teacher.id !== teacher.id && !x.viaClassTeacher)
            .reduce((m, x) => m.set(x.teacher!.id, { ...x.teacher!, subjects: [...(m.get(x.teacher!.id)?.subjects ?? []), x.name] }), new Map<string, { id: string; name: string; subjects: string[] }>());
          const split = (name: string) => ({ firstName: name.split(' ')[0], lastName: name.split(' ').slice(1).join(' ') });
          return this.mapToClassDto({
            id: arm.id,
            name: t.className,
            code: null,
            classLevel: arm.classLevel.name,
            type: arm.classLevel.type,
            academicYear: arm.academicYear,
            description: null,
            isActive: arm.isActive,
            createdAt: arm.createdAt,
            updatedAt: arm.updatedAt,
            schoolId: school.id,
            studentsCount: countByArm.get(arm.id) ?? 0,
            teachers: [
              {
                id: `me-${teacher.id}-${arm.id}`,
                teacherId: teacher.id,
                firstName: teacher.firstName,
                lastName: teacher.lastName,
                email: teacher.email,
                subject: mine.join(', ') || null,
                isPrimary: isForm,
                isFormTeacher: isForm,
                createdAt: arm.createdAt,
              },
              ...(t.formTeacher && !isForm
                ? [{ id: `form-${t.formTeacher.id}-${arm.id}`, teacherId: t.formTeacher.id, ...split(t.formTeacher.name), email: null, subject: null, isPrimary: true, isFormTeacher: true, createdAt: arm.createdAt }]
                : []),
              ...[...others.values()]
                .filter((o) => o.id !== t.formTeacher?.id)
                .map((o) => ({ id: `t-${o.id}-${arm.id}`, teacherId: o.id, ...split(o.name), email: null, subject: o.subjects.join(', '), isPrimary: false, isFormTeacher: false, createdAt: arm.createdAt })),
            ],
            classArmId: arm.id,
            classLevelId: arm.classLevelId,
          });
        })
        .filter((c): c is ClassDto => !!c);
    }

    // Fallback to Classes (for schools without ClassArms or TERTIARY - backward compatibility)
    const assignments = await this.classTeacherModel.findMany({
      where: {
        teacherId: teacherId,
        classId: { not: null },
        class: {
          schoolId: school.id,
          isActive: true,
        },
      },
      include: {
        class: {
          include: {
            classTeachers: {
              include: {
                teacher: true,
              },
            },
          },
        },
      },
    });

    // Get unique classes and map to DTOs
    const classMap = new Map<string, any>();
    assignments.forEach((assignment: any) => {
      const classData = assignment.class;
      if (classData && !classMap.has(classData.id)) {
        classMap.set(classData.id, classData);
      }
    });

    // Count students for each class
    const classes = Array.from(classMap.values());
    const classesWithCounts = await Promise.all(
      classes.map(async (classData) => {
        const studentsCount = await this.prisma.enrollment.count({
          where: {
            schoolId: school.id,
            OR: [
              { classId: classData.id },
              {
                AND: [
                  { classLevel: classData.classLevel },
                  { academicYear: classData.academicYear },
                ],
              },
            ],
          },
        });

        return this.mapToClassDto({ ...classData, studentsCount });
      })
    );

    return classesWithCounts;
  }

  /**
   * Get classes as ClassArms (for schools using ClassArms)
   */
  /**
   * Get all classes for a school
   * - PRIMARY/SECONDARY: Returns ClassArms only (new system)
   * - TERTIARY: Returns Classes (courses)
   * @param typeFilter - Optional filter to only get classes of a specific type (PRIMARY, SECONDARY, TERTIARY)
   */
  async getClasses(
    schoolId: string,
    academicYear?: string,
    typeFilter?: ClassType
  ): Promise<ClassDto[]> {
    // The school check and the year lookup don't depend on each other: one round, not two.
    const [school, targetAcademicYear] = await Promise.all([
      this.schoolRepository.findById(schoolId),
      academicYear ? Promise.resolve(academicYear) : this.resolveAcademicYear(schoolId, typeFilter),
    ]);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    const enrollmentCountWhere = {
      schoolId: school.id,
      isActive: true,
      academicYear: targetAcademicYear,
    };

    // For TERTIARY: Return Classes (courses)
    if (typeFilter === ClassType.TERTIARY) {
      const classes = await this.classModel.findMany({
        where: {
          schoolId: school.id,
          academicYear: targetAcademicYear,
          type: ClassType.TERTIARY,
        },
        include: {
          classTeachers: {
            include: {
              teacher: { select: { id: true, firstName: true, lastName: true, email: true, subject: true } },
            },
          },
          _count: {
            select: {
              enrollments: { where: enrollmentCountWhere },
            },
          },
        },
        orderBy: {
          name: 'asc',
        },
      });

      return classes.map((cls: any) =>
        this.mapToClassDto({ ...cls, studentsCount: cls._count?.enrollments ?? 0 }),
      );
    }

    // For PRIMARY/SECONDARY: Return ClassArms only
    const classArmWhere: any = {
      classLevel: {
        schoolId: school.id,
      },
      academicYear: targetAcademicYear,
      isActive: true,
    };

    if (typeFilter) {
      classArmWhere.classLevel = {
        ...classArmWhere.classLevel,
        type: typeFilter,
      };
    } else {
      // If no filter, get PRIMARY and SECONDARY ClassArms
      classArmWhere.classLevel = {
        ...classArmWhere.classLevel,
        type: { in: ['PRIMARY', 'SECONDARY'] },
      };
    }

    const classArms = await this.classArmModel.findMany({
      where: classArmWhere,
      include: {
        classLevel: true,
        classTeachers: {
          include: {
            teacher: { select: { id: true, firstName: true, lastName: true, email: true, subject: true } },
          },
        },
        _count: {
          select: {
            enrollments: { where: enrollmentCountWhere },
          },
        },
      },
      orderBy: [{ classLevel: { level: 'asc' } }, { name: 'asc' }],
    });

    return classArms.map((arm: any) =>
      this.mapToClassDto({
        id: arm.id,
        name: `${arm.classLevel.name} ${arm.name}`, // e.g., "JSS 3 A"
        code: null,
        classLevel: arm.classLevel.name,
        type: arm.classLevel.type,
        academicYear: arm.academicYear,
        description: null,
        isActive: arm.isActive,
        createdAt: arm.createdAt,
        updatedAt: arm.updatedAt,
        schoolId: school.id,
        studentsCount: arm._count?.enrollments ?? 0,
        teachers: (arm.classTeachers || []).map((ct: any) => ({
          id: ct.id,
          teacherId: ct.teacher.id,
          firstName: ct.teacher.firstName,
          lastName: ct.teacher.lastName,
          email: ct.teacher.email,
          subject: ct.subject || ct.teacher.subject,
          isPrimary: ct.isPrimary,
          isFormTeacher: !!ct.isFormTeacher,
          createdAt: ct.createdAt,
        })),
        classArmId: arm.id,
        classLevelId: arm.classLevelId,
      }),
    );
  }

  /**
   * Get a single class by ID (or ClassArm ID)
   * For PRIMARY/SECONDARY: If classId is ClassArm, returns ClassArm data
   * For TERTIARY: Returns Class data (backward compatibility)
   */
  /** A student may only read their own class arm. */
  async assertStudentInArm(schoolId: string, classArmId: string, userId: string) {
    const enrolled = await this.prisma.enrollment.findFirst({
      where: { schoolId, classArmId, isActive: true, student: { userId } },
      select: { id: true },
    });
    if (!enrolled) throw new ForbiddenException('You can only see your own class');
  }

  async getClassById(schoolId: string, classId: string): Promise<ClassDto> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Check if classId is a ClassArm (for PRIMARY/SECONDARY schools using ClassArms)
    const classArm = await (this.prisma as any).classArm.findUnique({
      where: { id: classId },
      include: {
        classLevel: true,
        // This session's assignments (and older ones saved before sessions were recorded)
        classTeachers: {
          where: { OR: [{ sessionId: null }, { session: { status: 'ACTIVE' } }] },
          include: {
            teacher: true,
          },
        },
      },
    });

    if (classArm && classArm.classLevel.schoolId === school.id) {
      // It's a ClassArm - return ClassArm data
      const studentsCount = await this.prisma.enrollment.count({
        where: {
          schoolId: school.id,
          classArmId: classArm.id,
          isActive: true,
          academicYear: classArm.academicYear,
        },
      });

      return this.mapToClassDto({
        id: classArm.id,
        name: `${classArm.classLevel.name} ${classArm.name}`,
        code: null,
        classLevel: classArm.classLevel.name,
        type: classArm.classLevel.type,
        academicYear: classArm.academicYear,
        description: null,
        isActive: classArm.isActive,
        createdAt: classArm.createdAt,
        updatedAt: classArm.updatedAt,
        schoolId: school.id,
        classTeachers: classArm.classTeachers,
        studentsCount,
        // Include ClassArm-specific IDs for curriculum and other features
        classArmId: classArm.id,
        classLevelId: classArm.classLevelId,
      });
    }

    // Fallback to Class (for schools without ClassArms or TERTIARY - backward compatibility)
    const classData = await this.classModel.findFirst({
      where: {
        id: classId,
        schoolId: school.id,
      },
      include: {
        classTeachers: {
          include: {
            teacher: true,
          },
        },
      },
    });

    if (!classData) {
      throw new NotFoundException('Class or ClassArm not found');
    }

    // Count enrollments that match by classId OR by classLevel and academicYear
    const studentsCount = await this.prisma.enrollment.count({
      where: {
        schoolId: school.id,
        isActive: true,
        academicYear: classData.academicYear,
        OR: [
          { classId: classData.id },
          {
            AND: [{ classId: null }, { classLevel: classData.classLevel }],
          },
        ],
      },
    });

    return this.mapToClassDto({
      ...classData,
      studentsCount,
    });
  }

  /**
   * Assign a teacher to a class or ClassArm
   * Supports both Classes (backward compatibility) and ClassArms (for PRIMARY/SECONDARY)
   */
  async assignTeacherToClass(
    schoolId: string,
    classId: string,
    assignmentData: AssignTeacherToClassDto
  ): Promise<ClassDto> {
    // Validate school exists
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Check if classId is a ClassArm (for PRIMARY/SECONDARY schools using ClassArms)
    const classArm = await (this.prisma as any).classArm.findUnique({
      where: { id: classId },
      include: {
        classLevel: true,
        classTeachers: {
          include: {
            teacher: true,
          },
        },
      },
    });

    let classData: any = null;
    let isClassArm = false;

    if (classArm && classArm.classLevel.schoolId === school.id) {
      // It's a ClassArm
      isClassArm = true;
      classData = {
        id: classArm.id,
        name: `${classArm.classLevel.name} ${classArm.name}`,
        type: classArm.classLevel.type,
        classLevel: classArm.classLevel.name,
        academicYear: classArm.academicYear,
        classTeachers: classArm.classTeachers,
      };
    } else {
      // It's a Class - validate it exists
      classData = await this.classModel.findFirst({
        where: {
          id: classId,
          schoolId: school.id,
        },
        include: {
          classTeachers: {
            include: {
              teacher: true,
            },
          },
        },
      });

      if (!classData) {
        throw new NotFoundException('Class or ClassArm not found');
      }
    }

    // Validate teacher exists in school
    const teacher = await this.staffRepository.findTeacherById(assignmentData.teacherId);
    if (!teacher || teacher.schoolId !== school.id) {
      throw new NotFoundException('Teacher not found in this school');
    }

    // Validate based on school type
    await this.validateTeacherAssignment(classData, teacher.id, assignmentData, isClassArm);

    // Check if assignment already exists
    const existingWhere: any = {
      teacherId: assignmentData.teacherId,
      subject: assignmentData.subject || null,
    };

    if (isClassArm) {
      existingWhere.classArmId = classId;
      existingWhere.classId = null;
    } else {
      existingWhere.classId = classId;
      existingWhere.classArmId = null;
    }

    const existingAssignment = await this.classTeacherModel.findFirst({
      where: existingWhere,
    });

    if (existingAssignment) {
      throw new ConflictException(
        'Teacher is already assigned to this class/arm with this subject'
      );
    }

    // For primary schools, if this is the primary teacher, unset other primary teachers
    if (classData.type === ClassType.PRIMARY && assignmentData.isPrimary) {
      const updateWhere: any = {
        isPrimary: true,
      };
      if (isClassArm) {
        updateWhere.classArmId = classId;
      } else {
        updateWhere.classId = classId;
      }

      await this.classTeacherModel.updateMany({
        where: updateWhere,
        data: {
          isPrimary: false,
        },
      });
    }

    // Create assignment
    const isSecondaryFormTeacher =
      classData.type === ClassType.SECONDARY && !!assignmentData.isPrimary;
    const assignmentDataToCreate: any = {
      teacherId: assignmentData.teacherId,
      subject: assignmentData.subject || null,
      isPrimary: assignmentData.isPrimary || false,
      isFormTeacher: isSecondaryFormTeacher,
    };

    if (isClassArm) {
      assignmentDataToCreate.classArmId = classId;
      assignmentDataToCreate.classId = null;
    } else {
      assignmentDataToCreate.classId = classId;
      assignmentDataToCreate.classArmId = null;
    }

    await this.classTeacherModel.create({
      data: assignmentDataToCreate,
    });

    // Send email to teacher if email exists
    const teacherEmail = (teacher as any).user?.email || teacher.email;
    if (teacherEmail && school) {
      try {
        await this.emailService.sendTeacherClassAssignmentEmail(
          teacherEmail,
          `${teacher.firstName} ${teacher.lastName}`,
          classData.name,
          classData.classLevel,
          assignmentData.subject || null,
          assignmentData.isPrimary || false,
          classData.type,
          school.name,
          classData.academicYear
        );
      } catch (error) {
        // Log error but don't fail the request
        console.error('Failed to send teacher class assignment email:', error);
      }
    } else if (!teacherEmail) {
      console.warn(
        `Teacher ${teacher.id} does not have an email address. Cannot send class assignment notification.`
      );
    }

    try {
      const userId = (teacher as any).userId;
      if (userId) {
        const className = classData.name;
        const subject = assignmentData.subject || null;
        const isPrimaryClass = !!assignmentData.isPrimary && !isSecondaryFormTeacher;
        const title = isSecondaryFormTeacher
          ? 'Form teacher assigned'
          : isPrimaryClass
            ? 'Class teacher assigned'
            : subject
              ? 'Subject assigned'
              : 'Class assigned';
        const subtitle = subject && !assignmentData.isPrimary ? `${subject}, ${className}` : className;
        const body = isSecondaryFormTeacher
          ? `You are now the form teacher of ${className}. You can follow reports and what is happening in that class.`
          : isPrimaryClass
            ? `You are now the class teacher of ${className}. You can follow reports and what is happening in that class.`
            : subject
              ? `You have been assigned to teach ${subject} in ${className}.`
              : `You have been assigned to ${className}.`;
        void this.notificationService.notifyUsers([userId], {
          schoolId,
          role: 'TEACHER',
          type: 'CLASS_ASSIGNED',
          title,
          subtitle,
          body,
          link: `/dashboard/teacher/classes/${classId}`,
          metadata: { classId, teacherId: teacher.id, subject },
        });
      }
    } catch {
      // Assignment must not be blocked by notification delivery.
    }

    // Return updated class
    return this.getClassById(schoolId, classId);
  }

  /**
   * Remove a teacher from a class or ClassArm
   * Supports both Classes (backward compatibility/TERTIARY) and ClassArms (for PRIMARY/SECONDARY)
   */
  async removeTeacherFromClass(
    schoolId: string,
    classId: string,
    teacherId: string,
    subject?: string
  ): Promise<void> {
    // Validate school exists
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Check if classId is a ClassArm (for PRIMARY/SECONDARY schools using ClassArms)
    const classArm = await (this.prisma as any).classArm.findUnique({
      where: { id: classId },
      include: {
        classLevel: true,
      },
    });

    let classData: any = null;
    let isClassArm = false;

    if (classArm && classArm.classLevel.schoolId === school.id) {
      // It's a ClassArm
      isClassArm = true;
      classData = {
        id: classArm.id,
        name: `${classArm.classLevel.name} ${classArm.name}`,
        classLevel: classArm.classLevel.name,
      };
    } else {
      // It's a Class - validate it exists (for TERTIARY/backward compatibility)
      classData = await this.classModel.findFirst({
        where: {
          id: classId,
          schoolId: school.id,
        },
      });

      if (!classData) {
        throw new NotFoundException('Class or ClassArm not found');
      }
    }

    // Build query based on whether it's ClassArm or Class
    const where: any = {
      teacherId: teacherId,
    };

    if (isClassArm) {
      where.classArmId = classId;
    } else {
      where.classId = classId;
    }

    if (subject) {
      where.subject = subject;
    }

    const assignment = await this.classTeacherModel.findFirst({
      where,
      include: {
        teacher: {
          include: {
            user: {
              select: {
                id: true,
                email: true,
              },
            },
          },
        },
      },
    });

    if (!assignment) {
      throw new NotFoundException('Teacher assignment not found');
    }

    // Get teacher email before deleting
    const teacherEmail = assignment.teacher?.user?.email || assignment.teacher?.email;

    await this.classTeacherModel.delete({
      where: {
        id: assignment.id,
      },
    });

    // Send email to teacher if email exists
    if (teacherEmail && school && assignment.teacher) {
      try {
        await this.emailService.sendTeacherClassRemovalEmail(
          teacherEmail,
          `${assignment.teacher.firstName} ${assignment.teacher.lastName}`,
          classData.name,
          classData.classLevel,
          assignment.subject || null,
          school.name
        );
      } catch (error) {
        // Log error but don't fail the request
        console.error('Failed to send teacher class removal email:', error);
      }
    }

    try {
      const userId = assignment.teacher?.user?.id;
      if (userId) {
        const className = classData.name;
        const subject = assignment.subject || null;
        void this.notificationService.notifyUsers([userId], {
          schoolId,
          role: 'TEACHER',
          type: 'CLASS_REMOVED',
          title: 'Removed from class',
          subtitle: subject ? `Removed from ${subject}, ${className}` : `Removed from ${className}`,
          body: subject
            ? `You no longer teach ${subject} in ${className}.`
            : `You have been removed from ${className}.`,
          link: '/dashboard/teacher/classes',
          metadata: { classId, teacherId: assignment.teacher.id, subject },
        });
      }
    } catch {
      // Removal must not be blocked by notification delivery.
    }
  }

  /**
   * Update a class or ClassArm
   * Supports both Classes (backward compatibility) and ClassArms (for PRIMARY/SECONDARY)
   */
  async updateClass(
    schoolId: string,
    classId: string,
    updateData: Partial<CreateClassDto>
  ): Promise<ClassDto> {
    // Validate school exists
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Check if classId is a ClassArm (for PRIMARY/SECONDARY schools using ClassArms)
    const classArm = await (this.prisma as any).classArm.findUnique({
      where: { id: classId },
      include: {
        classLevel: true,
        classTeachers: {
          include: {
            teacher: true,
          },
        },
      },
    });

    if (classArm && classArm.classLevel.schoolId === school.id) {
      // It's a ClassArm - update ClassArm name
      // For ClassArms, only the arm name (e.g., "A", "B", "Gold") can be updated
      // The full display name is constructed as "ClassLevel Name + Arm Name"
      const armUpdatePayload: any = {};

      if (updateData.name !== undefined) {
        // The name coming in might be the full display name (e.g., "Class 1 Gold")
        // or just the arm name (e.g., "Gold")
        // We need to extract just the arm name
        const classLevelName = classArm.classLevel.name;
        let newArmName = updateData.name;

        // If the name starts with the class level name, extract just the arm portion
        if (newArmName.startsWith(classLevelName + ' ')) {
          newArmName = newArmName.substring(classLevelName.length + 1).trim();
        }

        armUpdatePayload.name = newArmName || 'A'; // Default to 'A' if empty

        // Two arms of one level can't share a name; say so instead of a database error.
        const clash = await this.prisma.classArm.findFirst({
          where: {
            classLevelId: classArm.classLevelId,
            academicYear: classArm.academicYear,
            name: { equals: armUpdatePayload.name, mode: 'insensitive' },
            id: { not: classArm.id },
          },
          select: { id: true },
        });
        if (clash) {
          throw new BadRequestException(`${classArm.classLevel.name} already has an arm called ${armUpdatePayload.name}.`);
        }
      }

      if (Object.keys(armUpdatePayload).length === 0) {
        // Nothing to update, return current data
        const studentsCount = await this.prisma.enrollment.count({
          where: {
            schoolId: school.id,
            classArmId: classArm.id,
            isActive: true,
          },
        });
        return this.mapToClassDto({
          ...classArm,
          name: `${classArm.classLevel.name} ${classArm.name}`,
          classLevel: classArm.classLevel.name,
          type: classArm.classLevel.type,
          classArmId: classArm.id,
          classLevelId: classArm.classLevelId,
          studentsCount,
        });
      }

      const updatedArm = await (this.prisma as any).classArm.update({
        where: { id: classId },
        data: armUpdatePayload,
        include: {
          classLevel: true,
          classTeachers: {
            include: {
              teacher: true,
            },
          },
        },
      });

      const studentsCount = await this.prisma.enrollment.count({
        where: {
          schoolId: school.id,
          classArmId: updatedArm.id,
          isActive: true,
        },
      });

      return this.mapToClassDto({
        id: updatedArm.id,
        name: `${updatedArm.classLevel.name} ${updatedArm.name}`,
        code: null,
        classLevel: updatedArm.classLevel.name,
        type: updatedArm.classLevel.type,
        academicYear: updatedArm.academicYear,
        description: null,
        isActive: updatedArm.isActive,
        createdAt: updatedArm.createdAt,
        updatedAt: updatedArm.updatedAt,
        schoolId: school.id,
        studentsCount,
        teachers: (updatedArm.classTeachers || []).map((ct: any) => ({
          id: ct.id,
          teacherId: ct.teacher.id,
          firstName: ct.teacher.firstName,
          lastName: ct.teacher.lastName,
          email: ct.teacher.email,
          subject: ct.subject || ct.teacher.subject,
          isPrimary: ct.isPrimary,
          isFormTeacher: !!ct.isFormTeacher,
          createdAt: ct.createdAt,
        })),
        classArmId: updatedArm.id,
        classLevelId: updatedArm.classLevelId,
      });
    }

    // Fallback: It's a Class record - validate it exists
    const classData = await this.classModel.findFirst({
      where: {
        id: classId,
        schoolId: school.id,
      },
    });

    if (!classData) {
      throw new NotFoundException('Class or ClassArm not found');
    }

    // Validate school type if type is being updated
    if (updateData.type) {
      this.validateSchoolTypeForClass(school, updateData.type);
    }

    // Update class - allow renaming even if students are enrolled
    // This is safe because enrollments reference classId, not the name
    const updatePayload: any = {};
    if (updateData.name !== undefined) updatePayload.name = updateData.name;
    if (updateData.code !== undefined) updatePayload.code = updateData.code;
    if (updateData.classLevel !== undefined) updatePayload.classLevel = updateData.classLevel;
    if (updateData.type !== undefined) updatePayload.type = updateData.type;
    if (updateData.academicYear !== undefined) updatePayload.academicYear = updateData.academicYear;
    if (updateData.creditHours !== undefined) updatePayload.creditHours = updateData.creditHours;
    if (updateData.description !== undefined) updatePayload.description = updateData.description;

    const updated = await this.classModel.update({
      where: {
        id: classId,
      },
      data: updatePayload,
      include: {
        classTeachers: {
          include: {
            teacher: true,
          },
        },
        enrollments: {
          where: {
            isActive: true,
          },
        },
      },
    });

    return this.mapToClassDto(updated);
  }

  /**
   * Delete a class
   */
  /**
   * Delete a class or ClassArm
   * Supports both Classes (backward compatibility) and ClassArms (for PRIMARY/SECONDARY)
   * @param forceDelete - If true, will unenroll students and delete even if students are enrolled
   */
  /**
   * What removing a class arm would touch, so the page can ask the right question
   * before anything happens: where its students go, and whether it carries history.
   */
  async getArmRemovalCheck(schoolId: string, armId: string) {
    const arm = await this.prisma.classArm.findFirst({
      where: { id: armId, classLevel: { schoolId } },
      include: { classLevel: { select: { id: true, name: true } } },
    });
    if (!arm) throw new NotFoundException('Class not found');

    const [students, pastEnrollments, assessments, progress, deliveries, periods, teacherLinks, siblings] = await Promise.all([
      this.prisma.enrollment.count({ where: { classArmId: arm.id, isActive: true } }),
      this.prisma.enrollment.count({ where: { classArmId: arm.id, isActive: false } }),
      this.prisma.assessment.count({ where: { classArmId: arm.id } }),
      this.prisma.curriculumItemProgress.count({ where: { classArmId: arm.id } }),
      this.prisma.schemeOfWorkWeekDelivery.count({ where: { classArmId: arm.id } }),
      this.prisma.timetablePeriod.count({ where: { classArmId: arm.id } }),
      this.prisma.classTeacher.count({ where: { classArmId: arm.id } }),
      this.prisma.classArm.findMany({
        where: { classLevelId: arm.classLevelId, id: { not: arm.id }, isActive: true },
        select: {
          id: true,
          name: true,
          capacity: true,
          _count: { select: { enrollments: { where: { isActive: true } } } },
        },
        orderBy: { name: 'asc' },
      }),
    ]);

    const plan = students > 0 && siblings.length > 1 ? await this.planArmSpread(arm.id, siblings) : null;

    return {
      id: arm.id,
      name: `${arm.classLevel.name} ${arm.name}`,
      students,
      // How "spread across the other arms" would split them: same plan the delete applies.
      spread: plan
        ? siblings.map((s) => ({
            id: s.id,
            name: `${arm.classLevel.name} ${s.name}`,
            adds: plan.get(s.id)?.length ?? 0,
          }))
        : null,
      // Past students, marks or lesson records: deleting would orphan them.
      hasHistory: pastEnrollments + assessments + progress + deliveries > 0,
      timetablePeriods: periods,
      teacherAssignments: teacherLinks + (arm.classTeacherId ? 1 : 0),
      siblings: siblings.map((s) => ({
        id: s.id,
        name: `${arm.classLevel.name} ${s.name}`,
        students: s._count.enrollments,
        capacity: s.capacity,
      })),
    };
  }

  /**
   * Split an arm's students across its sibling arms: each student, in name order, goes to
   * the arm that still has room, then has the fewest students (ties: alphabetical arm), so
   * the arms end up even. Students have no gender on record yet, so the mix isn't balanced.
   */
  private async planArmSpread(
    armId: string,
    siblings: { id: string; name?: string; capacity: number | null; _count: { enrollments: number } }[],
  ): Promise<Map<string, string[]>> {
    const moving = await this.prisma.enrollment.findMany({
      where: { classArmId: armId, isActive: true },
      select: { id: true, student: { select: { lastName: true, firstName: true } } },
      orderBy: [{ student: { lastName: 'asc' } }, { student: { firstName: 'asc' } }],
    });
    const state = siblings.map((s) => ({ id: s.id, capacity: s.capacity ?? null, total: s._count.enrollments }));
    const full = (x: (typeof state)[number]) => (x.capacity != null && x.total >= x.capacity ? 1 : 0);
    const plan = new Map<string, string[]>();
    for (const m of moving) {
      const best = state.reduce((a, b) => (full(b) - full(a) || b.total - a.total) < 0 ? b : a);
      best.total += 1;
      plan.set(best.id, [...(plan.get(best.id) ?? []), m.id]);
    }
    return plan;
  }

  async deleteClass(
    schoolId: string,
    classId: string,
    forceDelete: boolean = false,
    moveToArmId?: string,
  ): Promise<void> {
    // Validate school exists
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Check if classId is a ClassArm (for PRIMARY/SECONDARY schools using ClassArms)
    const classArm = await (this.prisma as any).classArm.findUnique({
      where: { id: classId },
      include: {
        classLevel: true,
      },
    });

    if (classArm && classArm.classLevel.schoolId === school.id) {
      // A class arm. Students are never dropped out of the school by removing their
      // class: they move to another arm of the same level, or the arm stays.
      const check = await this.getArmRemovalCheck(school.id, classArm.id);
      const label = check.name;

      if (check.hasHistory) {
        throw new BadRequestException(
          `${label} has records from past terms (former students, marks or lesson progress), so it can't be deleted. Move its students to another arm instead.`
        );
      }

      if (check.students > 0) {
        if (!moveToArmId) {
          throw new BadRequestException(
            `${label} has ${check.students} student${check.students === 1 ? '' : 's'}. Choose another ${classArm.classLevel.name} arm to move them to first.`
          );
        }
        if (moveToArmId === 'spread') {
          const siblings = await this.prisma.classArm.findMany({
            where: { classLevelId: classArm.classLevelId, id: { not: classArm.id }, isActive: true },
            select: { id: true, capacity: true, _count: { select: { enrollments: { where: { isActive: true } } } } },
          });
          if (siblings.length === 0) {
            throw new BadRequestException(`There's no other ${classArm.classLevel.name} arm to move them to.`);
          }
          const plan = await this.planArmSpread(classArm.id, siblings);
          await this.prisma.$transaction([
            ...[...plan.entries()].map(([armId, ids]) =>
              this.prisma.enrollment.updateMany({ where: { id: { in: ids } }, data: { classArmId: armId } }),
            ),
            this.prisma.classArm.delete({ where: { id: classArm.id } }),
          ]);
          return;
        }
        const target = check.siblings.find((s) => s.id === moveToArmId);
        if (!target) {
          throw new BadRequestException(`Students can only move to another ${classArm.classLevel.name} arm.`);
        }
        await this.prisma.$transaction([
          this.prisma.enrollment.updateMany({
            where: { classArmId: classArm.id, isActive: true },
            data: { classArmId: target.id },
          }),
          this.prisma.classArm.delete({ where: { id: classArm.id } }),
        ]);
        return;
      }

      await this.prisma.classArm.delete({ where: { id: classArm.id } });
      return;
    }

    // It's a Class - validate it exists
    const classData = await this.classModel.findFirst({
      where: {
        id: classId,
        schoolId: school.id,
      },
    });

    if (!classData) {
      throw new NotFoundException('Class or ClassArm not found');
    }

    // Check for enrollments before deleting (consistent with ClassArm behavior)
    const enrollmentCount = await this.prisma.enrollment.count({
      where: {
        classId: classId,
        isActive: true,
      },
    });

    if (enrollmentCount > 0 && !forceDelete) {
      throw new BadRequestException(
        `Cannot delete class "${classData.name}" because it has ${enrollmentCount} active student enrollment(s). Please transfer or remove students first, or use force delete.`
      );
    }

    // If force deleting, unenroll all students first
    if (enrollmentCount > 0 && forceDelete) {
      await this.prisma.enrollment.updateMany({
        where: {
          classId: classId,
          isActive: true,
        },
        data: {
          isActive: false,
        },
      });
    }

    // Also delete related class-teacher assignments first
    await this.classTeacherModel.deleteMany({
      where: {
        classId: classId,
      },
    });

    // Delete class
    await this.classModel.delete({
      where: {
        id: classId,
      },
    });
  }

  /**
   * Validate school type matches class type
   */
  private validateSchoolTypeForClass(school: any, classType: ClassType): void {
    if (classType === ClassType.PRIMARY && !school.hasPrimary) {
      throw new BadRequestException('School does not have primary level');
    }
    if (classType === ClassType.SECONDARY && !school.hasSecondary) {
      throw new BadRequestException('School does not have secondary level');
    }
    if (classType === ClassType.TERTIARY && !school.hasTertiary) {
      throw new BadRequestException('School does not have tertiary level');
    }
  }

  /**
   * Get students enrolled in a class
   */
  async getClassStudents(schoolId: string, classId: string): Promise<any[]> {
    // Validate school exists
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Check if classId is a ClassArm (for PRIMARY/SECONDARY schools using ClassArms)
    const classArm = await (this.prisma as any).classArm.findUnique({
      where: { id: classId },
      include: {
        classLevel: true,
      },
    });

    let enrollmentWhere: any;

    if (classArm && classArm.classLevel.schoolId === school.id) {
      // It's a ClassArm - get students enrolled in this arm
      enrollmentWhere = {
        schoolId: school.id,
        isActive: true,
        classArmId: classArm.id,
        academicYear: classArm.academicYear,
      };
    } else {
      // Fallback to Class (for schools without ClassArms or TERTIARY)
      const classData = await this.classModel.findFirst({
        where: {
          id: classId,
          schoolId: school.id,
        },
      });

      if (!classData) {
        throw new NotFoundException('Class not found');
      }

      // Get enrollments for this class
      // Students can be linked via classId OR by classLevel and academicYear
      enrollmentWhere = {
        schoolId: school.id,
        isActive: true,
        academicYear: classData.academicYear,
        OR: [
          { classId: classId },
          {
            AND: [{ classLevel: classData.classLevel }, { classId: null }],
          },
        ],
      };
    }

    const enrollments = await this.prisma.enrollment.findMany({
      where: enrollmentWhere,
      select: {
        id: true,
        termId: true,
        classLevel: true,
        academicYear: true,
        enrollmentDate: true,
        student: {
          select: {
            id: true,
            uid: true,
            publicId: true,
            firstName: true,
            lastName: true,
            middleName: true,
            dateOfBirth: true,
            profileImage: true,
            user: {
              select: {
                id: true,
                email: true,
                phone: true,
                accountStatus: true,
              },
            },
          },
        },
      },
      orderBy: [
        { createdAt: 'desc' },
        {
          student: {
            lastName: 'asc',
          },
        },
      ],
    });

    // Students may have multiple active enrollments for the same arm (per-term rows +
    // legacy termId=null). Class roster must be unique by student.
    const byStudent = new Map<string, (typeof enrollments)[number]>();
    for (const enrollment of enrollments) {
      const studentId = enrollment.student?.id;
      if (!studentId) continue;
      const existing = byStudent.get(studentId);
      if (!existing) {
        byStudent.set(studentId, enrollment);
        continue;
      }
      // Prefer an enrollment that is tied to a term over legacy null-term rows
      if (!existing.termId && enrollment.termId) {
        byStudent.set(studentId, enrollment);
        continue;
      }
      // Otherwise keep the newest (list is ordered by createdAt desc)
    }

    const uniqueEnrollments = Array.from(byStudent.values()).sort((a, b) => {
      const last = (a.student.lastName || '').localeCompare(b.student.lastName || '');
      if (last !== 0) return last;
      return (a.student.firstName || '').localeCompare(b.student.firstName || '');
    });

    return uniqueEnrollments.map((enrollment) => ({
      id: enrollment.student.id,
      uid: enrollment.student.uid,
      publicId: enrollment.student.publicId,
      firstName: enrollment.student.firstName,
      lastName: enrollment.student.lastName,
      middleName: enrollment.student.middleName,
      dateOfBirth: enrollment.student.dateOfBirth,
      profileImage: enrollment.student.profileImage,
      email: enrollment.student.user?.email || null,
      phone: enrollment.student.user?.phone || null,
      enrollment: {
        id: enrollment.id,
        classLevel: enrollment.classLevel,
        academicYear: enrollment.academicYear,
        enrollmentDate: enrollment.enrollmentDate,
      },
      user: enrollment.student.user,
    }));
  }

  /**
   * Validate teacher assignment based on school type
   */
  private async validateTeacherAssignment(
    classData: any,
    teacherId: string,
    assignmentData: AssignTeacherToClassDto,
    isClassArm = false,
  ): Promise<void> {
    // For primary schools: only one teacher allowed per class, and teacher can only be assigned to one class
    if (classData.type === ClassType.PRIMARY) {
      // Check if this teacher is already assigned to another PRIMARY class
      const teacherOtherAssignments = await this.classTeacherModel.findMany({
        where: {
          teacherId: teacherId,
        },
        include: {
          class: true,
        },
      });

      // Filter to only PRIMARY school classes
      const primaryClassAssignments = teacherOtherAssignments.filter(
        (assignment: any) =>
          assignment.class.type === ClassType.PRIMARY && assignment.class.id !== classData.id
      );

      if (primaryClassAssignments.length > 0) {
        const otherClass = primaryClassAssignments[0].class;
        throw new ConflictException(
          `This teacher is already assigned to ${otherClass.name}. Please remove them from that class before assigning to this class.`
        );
      }

      // Check if this class already has a teacher
      const existingTeachers = await this.classTeacherModel.findMany({
        where: {
          classId: classData.id,
        },
      });

      // If there's already a primary teacher and we're not setting this one as primary, reject
      const hasPrimaryTeacher = existingTeachers.some((t: any) => t.isPrimary);
      if (hasPrimaryTeacher && !assignmentData.isPrimary) {
        throw new BadRequestException(
          'Primary schools can only have one teacher per class. Set isPrimary to true to replace the current teacher.'
        );
      }

      // If subject is provided, it should be "Class Teacher" or similar
      if (
        assignmentData.subject &&
        !assignmentData.subject.toLowerCase().includes('class teacher')
      ) {
        // Allow it but warn - we'll accept it
      }
    }

    // For secondary schools:
    // - Form teachers (isPrimary: true) don't need a subject
    // - Subject teachers (isPrimary: false/undefined) require a subject
    if (classData.type === ClassType.SECONDARY) {
      // If this is a form teacher assignment (isPrimary: true), subject is optional
      if (assignmentData.isPrimary) {
        // Form teacher - no subject required. Arms store the row on classArmId.
        const existingFormTeacher = await this.classTeacherModel.findFirst({
          where: {
            ...(isClassArm ? { classArmId: classData.id } : { classId: classData.id }),
            OR: [{ isPrimary: true }, { isFormTeacher: true }],
          },
        });

        if (existingFormTeacher && existingFormTeacher.teacherId !== teacherId) {
          throw new ConflictException(
            'Another teacher is already assigned as the form teacher for this class'
          );
        }
      } else {
        // Subject teacher - subject is required
        if (!assignmentData.subject) {
          throw new BadRequestException(
            'Subject is required for subject teacher assignments in secondary schools'
          );
        }

        // Check if another teacher is already assigned to this subject
        const existingSubjectTeacher = await this.classTeacherModel.findFirst({
          where: {
            classId: classData.id,
            subject: assignmentData.subject,
          },
        });

        if (existingSubjectTeacher && existingSubjectTeacher.teacherId !== teacherId) {
          throw new ConflictException(
            `Another teacher is already assigned to teach ${assignmentData.subject} in this class`
          );
        }
      }
    }

    // For tertiary schools: subject is optional but recommended (can represent course module/topic)
    if (classData.type === ClassType.TERTIARY) {
      // Multiple teachers can teach the same course, each handling different modules/topics
      // No strict validation needed
    }
  }

  /**
   * Map Prisma class to DTO
   * Handles both:
   * - Raw Prisma objects with `classTeachers` relation
   * - Pre-mapped objects with `teachers` array (from ClassArm mapping)
   */
  private mapToClassDto(classData: any): ClassDto {
    // Check if teachers are already mapped (pre-processed from ClassArm)
    let teachers: any[] = [];

    if (classData.classTeachers && Array.isArray(classData.classTeachers)) {
      // Raw Prisma data with classTeachers relation
      teachers = classData.classTeachers.map((ct: any) => ({
        id: ct.id,
        teacherId: ct.teacher?.id || ct.teacherId,
        firstName: ct.teacher?.firstName || ct.firstName,
        lastName: ct.teacher?.lastName || ct.lastName,
        email: ct.teacher?.email || ct.email,
        subject: ct.subject,
        isPrimary: ct.isPrimary,
        isFormTeacher: ct.isFormTeacher || false,
        createdAt: ct.createdAt,
      }));
    } else if (classData.teachers && Array.isArray(classData.teachers)) {
      // Pre-mapped teachers array (from ClassArm processing)
      teachers = classData.teachers.map((t: any) => ({
        id: t.id,
        teacherId: t.teacherId || t.id, // teacherId may already be in the object
        firstName: t.firstName,
        lastName: t.lastName,
        email: t.email,
        subject: t.subject,
        isPrimary: t.isPrimary,
        isFormTeacher: t.isFormTeacher || false,
        createdAt: t.createdAt,
      }));
    }

    return {
      id: classData.id,
      name: classData.name,
      code: classData.code,
      classLevel: classData.classLevel,
      type: classData.type as ClassType,
      academicYear: classData.academicYear,
      creditHours: classData.creditHours,
      description: classData.description,
      isActive: classData.isActive,
      createdAt: classData.createdAt,
      teachers,
      studentsCount: classData.studentsCount ?? 0,
      // Include classArmId and classLevelId if present (for ClassArm-based classes)
      classArmId: classData.classArmId || undefined,
      classLevelId: classData.classLevelId || undefined,
    };
  }
}
