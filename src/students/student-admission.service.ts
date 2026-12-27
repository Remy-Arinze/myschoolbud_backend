import { Injectable, BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Logger, NotFoundException } from '@nestjs/common';
import { hasRoomForStudents } from '../subscriptions/plan-access';
import { PrismaService } from '../database/prisma.service';
import { SchoolRepository } from '../schools/domain/repositories/school.repository';
import { IdGeneratorService } from '../schools/shared/id-generator.service';
import { AuthService } from '../auth/auth.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { AddStudentDto } from '../schools/dto/add-student.dto';
import { TermStatus, SessionStatus, AdmissionStatus } from '@prisma/client';
import { generateSecurePasswordHash } from '../common/utils/password.utils';
import { SubmitAdmissionApplicationDto, ApproveAdmissionApplicationDto } from './dto/admission-application.dto';
import { NotificationService } from '../notification/notification.service';
import { SchoolSettingsService } from '../school-settings/school-settings.service';
import { EmailService } from '../email/email.service';

/** Store MALE / FEMALE; anything else (blank, "UNSPECIFIED") is left unrecorded. */
export function normalizeGender(value?: string | null): 'MALE' | 'FEMALE' | null {
  const v = (value || '').trim().toUpperCase();
  if (v === 'MALE' || v === 'M' || v === 'BOY') return 'MALE';
  if (v === 'FEMALE' || v === 'F' || v === 'GIRL') return 'FEMALE';
  return null;
}

import { assertReviewRoom } from '../common/review/school-review';
import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import { lineApplies } from '../bursary/fee-structures.service';
import { AdmissionStagesService, OPEN_STAGES } from './admission-stages.service';
import { ApplicationFeeService } from './application-fee.service';
@Injectable()
export class StudentAdmissionService {
  /** Public form limits: applications a school takes in an hour, and confirmation emails one address gets a day. */
  static readonly SCHOOL_HOURLY_CAP = 60;
  static readonly EMAILS_PER_ADDRESS_PER_DAY = 3;
  private readonly logger = new Logger(StudentAdmissionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly schoolRepository: SchoolRepository,
    private readonly idGenerator: IdGeneratorService,
    private readonly authService: AuthService,
    private readonly subscriptionsService: SubscriptionsService,
    private readonly notificationService: NotificationService,
    private readonly schoolSettingsService: SchoolSettingsService,
    private readonly emailService: EmailService,
    private readonly applicationFee?: ApplicationFeeService,
  ) { }

  /**
   * Add a student to a school
   * Checks if student email exists globally (not just in school)
   * If exists, throws error suggesting transfer
   * If new, creates student account and sends email with public ID
   */
  async addStudent(schoolId: string, studentData: AddStudentDto): Promise<any> {
    // Cheap checks first: no database needed to reject an incomplete form.
    if (!studentData.firstName || !studentData.lastName || !studentData.dateOfBirth) {
      throw new BadRequestException('First name, last name, and date of birth are required');
    }
    if (!studentData.parentName || !studentData.parentPhone) {
      throw new BadRequestException('Parent/Guardian name and phone are required');
    }

    // Everything that only needs the school id, in one round instead of one after another.
    const [school, studentLimit, existingUser, defaultPassword, academicYear] = await Promise.all([
      this.schoolRepository.findById(schoolId),
      this.subscriptionsService.checkStudentLimit(schoolId),
      studentData.email
        ? this.prisma.user.findUnique({
            where: { email: studentData.email },
            select: { studentProfile: { select: { id: true } } },
          })
        : Promise.resolve(null),
      generateSecurePasswordHash(),
      studentData.academicYear
        ? Promise.resolve(studentData.academicYear)
        : this.resolveAdmissionYear(schoolId, studentData.classArmId),
      // A school under review may hold only a few students
      assertReviewRoom(this.prisma, schoolId, 'students'),
    ]);
    if (!school) {
      throw new BadRequestException('School not found');
    }
    if (!studentLimit.canAdd) {
      throw new ForbiddenException(studentLimit.message);
    }
    if (existingUser?.studentProfile) {
      // Student already exists in Agora system
      throw new ConflictException(
        `A student with email ${studentData.email} already exists in the Schoolbud system. ` +
        `Please initiate a transfer instead of creating a new admission.`
      );
    }

    if (!studentData.classArmId && !studentData.classLevel) {
      throw new BadRequestException('Either classArmId or classLevel must be provided');
    }

    // Second round, all reads: the IDs, where the student goes, the parent, and the running terms.
    const [studentUid, publicId, classArm, matchingClass, existingParent, activeTerms] = await Promise.all([
      this.idGenerator.generateStudentId(school.name),
      this.idGenerator.generatePublicId(school.name, 'student'),
      studentData.classArmId
        ? this.prisma.classArm.findUnique({
            where: { id: studentData.classArmId },
            select: {
              id: true,
              name: true,
              capacity: true,
              classLevel: { select: { name: true, schoolId: true, type: true } },
              _count: { select: { enrollments: { where: { isActive: true, academicYear } } } },
            },
          })
        : Promise.resolve(null),
      !studentData.classArmId && studentData.classLevel
        ? this.prisma.class.findFirst({
            where: {
              schoolId: school.id,
              academicYear,
              OR: [{ name: studentData.classLevel }, { classLevel: studentData.classLevel }],
              isActive: true,
            },
            select: { id: true, type: true },
          })
        : Promise.resolve(null),
      this.prisma.parent.findFirst({ where: { phone: studentData.parentPhone }, select: { id: true } }),
      this.prisma.term.findMany({
        where: {
          status: TermStatus.ACTIVE,
          academicSession: { schoolId: school.id, status: SessionStatus.ACTIVE },
        },
        orderBy: { number: 'desc' },
        select: { id: true, academicSession: { select: { schoolType: true } } },
      }),
    ]);

    // Placement: a class arm (PRIMARY/SECONDARY) or, for older setups, a class or bare level name.
    let enrollmentClassLevel = studentData.classLevel;
    let enrollmentClassArmId: string | null = null;
    let enrollmentClassId: string | null = null;
    let section: string | null = null;
    if (studentData.classArmId) {
      if (!classArm || classArm.classLevel.schoolId !== school.id) {
        throw new BadRequestException('ClassArm not found or does not belong to this school');
      }
      if (classArm.capacity !== null && classArm._count.enrollments >= classArm.capacity) {
        throw new BadRequestException(
          `ClassArm "${classArm.name}" is at full capacity (${classArm.capacity} students)`
        );
      }
      enrollmentClassArmId = classArm.id;
      enrollmentClassLevel = classArm.classLevel.name;
      section = classArm.classLevel.type ?? null;
    } else if (matchingClass) {
      enrollmentClassId = matchingClass.id;
      section = (matchingClass as any).type ?? null;
    }
    if (!enrollmentClassLevel) {
      throw new BadRequestException('Class level is required for enrollment');
    }
    // The running term of the student's own section (a mixed school runs one per section).
    const activeTerm = section ? activeTerms.find((t) => t.academicSession.schoolType === section) : activeTerms[0];

    // One nested create: user, student, guardian link and enrollment land together or not at all.
    const [firstName, ...rest] = studentData.parentName.trim().split(/\s+/);
    let newStudent;
    try {
      newStudent = await this.prisma.student.create({
        data: {
          uid: studentUid,
          publicId,
          firstName: studentData.firstName,
          middleName: studentData.middleName || null,
          lastName: studentData.lastName,
          gender: normalizeGender(studentData.gender),
          dateOfBirth: new Date(studentData.dateOfBirth),
          profileImage: studentData.profileImage || null,
          nationality: studentData.nationality || null,
          state: studentData.state || null,
          user: {
            create: {
              email: studentData.email || null,
              phone: studentData.phone,
              passwordHash: defaultPassword,
              accountStatus: 'SHADOW', // User needs to activate via email
              role: 'STUDENT',
            },
          },
          guardians: {
            create: {
              relationship: studentData.parentRelationship,
              isPrimary: true,
              parent: existingParent
                ? { connect: { id: existingParent.id } }
                : {
                    create: {
                      firstName: firstName || studentData.parentName,
                      lastName: rest.join(' '),
                      phone: studentData.parentPhone,
                      email: studentData.parentEmail || null,
                      relationship: studentData.parentRelationship,
                      userId: null, // No User account for parents
                    },
                  },
            },
          },
          enrollments: {
            create: {
              schoolId: school.id,
              classArmId: enrollmentClassArmId,
              classId: enrollmentClassId,
              classLevel: enrollmentClassLevel,
              academicYear,
              isActive: true,
              termId: activeTerm?.id || null,
            },
          },
        },
        include: { user: true },
      });
    } catch (error: any) {
      if (error.code === 'P2002') {
        const target = error.meta?.target;
        if (Array.isArray(target) && target.includes('email')) {
          throw new ConflictException(`User with email ${studentData.email} already exists`);
        }
        if (Array.isArray(target) && target.includes('phone')) {
          throw new ConflictException(`User with phone number ${studentData.phone} already exists`);
        }
        if (Array.isArray(target) && target.includes('publicId')) {
          throw new ConflictException('Public ID conflict. Please try again.');
        }
        if (Array.isArray(target) && target.includes('uid')) {
          throw new ConflictException('Student ID (UID) conflict. Please try again.');
        }
      }
      throw error;
    }
    const result = { student: newStudent, user: newStudent.user, publicId };

    // Welcome email with the public ID: sent after we answer, so the admin doesn't wait on the mail provider.
    if (studentData.email) {
      const email = studentData.email;
      void Promise.resolve().then(async () => {
        try {
          await this.authService.sendPasswordResetForNewUser(
            result.user.id,
            email,
            `${studentData.firstName} ${studentData.lastName}`,
            'Student',
            result.publicId,
            school.name,
            result.student.uid
          );
        } catch (error) {
          console.error('Failed to send password reset email to student:', error);
          // Don't throw - student is created, email failure is non-critical
        }
      });
    }

    return {
      id: result.student.id,
      uid: result.student.uid,
      publicId: result.publicId,
      firstName: result.student.firstName,
      lastName: result.student.lastName,
      email: result.user.email,
      message: studentData.email
        ? 'Student created successfully. An email with login credentials has been sent.'
        : 'Student created successfully. Please provide the student with their Public ID for login.',
    };
  }

  /**
   * Submit an admission application (public)
   */
  async submitApplication(schoolId: string, dto: SubmitAdmissionApplicationDto) {
    // A bot filled the hidden box: turn it away without saying why
    if (dto.website?.trim()) {
      throw new BadRequestException('Could not send the application. Try again.');
    }
    const contactsGiven = [dto.email, dto.parentEmail].filter((e): e is string => !!e?.trim()).map((e) => e.trim().toLowerCase());
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    // One round: the school, its admission settings, whether this email is already a student or applicant,
    // and the two abuse limits below
    const [school, admissionPolicy, existingUser, alreadyApplied, schoolLastHour, sentToContactToday] = await Promise.all([
      this.schoolRepository.findById(schoolId),
      this.schoolSettingsService.getAdmissionPolicy(schoolId),
      dto.email
        ? this.prisma.user.findUnique({ where: { email: dto.email }, select: { studentProfile: { select: { id: true } } } })
        : null,
      // The same child waiting already: same email, or same name with the same parent email
      this.prisma.admissionApplication.findFirst({
        where: {
          schoolId,
          status: AdmissionStatus.PENDING,
          OR: [
            ...(dto.email ? [{ email: { equals: dto.email, mode: 'insensitive' as const } }] : []),
            ...(dto.parentEmail
              ? [{
                  parentEmail: { equals: dto.parentEmail, mode: 'insensitive' as const },
                  firstName: { equals: dto.firstName.trim(), mode: 'insensitive' as const },
                  lastName: { equals: dto.lastName.trim(), mode: 'insensitive' as const },
                }]
              : []),
          ],
        },
        select: { id: true },
      }),
      this.prisma.admissionApplication.count({ where: { schoolId, createdAt: { gte: hourAgo } } }),
      contactsGiven.length
        ? this.prisma.admissionApplication.count({
            where: {
              createdAt: { gte: dayAgo },
              OR: contactsGiven.flatMap((e) => [
                { email: { equals: e, mode: 'insensitive' as const } },
                { parentEmail: { equals: e, mode: 'insensitive' as const } },
              ]),
            },
          })
        : 0,
    ]);
    if (!dto.email && !dto.parentEmail) {
      throw new BadRequestException("Give the child's email or a parent's email, so the school can reply.");
    }
    if (!school) {
      throw new BadRequestException('School not found');
    }
    // Admissions are public: a school must be verified before it takes applications
    if (school.registrationStatus !== 'VERIFIED') {
      throw new BadRequestException('This school is not currently accepting applications.');
    }

    // Closed too while the school has no room under its plan (the family isn't told why)
    if (!admissionPolicy.applicationsOpen || !(await hasRoomForStudents(this.prisma, schoolId))) {
      throw new BadRequestException('This school is not currently accepting applications.');
    }
    if (admissionPolicy.applicationDeadline && new Date() > admissionPolicy.applicationDeadline) {
      throw new BadRequestException('The application deadline has passed.');
    }
    // A flood against one school (far beyond a busy admissions day) waits a while
    if (schoolLastHour >= StudentAdmissionService.SCHOOL_HOURLY_CAP) {
      throw new HttpException('This school is getting a lot of applications right now. Try again in a few minutes.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const formFields = (admissionPolicy.formFields as Array<{
      key: string;
      label?: string;
      required?: boolean;
      visible?: boolean;
    }> | null) ?? [];
    const dtoRecord = dto as unknown as Record<string, unknown>;
    const systemKeys = new Set(['classLevel']);
    const allowedKeys = new Set([...formFields.map((f) => f.key), ...systemKeys]);
    if (formFields.length > 0) {
      for (const [key, value] of Object.entries(dtoRecord)) {
        if (value == null || String(value).trim() === '') continue;
        if (!allowedKeys.has(key)) {
          throw new BadRequestException(`Unexpected field: ${key}`);
        }
      }
    }
    for (const field of formFields) {
      if (field.visible === false) continue;
      if (!field.required) continue;
      // A required child email is met by a parent's email: many children have none.
      // (Older policies saved email as required because the system once needed it.)
      if (field.key === 'email' && dto.parentEmail?.trim()) continue;
      const value = dtoRecord[field.key];
      if (value == null || String(value).trim() === '') {
        throw new BadRequestException(`${field.label || field.key} is required.`);
      }
    }

    if (existingUser?.studentProfile) {
      // Blocked on purpose (decided 12/27): better than a school admitting a child who is already enrolled
      throw new ConflictException(
        "This email has already been registered. Use a different email for the child, or leave the child's email empty."
      );
    }
    if (alreadyApplied) {
      throw new ConflictException('An application for this child is already waiting for review at this school.');
    }

    // The school's application fee at the time they apply (paid afterwards from the status page)
    const feeAmount = this.applicationFee ? await this.applicationFee.feeForNewApplication(schoolId).catch(() => null) : null;

    const application = await this.prisma.admissionApplication.create({
      data: {
        schoolId,
        feeAmount,
        firstName: dto.firstName,
        middleName: dto.middleName,
        lastName: dto.lastName,
        email: dto.email,
        phone: dto.phone,
        dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : new Date('1970-01-01'),
        gender: dto.gender || 'UNSPECIFIED',
        address: dto.address,
        nationality: dto.nationality || '',
        state: dto.state || '',
        // The school picks the class arm and year when it admits; the public form only names a class
        classLevel: dto.classLevel,
        parentName: dto.parentName || '',
        parentPhone: dto.parentPhone || '',
        parentEmail: dto.parentEmail,
        parentRelationship: dto.parentRelationship || '',
        bloodGroup: dto.bloodGroup,
        allergies: dto.allergies,
        medications: dto.medications,
        emergencyContact: dto.emergencyContact,
        emergencyContactPhone: dto.emergencyContactPhone,
        medicalNotes: dto.medicalNotes,
        status: AdmissionStatus.PENDING,
        statusToken: randomBytes(18).toString('base64url'),
      },
    });

    // Confirmation with the private status link, to the child and/or the parent. An address that has
    // had 3 already today gets no more: the form can't be used to flood someone's inbox. The family
    // still sees the link on screen.
    const mayEmail = sentToContactToday < StudentAdmissionService.EMAILS_PER_ADDRESS_PER_DAY;
    if (!mayEmail) this.logger.warn(`Application ${application.id}: confirmation email skipped (daily cap for its address)`);
    for (const email of mayEmail ? this.contacts(application) : []) {
      void this.emailService
        .sendApplicationReceivedEmail(email, `${dto.firstName} ${dto.lastName}`, school.name, application.statusToken!, schoolId)
        .catch(() => undefined);
    }

    try {
      void this.notificationService.notifySchoolAdmins(schoolId, {
        type: 'ADMISSION_SUBMITTED',
        title: 'New application',
        subtitle: `${dto.firstName} ${dto.lastName}`,
        body: `${dto.firstName} ${dto.lastName} submitted an admission application. It is waiting for review.`,
        link: '/dashboard/school/applications',
        metadata: { applicationId: application.id },
      });
    } catch {
      // Notifications must never interrupt a public application submission.
    }

    // The public caller gets only what it needs: no echo of the child's details
    return { id: application.id, statusToken: application.statusToken, status: application.status, feeAmount };
  }

  /** Where emails about an application go: the child's email and the parent's, without repeats. */
  private contacts(a: { email: string | null; parentEmail: string | null }) {
    return [...new Set([a.email, a.parentEmail].filter((e): e is string => !!e).map((e) => e.toLowerCase()))];
  }

  /** The family's status page: just enough to know where things stand. */
  async applicationStatus(token: string) {
    const a = await this.prisma.admissionApplication.findUnique({
      where: { statusToken: token },
      select: {
        firstName: true,
        lastName: true,
        classLevel: true,
        status: true,
        createdAt: true,
        reviewedAt: true,
        rejectionReason: true,
        screeningType: true,
        screeningAt: true,
        screeningVenue: true,
        screeningNote: true,
        offerClassArmId: true,
        offeredAt: true,
        offerExpiresAt: true,
        offerLetter: true,
        respondedAt: true,
        feeAmount: true,
        feePaidAt: true,
        school: { select: { id: true, name: true, logo: true, email: true, phone: true } },
      },
    });
    if (!a) throw new NotFoundException('We could not find that application. Check the link in your email.');
    const offerArm = a.offerClassArmId
      ? await this.prisma.classArm.findUnique({ where: { id: a.offerClassArmId }, select: { name: true, classLevel: { select: { name: true } } } })
      : null;
    const offered = a.offeredAt !== null;
    const final = a.status === AdmissionStatus.ACCEPTED || a.status === AdmissionStatus.DECLINED;
    return {
      applicant: `${a.firstName} ${a.lastName}`,
      classLevel: a.classLevel,
      status: a.status,
      submittedAt: a.createdAt,
      decidedAt: final ? a.reviewedAt : null,
      reason: a.status === AdmissionStatus.DECLINED ? a.rejectionReason : null,
      // Shown to the family while it's coming up (the result stays with the school)
      screening: a.screeningAt
        ? { type: a.screeningType, at: a.screeningAt, venue: a.screeningVenue, note: a.screeningNote }
        : null,
      offer: offered
        ? {
            className: offerArm ? `${offerArm.classLevel.name} ${offerArm.name}` : a.classLevel,
            offeredAt: a.offeredAt,
            expiresAt: a.offerExpiresAt,
            letter: a.offerLetter,
            respondedAt: a.respondedAt,
            canRespond: a.status === AdmissionStatus.OFFERED && (!a.offerExpiresAt || a.offerExpiresAt.getTime() > Date.now()),
            expired: a.status === AdmissionStatus.OFFERED && !!a.offerExpiresAt && a.offerExpiresAt.getTime() <= Date.now(),
          }
        : null,
      fee: a.feeAmount
        ? { amount: a.feeAmount, paidAt: a.feePaidAt, canPay: !a.feePaidAt && !final && a.status !== AdmissionStatus.WITHDRAWN }
        : null,
      school: a.school,
    };
  }

  /**
   * What a child placed in this arm would be billed this term: published fee plans that target the
   * arm (whole school, its class, the arm itself, or its faculty), with per-class prices applied.
   */
  async feePreview(schoolId: string, classArmId: string) {
    const arm = await this.prisma.classArm.findFirst({
      where: { id: classArmId, classLevel: { schoolId } },
      select: { id: true, classLevel: { select: { id: true, type: true, facultyId: true } } },
    });
    if (!arm) throw new NotFoundException('Class not found');
    const term = await this.prisma.term.findFirst({
      where: {
        status: TermStatus.ACTIVE,
        academicSession: { schoolId, status: SessionStatus.ACTIVE, OR: [{ schoolType: arm.classLevel.type }, { schoolType: null }] },
      },
      orderBy: { number: 'desc' },
      select: { id: true, name: true, academicSessionId: true },
    });
    if (!term) return { term: null, plans: [], required: 0, optional: 0 };
    const scopes: Prisma.FeeStructureTargetWhereInput[] = [
      { scope: 'SCHOOL' },
      { scope: 'CLASS_LEVEL', scopeId: arm.classLevel.id },
      { scope: 'CLASS_ARM', scopeId: arm.id },
      ...(arm.classLevel.facultyId ? [{ scope: 'FACULTY' as const, scopeId: arm.classLevel.facultyId }] : []),
    ];
    const structures = await this.prisma.feeStructure.findMany({
      where: {
        schoolId,
        status: 'PUBLISHED',
        OR: [{ termId: term.id }, { termId: null, academicSessionId: term.academicSessionId }],
        AND: [{ OR: [{ schoolType: null }, { schoolType: arm.classLevel.type }] }],
        targets: { some: { OR: scopes } },
      },
      select: {
        id: true,
        name: true,
        pocket: { select: { name: true } },
        lines: { select: { amount: true, isOptional: true, appliesTo: true, dueDate: true, category: { select: { name: true } } } },
      },
    });
    const plans = structures
      .map((s) => {
        const lines = s.lines.filter((l) => lineApplies(l.appliesTo, arm.classLevel.id));
        const sum = (opt: boolean) => lines.filter((l) => l.isOptional === opt).reduce((t, l) => t + Number(l.amount), 0);
        return {
          id: s.id,
          name: s.pocket?.name ?? s.name,
          required: sum(false),
          optional: sum(true),
          dueDate: lines.reduce<Date | null>((d, l) => (!d || l.dueDate < d ? l.dueDate : d), null),
          items: lines.map((l) => ({ name: l.category.name, amount: Number(l.amount), optional: l.isOptional })),
        };
      })
      .filter((p) => p.items.length);
    return {
      term: term.name,
      plans,
      required: plans.reduce((t, p) => t + p.required, 0),
      optional: plans.reduce((t, p) => t + p.optional, 0),
    };
  }

  /**
   * Get applications for a school
   */
  /** status may list several, comma-separated (e.g. the open steps: PENDING,SCREENING,OFFERED,OFFER_ACCEPTED) */
  async getApplications(schoolId: string, status?: string) {
    const wanted = (status ?? '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter((s): s is AdmissionStatus => (Object.values(AdmissionStatus) as string[]).includes(s));
    return this.prisma.admissionApplication.findMany({
      where: {
        schoolId,
        ...(wanted.length ? { status: { in: wanted } } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Approve an application and admit student
   */
  async approveApplication(schoolId: string, applicationId: string, approvalDto: ApproveAdmissionApplicationDto, reviewerId: string) {
    const application = await this.prisma.admissionApplication.findUnique({
      where: { id: applicationId },
    });

    if (!application || application.schoolId !== schoolId) {
      throw new NotFoundException('Application not found');
    }

    // Claim it first, so a double click or a second admin can't admit the same child twice.
    // Any open step can go to enrolled: applied, screened, offered (e.g. accepted in person) or accepted.
    const claimed = await this.prisma.admissionApplication.updateMany({
      where: { id: applicationId, status: application.status, AND: { status: { in: OPEN_STAGES } } },
      data: {
        status: AdmissionStatus.ACCEPTED,
        reviewedBy: reviewerId,
        reviewedAt: new Date(),
        timeline: AdmissionStagesService.add(application.timeline, { stage: 'ENROLLED' }),
      },
    });
    if (!claimed.count) {
      throw new BadRequestException('This application has already been dealt with.');
    }
    const armId = approvalDto.classArmId || application.offerClassArmId || application.classArmId || undefined;

    // Convert application data to AddStudentDto
    const studentData: AddStudentDto = {
      firstName: application.firstName,
      middleName: application.middleName || undefined,
      lastName: application.lastName,
      email: application.email || undefined,
      phone: application.phone || undefined,
      dateOfBirth: application.dateOfBirth.toISOString(),
      gender: application.gender,
      address: application.address || undefined,
      nationality: application.nationality,
      state: application.state,
      classLevel: approvalDto.classLevel || application.classLevel || undefined,
      classArmId: armId,
      // An arm belongs to one academic year: let it decide. Otherwise the school's running session.
      academicYear: armId ? undefined : approvalDto.academicYear || undefined,
      parentName: application.parentName,
      parentPhone: application.parentPhone,
      parentEmail: application.parentEmail || undefined,
      parentRelationship: application.parentRelationship,
    } as any;

    // Use existing addStudent logic; if admitting fails, the application goes back to waiting
    let result: Awaited<ReturnType<StudentAdmissionService['addStudent']>>;
    try {
      result = await this.addStudent(schoolId, studentData);
    } catch (e) {
      await this.prisma.admissionApplication.update({
        where: { id: applicationId },
        data: { status: application.status, reviewedBy: null, reviewedAt: null, timeline: application.timeline ?? undefined },
      });
      throw e;
    }

    // The family hears back by email, with the sign-in ID (the student also gets the set-password email)
    void (async () => {
      const enr = await this.prisma.enrollment.findFirst({
        where: { studentId: result.id, schoolId, isActive: true },
        select: { classLevel: true, classArm: { select: { name: true } } },
      });
      const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } });
      const classLabel = [enr?.classLevel, enr?.classArm?.name].filter(Boolean).join(' ') || 'their class';
      for (const email of this.contacts(application)) {
        await this.emailService
          .sendAdmissionAcceptedEmail(email, `${application.firstName} ${application.lastName}`, school?.name ?? 'The school', {
            classLabel,
            publicId: result.publicId,
            statusToken: application.statusToken,
            studentHasEmail: !!application.email,
          }, schoolId)
          .catch(() => undefined);
      }
    })().catch(() => undefined);

    // In the background: the admin doesn't wait for the new student's welcome notice
    void (async () => {
      const user = application.email
        ? await this.prisma.user.findUnique({ where: { email: application.email }, select: { id: true } })
        : null;
      if (user) {
        void this.notificationService.notifyUsers([user.id], {
          schoolId,
          role: 'STUDENT',
          type: 'APPLICATION_APPROVED',
          title: 'Application approved',
          subtitle: 'Admission application',
          body: 'Your admission application has been approved.',
          link: '/dashboard/student/overview',
          metadata: { applicationId },
        });
      }
    })().catch(() => undefined); // admission completion is independent of notification delivery

    return result;
  }

  /**
   * Reject an application
   */
  async rejectApplication(schoolId: string, applicationId: string, reason: string, reviewerId: string) {
    const application = await this.prisma.admissionApplication.findUnique({
      where: { id: applicationId },
    });

    if (!application || application.schoolId !== schoolId) {
      throw new NotFoundException('Application not found');
    }

    const done = await this.prisma.admissionApplication.updateMany({
      where: { id: applicationId, status: { in: OPEN_STAGES } },
      data: {
        status: AdmissionStatus.DECLINED,
        rejectionReason: reason,
        reviewedBy: reviewerId,
        reviewedAt: new Date(),
        timeline: AdmissionStagesService.add(application.timeline, { stage: 'DECLINED', note: reason }),
      },
    });
    if (!done.count) {
      throw new BadRequestException('This application has already been dealt with.');
    }
    const rejected = { ...application, status: AdmissionStatus.DECLINED, rejectionReason: reason };

    // Applicants have no account yet: the email is the only way they hear back
    const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } });
    for (const email of this.contacts(application)) {
      void this.emailService
        .sendAdmissionDeclinedEmail(email, `${application.firstName} ${application.lastName}`, school?.name ?? 'The school', reason, application.statusToken, schoolId)
        .catch(() => undefined);
    }

    try {
      const user = application.email
        ? await this.prisma.user.findUnique({ where: { email: application.email }, select: { id: true } })
        : null;
      if (user) {
        void this.notificationService.notifyUsers([user.id], {
          schoolId,
          role: 'STUDENT',
          type: 'APPLICATION_REJECTED',
          title: 'Application not approved',
          subtitle: 'Admission application',
          body: 'Your application was not approved.',
          link: '/dashboard/student/overview',
          metadata: { applicationId },
        });
      }
    } catch {
      // Rejection must remain successful when notification delivery fails.
    }

    return rejected;
  }

  /**
   * The academic year a new student joins: their arm's year, else the school's running session,
   * else the calendar guess.
   */
  private async resolveAdmissionYear(schoolId: string, classArmId?: string | null): Promise<string> {
    if (classArmId) {
      const arm = await this.prisma.classArm.findUnique({ where: { id: classArmId }, select: { academicYear: true } });
      if (arm?.academicYear) return arm.academicYear;
    }
    const session = await this.prisma.academicSession.findFirst({
      where: { schoolId, status: SessionStatus.ACTIVE },
      orderBy: { createdAt: 'desc' },
      select: { name: true },
    });
    return session?.name || this.getCurrentAcademicYear();
  }

  /**
   * Get current academic year in format YYYY/YYYY+1
   */
  private getCurrentAcademicYear(): string {
    const now = new Date();
    const year = now.getFullYear();
    // If we're past September, it's the new academic year
    if (now.getMonth() >= 8) {
      return `${year}/${year + 1}`;
    }
    return `${year - 1}/${year}`;
  }
}
