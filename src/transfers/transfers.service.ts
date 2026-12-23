import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { assertRoomForStudents } from '../subscriptions/plan-access';
import { PrismaService } from '../database/prisma.service';
import { EmailService } from '../email/email.service';
import {
  GenerateTacDto,
  InitiateTransferDto,
  CompleteTransferDto,
  RejectTransferDto,
} from './dto/transfer.dto';
import { TransferStatus, TermStatus, SessionStatus } from '@prisma/client';
import { randomBytes } from 'crypto';
import { NotificationService } from '../notification/notification.service';
import { SchoolSettingsService } from '../school-settings/school-settings.service';
import { FinancialClearanceService } from '../bursary/financial-clearance.service';

/** Why an enrollment ended that still lets the school issue a leaving code (not a move or a death). */
const SCHOOL_LEAVER_REASONS = ['GRADUATED', 'LEFT', 'EXPELLED', 'OTHER'];
/** The ones where the student may get their own leaving code. Null: ended before reasons were recorded. */
const SELF_SERVE_REASONS = ['GRADUATED', 'LEFT', null];
/** Leaving codes outlast transfer codes: a graduate may apply to a university months later. */
const LEAVING_CODE_DAYS = 365;

@Injectable()
export class TransfersService {
  private readonly logger = new Logger(TransfersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly notificationService: NotificationService,
    private readonly schoolSettingsService: SchoolSettingsService,
    private readonly financialClearance: FinancialClearanceService,
  ) {}

  /**
   * Bursary transfer gate (ADR-025). BLOCK refuses; WARN needs a written override reason; OFF skips.
   * The snapshot and reason stay on the Transfer for the SENDING school only — never expose them to
   * the receiving school.
   */
  private async checkFinanceGate(
    schoolId: string,
    studentId: string,
    overrideReason?: string,
    prefetched?: { transferClearanceMode: string } | null,
  ) {
    const policy =
      prefetched !== undefined
        ? prefetched
        : await this.prisma.financePolicy.findUnique({ where: { schoolId }, select: { transferClearanceMode: true } });
    const mode = policy?.transferClearanceMode ?? 'WARN';
    if (mode === 'OFF') return { snapshot: null, reason: null };

    const status = await this.financialClearance.getStatus(studentId, schoolId);
    if (status.cleared) return { snapshot: status, reason: null };

    if (mode === 'BLOCK') {
      // The global HttpExceptionFilter forwards only `message` and `error`, so structured data lives in `error`.
      throw new ConflictException({
        message: 'This student has unpaid fees. Your school requires fees to be cleared before a transfer.',
        error: { code: 'FINANCE_BLOCKED', balance: status.clearanceRelevantBalance, openInvoices: status.openInvoices },
      });
    }
    const reason = overrideReason?.trim();
    if (!reason) {
      throw new ConflictException({
        message: 'This student has unpaid fees. Give a reason to continue with the transfer.',
        error: { code: 'FINANCE_UNCLEARED', balance: status.clearanceRelevantBalance, openInvoices: status.openInvoices },
      });
    }
    return { snapshot: status, reason };
  }

  /**
   * Compute letter grade from percentage
   */
  private getLetterGrade(percentage: number): string {
    if (percentage >= 70) return 'A';
    if (percentage >= 60) return 'B';
    if (percentage >= 50) return 'C';
    if (percentage >= 40) return 'D';
    return 'F';
  }

  /**
   * Generate a unique TAC (Transfer Access Code) for outgoing transfer
   */
  async generateTac(schoolId: string, userId: string, dto: GenerateTacDto) {
    const now = new Date();
    // One round: settings, school name, the student, and any live code already issued
    const [admissionPolicy, school, student, existingTransfer, financePolicy] = await Promise.all([
      this.schoolSettingsService.getAdmissionPolicy(schoolId),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
      this.prisma.student.findFirst({
      where: {
        id: dto.studentId,
        enrollments: { some: { schoolId } },
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
          },
        },
        // Their latest enrollment at any school: a current student here, or a leaver who has not joined another school
        enrollments: {
          orderBy: [{ isActive: 'desc' }, { enrollmentDate: 'desc' }],
          select: { schoolId: true, isActive: true, endReason: true },
          take: 1,
        },
        guardians: {
          orderBy: { isPrimary: 'desc' },
          select: { relationship: true, parent: { select: { firstName: true, lastName: true, phone: true, email: true } } },
        },
      },
      }),
      // A code still usable: not used, and either never expiring or not yet expired.
      // (Expired codes used to be handed back again, so a school could never issue a fresh one.)
      this.prisma.transfer.findFirst({
        where: {
          studentId: dto.studentId,
          fromSchoolId: schoolId,
          status: { in: ['PENDING', 'APPROVED'] },
          tac: { not: null },
          tacUsedAt: null,
          OR: [{ tacExpiresAt: null }, { tacExpiresAt: { gt: now } }],
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.financePolicy.findUnique({ where: { schoolId }, select: { transferClearanceMode: true } }),
    ]);
    if (admissionPolicy.transferPolicy === 'DISABLED') {
      throw new BadRequestException('Transfers are disabled for this school.');
    }
    if (!student) {
      throw new NotFoundException('Student not found or not enrolled in this school');
    }
    const latest = student.enrollments[0];
    if (latest?.isActive && latest.schoolId !== schoolId) {
      throw new ConflictException('This student is now at another school. That school issues their transfer code.');
    }
    // Not in school here any more: a leaving code, for a student who graduated or left
    const leaving = !latest?.isActive;
    if (leaving && !SCHOOL_LEAVER_REASONS.includes(latest?.endReason ?? 'OTHER')) {
      throw new BadRequestException(
        latest?.endReason === 'TRANSFERRED_OUT' ? 'This student has already moved to another school.' : 'A leaving code cannot be issued for this student.',
      );
    }

    // Parents get the code too (many pupils have no email), and the screen offers WhatsApp to them
    const guardians = student.guardians.map((g) => ({
      name: `${g.parent.firstName} ${g.parent.lastName}`.trim(),
      relationship: g.relationship,
      phone: g.parent.phone,
      email: g.parent.email,
    }));
    const sendCodeTo = (code: string, until: Date | null) => {
      if (!school) return;
      const recipients = new Set([student.user?.email, ...guardians.map((g) => g.email)].filter((e): e is string => !!e).map((e) => e.toLowerCase()));
      for (const email of recipients) {
        this.sendTacEmail(email, `${student.firstName} ${student.lastName}`, code, student.uid, school.name, until);
      }
    };

    if (existingTransfer?.tac) {
      const expiresAt = existingTransfer.tacExpiresAt;
      sendCodeTo(existingTransfer.tac, expiresAt);

      return {
        transferId: existingTransfer.id,
        tac: existingTransfer.tac,
        guardians,
        studentId: student.uid,
        studentName: `${student.firstName} ${student.lastName}`,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
        message: existingTransfer.kind === 'SCHOOL_CLOSURE'
          ? 'This transfer code does not expire'
          : 'Share this TAC with the receiving school',
      };
    }

    // Bursary gate — only when issuing a new code (an existing code already passed it).
    const financeGate = await this.checkFinanceGate(schoolId, dto.studentId, dto.financeOverrideReason, financePolicy);

    const expiryDays = leaving ? LEAVING_CODE_DAYS : (admissionPolicy.tacExpiryDays ?? 30);
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + expiryDays);

    // A fresh random code; the unique index catches the (astronomically rare) clash and we retry
    let tac = this.randomTac();
    const create = () => this.prisma.transfer.create({
      data: {
        studentId: dto.studentId,
        fromSchoolId: schoolId,
        toSchoolId: null,
        status: TransferStatus.PENDING,
        tac,
        tacGeneratedAt: new Date(),
        tacExpiresAt: expiresAt,
        reason: dto.reason,
        requestedBy: userId,
        financeSnapshot: financeGate.snapshot ? { ...financeGate.snapshot } : undefined,
        financeOverrideReason: financeGate.reason,
      },
    });
    let transfer;
    for (let attempt = 0; ; attempt++) {
      try {
        transfer = await create();
        break;
      } catch (e: any) {
        if (e?.code !== 'P2002' || attempt >= 4) throw e;
        tac = this.randomTac();
      }
    }

    // Older codes for this student that expired unused: close them so the list stays honest
    void this.prisma.transfer
      .updateMany({
        where: { studentId: dto.studentId, fromSchoolId: schoolId, status: 'PENDING', tacUsedAt: null, tacExpiresAt: { lte: now }, id: { not: transfer.id } },
        data: { status: TransferStatus.CANCELLED },
      })
      .catch(() => undefined);

    sendCodeTo(tac, expiresAt);

    try {
      const studentUserId = student.user?.id;
      if (studentUserId) {
        void this.notificationService.notifyUsers([studentUserId], {
          schoolId,
          role: 'STUDENT',
          type: 'TRANSFER_INITIATED',
          title: leaving ? 'Your leaving code is ready' : 'Transfer started',
          subtitle: leaving ? `From ${school?.name ?? 'your old school'}, valid for 12 months` : 'A transfer code was sent to your email',
          body: leaving
            ? 'Give it with your student number to your new school or university. It brings your records with you.'
            : 'Use the code from your email to complete the transfer. The code is not shown here.',
          link: leaving ? '/dashboard/student/leaving-code' : '/dashboard/student/applications',
          metadata: { transferId: transfer.id, expiresAt: expiresAt.toISOString() },
        });
      }
    } catch {
      // Transfer initiation must not depend on notification delivery.
    }

    return {
      transferId: transfer.id,
      tac: transfer.tac!,
      guardians,
      studentId: student.uid,
      studentName: `${student.firstName} ${student.lastName}`,
      expiresAt: expiresAt.toISOString(),
      leaving,
      message: 'Share this TAC with the receiving school',
    };
  }

  /**
   * The schools a student has left and can take a leaving code from: the latest school, when they are in no
   * school now and it graduated them or marked them left. Any live code is shown: it is theirs to give.
   */
  async getMyLeavingCodes(studentId: string) {
    const now = new Date();
    const latest = await this.prisma.enrollment.findFirst({
      where: { studentId },
      orderBy: [{ isActive: 'desc' }, { enrollmentDate: 'desc' }],
      select: {
        schoolId: true,
        isActive: true,
        endReason: true,
        endedAt: true,
        updatedAt: true,
        classLevel: true,
        school: { select: { name: true } },
        student: { select: { uid: true } },
      },
    });
    if (!latest || latest.isActive || !SELF_SERVE_REASONS.includes(latest.endReason)) return [];
    const code = await this.prisma.transfer.findFirst({
      where: {
        studentId,
        fromSchoolId: latest.schoolId,
        status: { in: ['PENDING', 'APPROVED'] },
        tacUsedAt: null,
        OR: [{ tacExpiresAt: null }, { tacExpiresAt: { gt: now } }],
      },
      orderBy: { createdAt: 'desc' },
      select: { tac: true, tacExpiresAt: true },
    });
    return [
      {
        schoolId: latest.schoolId,
        schoolName: latest.school.name,
        lastClass: latest.classLevel,
        studentNumber: latest.student?.uid ?? null,
        reason: latest.endReason ?? 'LEFT',
        leftOn: (latest.endedAt ?? latest.updatedAt).toISOString(),
        code: code?.tac ? { tac: code.tac, expiresAt: code.tacExpiresAt?.toISOString() ?? null } : null,
      },
    ];
  }

  /**
   * A student who graduated or left gets their own leaving code. Fees are checked the way the school set:
   * if anything stands in the way the student is sent back to the school, never shown amounts.
   * `fresh` withdraws a live code and issues a new one (a lost or shared code).
   */
  async issueMyLeavingCode(studentId: string, userId: string, schoolId: string, fresh = false) {
    const [mine] = (await this.getMyLeavingCodes(studentId)).filter((s) => s.schoolId === schoolId);
    if (!mine) throw new BadRequestException('You can get a leaving code only from the school you last left.');

    const askSchool = () =>
      new ConflictException({
        message: `Please contact ${mine.schoolName} to get your code.`,
        error: { code: 'ASK_SCHOOL' },
      });
    const [policy, financePolicy] = await Promise.all([
      this.schoolSettingsService.getAdmissionPolicy(schoolId),
      this.prisma.financePolicy.findUnique({ where: { schoolId }, select: { transferClearanceMode: true } }),
    ]);
    if (policy.transferPolicy === 'DISABLED') throw askSchool();

    if (mine.code && !fresh) {
      return this.generateTac(schoolId, userId, { studentId, reason: 'Leaving code requested by the student' });
    }
    if (mine.code && fresh) {
      await this.prisma.transfer.updateMany({
        where: { studentId, fromSchoolId: schoolId, tac: mine.code.tac, tacUsedAt: null },
        data: { status: TransferStatus.CANCELLED },
      });
    }
    // Only the school can decide to let a student go with fees unpaid (WARN needs a reason; BLOCK refuses)
    const mode = financePolicy?.transferClearanceMode ?? 'WARN';
    if (mode !== 'OFF') {
      const status = await this.financialClearance.getStatus(studentId, schoolId);
      if (!status.cleared) throw askSchool();
    }
    return this.generateTac(schoolId, userId, { studentId, reason: 'Leaving code requested by the student' });
  }

  /** The code email goes out after we answer: the admin never waits on the mail provider. */
  private sendTacEmail(email: string, name: string, tac: string, studentNumber: string, schoolName: string, expiresAt: Date | null) {
    void this.emailService
      .sendTransferInitiationEmail(email, name, tac, studentNumber, schoolName, expiresAt)
      .catch((error) => this.logger.error(`Transfer code email failed: ${error instanceof Error ? error.message : error}`));
  }

  /** The student a receiving school typed in: their student number, Schoolbud ID or internal id. */
  private matchesStudent(student: { id: string; uid: string; publicId: string | null }, typed: string) {
    const t = typed.trim().toLowerCase();
    return [student.id, student.uid, student.publicId].some((v) => !!v && v.toLowerCase() === t);
  }

  /**
   * Generate a unique TAC code
   * Format: TAC-{8 chars}-{4 chars}
   */
  private randomTac() {
    return `TAC-${randomBytes(4).toString('hex').toUpperCase()}-${randomBytes(2).toString('hex').toUpperCase()}`;
  }

  private async generateUniqueTac(): Promise<string> {
    let tac: string;
    let isUnique = false;
    let attempts = 0;
    const maxAttempts = 10;

    while (!isUnique && attempts < maxAttempts) {
      // Generate 8 random alphanumeric characters
      const part1 = randomBytes(4).toString('hex').toUpperCase().substring(0, 8);
      // Generate 4 random alphanumeric characters
      const part2 = randomBytes(2).toString('hex').toUpperCase().substring(0, 4);
      tac = `TAC-${part1}-${part2}`;

      // Check if TAC already exists
      const existing = await this.prisma.transfer.findUnique({
        where: { tac },
      });

      if (!existing) {
        isUnique = true;
      }
      attempts++;
    }

    if (!isUnique) {
      throw new BadRequestException('Failed to generate unique TAC. Please try again.');
    }

    return tac!;
  }

  /**
   * Issue never-expiring SCHOOL_CLOSURE TACs after deactivate.
   * Failures are logged; they must never block school deactivation.
   */
  async issueClosureTacsForSchool(schoolId: string): Promise<void> {
    const enrollments = await this.prisma.enrollment.findMany({
      where: { schoolId, isActive: true },
      include: {
        student: { include: { user: { select: { email: true, firstName: true } } } },
      },
    });

    for (const enrollment of enrollments) {
      try {
        await this.ensureClosureTac(enrollment.studentId, schoolId, enrollment);
      } catch (err: any) {
        this.logger.error(
          `Closure TAC failed for student ${enrollment.studentId}: ${err?.message || err}`,
        );
      }
    }
  }

  async ensureClosureTacForStudent(studentId: string, schoolId: string) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: { lifecycleStatus: true, isActive: true },
    });
    if (!school || (school.lifecycleStatus !== 'DEACTIVATED' && school.isActive)) {
      throw new BadRequestException('Closure transfer codes are only available after a school is deactivated.');
    }

    const enrollment = await this.prisma.enrollment.findFirst({
      where: { studentId, schoolId, isActive: true },
      include: {
        student: { include: { user: { select: { email: true, firstName: true } } } },
      },
    });
    if (!enrollment) {
      throw new NotFoundException('No active enrollment at this school.');
    }
    return this.ensureClosureTac(studentId, schoolId, enrollment);
  }

  private async ensureClosureTac(
    studentId: string,
    schoolId: string,
    enrollment: {
      id: string;
      student: { uid?: string; user: { email: string | null; firstName: string | null } | null } | null;
    },
  ) {
    const existing = await this.prisma.transfer.findFirst({
      where: {
        studentId,
        fromSchoolId: schoolId,
        kind: 'SCHOOL_CLOSURE',
        tacUsedAt: null,
        status: { in: ['PENDING', 'APPROVED'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (existing) {
      return {
        id: existing.id,
        tac: existing.tac,
        status: existing.status,
        kind: existing.kind,
        createdAt: existing.createdAt,
      };
    }

    const tac = await this.generateUniqueTac();
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: { name: true },
    });
    const transfer = await this.prisma.transfer.create({
      data: {
        studentId,
        fromSchoolId: schoolId,
        kind: 'SCHOOL_CLOSURE',
        tac,
        tacGeneratedAt: new Date(),
        tacExpiresAt: null,
        status: 'PENDING',
      },
    });

    const email = enrollment.student?.user?.email;
    if (email && school) {
      try {
        await this.emailService.sendTransferInitiationEmail(
          email,
          enrollment.student?.user?.firstName || 'Student',
          tac,
          enrollment.student?.uid ?? studentId,
          school.name,
          null,
        );
      } catch (err: any) {
        this.logger.warn(`Closure TAC email failed for ${email}: ${err?.message || err}`);
      }
    }

    return {
      id: transfer.id,
      tac: transfer.tac,
      status: transfer.status,
      kind: transfer.kind,
      createdAt: transfer.createdAt,
    };
  }

  /**
   * Validate TAC and initiate transfer
   */
  async initiateTransfer(schoolId: string, dto: InitiateTransferDto) {
    const [destPolicy, transfer] = await Promise.all([
      this.schoolSettingsService.getAdmissionPolicy(schoolId),
      this.prisma.transfer.findUnique({
        where: { tac: dto.tac.trim().toUpperCase() },
        include: {
          student: { select: { id: true, uid: true, publicId: true } },
          fromSchool: { select: { id: true, name: true } },
        },
      }),
    ]);
    if (destPolicy.transferPolicy === 'DISABLED') {
      throw new BadRequestException('This school is not accepting incoming transfers.');
    }

    if (!transfer) {
      throw new NotFoundException('Invalid TAC. Please verify the code and try again.');
    }

    // Validate TAC
    // Check if TAC has already been used (completed transfer)
    if (transfer.tacUsedAt) {
      throw new ConflictException(
        `This TAC has already been used by ${transfer.tacUsedBy ? 'another school' : 'a school'} on ${transfer.tacUsedAt.toISOString()}.`
      );
    }

    // Another school initiated but did not complete — release so this school can take over.
    if (transfer.toSchoolId && transfer.toSchoolId !== schoolId) {
      if (transfer.status === TransferStatus.COMPLETED) {
        throw new ConflictException(
          `This TAC has already been used by ${transfer.tacUsedBy ? 'another school' : 'a school'}.`
        );
      }
    }

    if (transfer.tacExpiresAt && transfer.tacExpiresAt < new Date()) {
      throw new BadRequestException(
        'This TAC has expired. Please request a new one from the source school.'
      );
    }

    if (!this.matchesStudent(transfer.student, dto.studentId)) {
      throw new BadRequestException('Student ID does not match the TAC.');
    }

    if (transfer.fromSchoolId === schoolId) {
      throw new BadRequestException('Cannot transfer within the same school.');
    }
    if (transfer.status === TransferStatus.CANCELLED) {
      throw new BadRequestException('This code was withdrawn by the school that issued it.');
    }
    const activeNow = await this.prisma.enrollment.findFirst({
      where: { studentId: transfer.studentId, isActive: true },
      select: { schoolId: true },
    });
    if (activeNow?.schoolId === schoolId) {
      throw new ConflictException('This student is already enrolled in your school.');
    }
    if (activeNow && activeNow.schoolId !== transfer.fromSchoolId) {
      throw new ConflictException('This student is now at another school. Ask that school for a transfer code.');
    }
    // A leaving code (graduate or leaver): their old class says nothing about the class here, so never auto-place
    const leaving = !activeNow;

    // Validate TAC and studentId exist
    if (!transfer.tac || !transfer.studentId) {
      throw new BadRequestException('Transfer TAC or student ID is missing');
    }

    // Get student data from source school
    const studentData = await this.getStudentDataByTac(transfer.tac, transfer.studentId);

    // Update transfer record - Set toSchoolId and status, but DON'T mark TAC as used yet
    // TAC will only be marked as used when transfer is successfully completed
    const updatedTransfer = await this.prisma.transfer.update({
      where: { id: transfer.id },
      data: {
        toSchoolId: schoolId,
        status: TransferStatus.APPROVED, // Auto-approve
        approvedAt: new Date(),
        // A fresh attempt: clear any earlier school's decline
        rejectedAt: null,
        rejectionReason: null,
        // Note: tacUsedAt and tacUsedBy are NOT set here - only set after successful completion
      },
    });

    if (destPolicy.transferPolicy === 'AUTO_ACCEPT' && !leaving) {
      // Same level name as at the old school, in this school's running year
      const classLevel = studentData.enrollment?.classLevel;
      if (classLevel) {
        await this.completeTransfer(schoolId, updatedTransfer.id, { targetClassLevel: classLevel });
        return {
          transferId: updatedTransfer.id,
          studentData,
          message: 'Transfer auto-accepted and completed',
        };
      }
      return {
        transferId: updatedTransfer.id,
        studentData,
        message: 'Transfer auto-accepted. Assign a class to complete enrollment.',
      };
    }

    return {
      transferId: updatedTransfer.id,
      studentData,
      message: 'Review student data and complete transfer',
    };
  }

  /** A transfer this school started but hasn't finished: the same preview as when the code was entered. */
  async getIncomingTransfer(schoolId: string, transferId: string) {
    const transfer = await this.prisma.transfer.findUnique({ where: { id: transferId } });
    if (!transfer || transfer.toSchoolId !== schoolId) throw new NotFoundException('Transfer not found');
    if (transfer.status !== TransferStatus.APPROVED || !transfer.tac) {
      throw new BadRequestException('This transfer is no longer waiting for you.');
    }
    const studentData = await this.getStudentDataByTac(transfer.tac, transfer.studentId);
    return { transferId: transfer.id, studentData, message: 'Review student data and complete transfer' };
  }

  /**
   * Get student data using TAC (cross-school access)
   * This bypasses normal school isolation
   */
  async getStudentDataByTac(tac: string, studentId: string) {
    // Validate TAC first
    const transfer = await this.prisma.transfer.findUnique({
      where: { tac },
      include: {
        fromSchool: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    if (!transfer) {
      throw new NotFoundException('Invalid TAC');
    }

    if (transfer.studentId !== studentId) {
      throw new BadRequestException('Student ID does not match TAC');
    }

    // Get student with ALL enrollments from source school (not just active)
    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: {
        user: {
          select: {
            email: true,
            phone: true,
          },
        },
        enrollments: {
          where: {
            schoolId: transfer.fromSchoolId,
          },
          orderBy: {
            enrollmentDate: 'desc',
          },
          include: {
            grades: {
              orderBy: [{ academicYear: 'desc' }, { term: 'desc' }, { createdAt: 'desc' }],
            },
          },
        },
      },
    });

    if (!student) {
      throw new NotFoundException('Student not found');
    }

    if (student.enrollments.length === 0) {
      throw new NotFoundException('Student has no enrollment in source school');
    }

    // Get active enrollment for backward compatibility
    const activeEnrollment = student.enrollments.find((e) => e.isActive) || student.enrollments[0];

    // Map all enrollments with their grades grouped by class level
    const enrollments = student.enrollments.map((enrollment) => ({
      id: enrollment.id,
      classLevel: enrollment.classLevel,
      academicYear: enrollment.academicYear,
      enrollmentDate: enrollment.enrollmentDate.toISOString(),
      isActive: enrollment.isActive,
      grades: enrollment.grades.map((grade) => {
        const score = grade.score.toNumber();
        const maxScore = grade.maxScore.toNumber();
        const percentage = maxScore > 0 ? (score / maxScore) * 100 : 0;
        return {
          id: grade.id,
          subject: grade.subject || 'N/A', // Ensure subject is never null
          gradeType: grade.gradeType,
          assessmentName: grade.assessmentName,
          sequence: grade.sequence,
          assessmentDate: grade.assessmentDate?.toISOString(),
          score,
          maxScore,
          grade: this.getLetterGrade(percentage),
          term: grade.term,
          academicYear: grade.academicYear,
          remarks: grade.remarks,
          signedAt: grade.signedAt?.toISOString(),
          createdAt: grade.createdAt.toISOString(),
        };
      }),
    }));

    // Extract healthInfo from JSON
    const healthInfo = (student.healthInfo as any) || {};

    return {
      student: {
        id: student.id,
        uid: student.uid,
        firstName: student.firstName,
        middleName: student.middleName,
        lastName: student.lastName,
        dateOfBirth: student.dateOfBirth.toISOString(),
        email: student.user?.email || undefined,
        phone: student.user?.phone || undefined,
        bloodGroup: healthInfo.bloodGroup || undefined,
        allergies: healthInfo.allergies || undefined,
        medications: healthInfo.medications || undefined,
        emergencyContact: healthInfo.emergencyContact || undefined,
        emergencyContactPhone: healthInfo.emergencyContactPhone || undefined,
        medicalNotes: healthInfo.medicalNotes || undefined,
      },
      enrollment: {
        id: activeEnrollment.id,
        classLevel: activeEnrollment.classLevel,
        academicYear: activeEnrollment.academicYear,
        enrollmentDate: activeEnrollment.enrollmentDate.toISOString(),
        isActive: activeEnrollment.isActive,
      },
      // Include all enrollments grouped by class level
      enrollments,
      // Keep backward compatibility - include grades from active enrollment
      grades: activeEnrollment.grades.map((grade) => {
        const score = grade.score.toNumber();
        const maxScore = grade.maxScore.toNumber();
        const percentage = maxScore > 0 ? (score / maxScore) * 100 : 0;
        return {
          id: grade.id,
          subject: grade.subject || 'N/A', // Ensure subject is never null
          gradeType: grade.gradeType,
          assessmentName: grade.assessmentName,
          sequence: grade.sequence,
          assessmentDate: grade.assessmentDate?.toISOString(),
          score,
          maxScore,
          grade: this.getLetterGrade(percentage),
          term: grade.term,
          academicYear: grade.academicYear,
          remarks: grade.remarks,
          signedAt: grade.signedAt?.toISOString(),
          createdAt: grade.createdAt.toISOString(),
        };
      }),
      fromSchool: {
        id: transfer.fromSchool.id,
        name: transfer.fromSchool.name,
      },
    };
  }

  /**
   * Complete transfer - migrate student data to destination school
   */
  async completeTransfer(schoolId: string, transferId: string, dto: CompleteTransferDto) {
    // Get transfer record
    const transfer = await this.prisma.transfer.findUnique({
      where: { id: transferId },
      include: {
        student: true,
        fromSchool: true,
        toSchool: true,
      },
    });

    if (!transfer) {
      throw new NotFoundException('Transfer not found');
    }
    // The receiving school needs room for one more student under its plan
    await assertRoomForStudents(this.prisma, schoolId);

    if (transfer.toSchoolId !== schoolId) {
      throw new ForbiddenException('You can only complete transfers to your school');
    }

    if (transfer.status === TransferStatus.COMPLETED) {
      throw new ConflictException('Transfer has already been completed');
    }

    if (transfer.status !== TransferStatus.APPROVED) {
      throw new BadRequestException('This transfer is no longer waiting to be completed.');
    }
    if (transfer.tacExpiresAt && transfer.tacExpiresAt < new Date()) {
      throw new BadRequestException('This transfer code has expired. Ask the previous school for a new one.');
    }

    // Get student data
    if (!transfer.tac || !transfer.studentId) {
      throw new BadRequestException('Transfer TAC or student ID is missing');
    }
    // One round: the student's record from the old school, the arm chosen, running terms, a teacher, and a duplicate check
    const [studentData, classArm, activeTerms, alreadyHere] = await Promise.all([
      this.getStudentDataByTac(transfer.tac, transfer.studentId),
      dto.classArmId
        ? this.prisma.classArm.findUnique({
            where: { id: dto.classArmId },
            select: {
              id: true,
              name: true,
              capacity: true,
              academicYear: true,
              classLevel: { select: { name: true, schoolId: true, type: true } },
            },
          })
        : null,
      this.prisma.term.findMany({
        where: { status: TermStatus.ACTIVE, academicSession: { schoolId, status: SessionStatus.ACTIVE } },
        orderBy: { number: 'desc' },
        select: { id: true, academicSession: { select: { schoolType: true, name: true } } },
      }),
      this.prisma.enrollment.findFirst({ where: { studentId: transfer.studentId, isActive: true }, select: { schoolId: true } }),
    ]);
    if (alreadyHere?.schoolId === schoolId) {
      throw new ConflictException('This student is already enrolled in your school.');
    }
    if (alreadyHere && alreadyHere.schoolId !== transfer.fromSchoolId) {
      throw new ConflictException('This student is now at another school. Ask that school for a transfer code.');
    }
    const student = transfer.student;

    // Handle ClassArm enrollment (for PRIMARY/SECONDARY schools using ClassArms)
    let enrollmentClassLevel = dto.targetClassLevel;
    let enrollmentClassArmId: string | null = null;
    let enrollmentClassId: string | null = null;
    let section: string | null = null;
    // The year: the arm's own, else what the admin gave, else the school's running session
    let academicYear =
      classArm?.academicYear || dto.academicYear || activeTerms[0]?.academicSession.name || '';

    if (dto.classArmId) {
      if (!classArm || classArm.classLevel.schoolId !== schoolId) {
        throw new BadRequestException(
          'ClassArm not found or does not belong to destination school'
        );
      }
      section = classArm.classLevel.type ?? null;

      // Validate capacity if set
      if (classArm.capacity !== null) {
        const currentEnrollments = await this.prisma.enrollment.count({
          where: {
            classArmId: classArm.id,
            isActive: true,
            academicYear,
          },
        });

        if (currentEnrollments >= classArm.capacity) {
          throw new BadRequestException(
            `ClassArm "${classArm.name}" is at full capacity (${classArm.capacity} students)`
          );
        }
      }

      enrollmentClassArmId = classArm.id;
      enrollmentClassLevel = classArm.classLevel.name; // Auto-populate from ClassArm's ClassLevel
    } else {
      // Fallback to Class (for schools without ClassArms or TERTIARY - backward compatibility)
      const targetClass = await this.prisma.class.findFirst({
        where: {
          schoolId,
          OR: [{ name: dto.targetClassLevel }, { classLevel: dto.targetClassLevel }],
          isActive: true,
        },
        select: { id: true, type: true },
      });

      if (targetClass) {
        enrollmentClassId = targetClass.id;
        section = targetClass.type ?? null;
      }
      // If no matching class found, enrollment will be created with just classLevel (backward compatibility)
    }
    if (!enrollmentClassLevel) {
      throw new BadRequestException('Choose the class this student joins.');
    }
    // The running term of the student's own section (a mixed school runs one per section)
    const activeTerm = section ? activeTerms.find((t) => t.academicSession.schoolType === section) : activeTerms[0];
    if (!dto.classArmId && !dto.academicYear && activeTerm) academicYear = activeTerm.academicSession.name;
    if (!academicYear) {
      throw new BadRequestException('Your school has no running academic year. Start one in School year first.');
    }

    const newEnrollment = await this.prisma.$transaction(async (tx) => {
      const enrollment = await tx.enrollment.create({
        data: {
          studentId: student.id,
          schoolId,
          classArmId: enrollmentClassArmId,
          classId: enrollmentClassId || dto.classId || null,
          classLevel: enrollmentClassLevel,
          academicYear,
          enrollmentDate: new Date(),
          isActive: true,
          termId: activeTerm?.id || null,
        },
      });

      // Old scores are NOT copied: they stay on the old enrollment as read-only history (the new
      // school reads them through the transfer; the student's transcript already spans schools).
      // Copying them credited another school's marks to a random teacher here and doubled transcripts.

      const hasHealthInfo =
        studentData.student.bloodGroup ||
        studentData.student.allergies ||
        studentData.student.medications ||
        studentData.student.emergencyContact ||
        studentData.student.emergencyContactPhone ||
        studentData.student.medicalNotes;

      if (hasHealthInfo) {
        const currentHealthInfo = (student.healthInfo as any) || {};
        const updatedHealthInfo = {
          ...currentHealthInfo,
          ...(studentData.student.bloodGroup && { bloodGroup: studentData.student.bloodGroup }),
          ...(studentData.student.allergies && { allergies: studentData.student.allergies }),
          ...(studentData.student.medications && { medications: studentData.student.medications }),
          ...(studentData.student.emergencyContact && { emergencyContact: studentData.student.emergencyContact }),
          ...(studentData.student.emergencyContactPhone && { emergencyContactPhone: studentData.student.emergencyContactPhone }),
          ...(studentData.student.medicalNotes && { medicalNotes: studentData.student.medicalNotes }),
        };
        await tx.student.update({
          where: { id: student.id },
          data: { healthInfo: updatedHealthInfo },
        });
      }

      // Leave the old school: every place they still held there
      await tx.enrollment.updateMany({
        where: { studentId: student.id, schoolId: transfer.fromSchoolId, isActive: true },
        data: { isActive: false, endedAt: new Date(), endReason: 'TRANSFERRED_OUT' },
      });

      // Only the waiting transfer can finish (stops two admins completing it twice)
      const finished = await tx.transfer.updateMany({
        where: { id: transferId, status: TransferStatus.APPROVED },
        data: {
          status: TransferStatus.COMPLETED,
          completedAt: new Date(),
          tacUsedAt: new Date(),
          tacUsedBy: schoolId,
        },
      });
      if (!finished.count) throw new ConflictException('Transfer has already been completed');

      return enrollment;
    });

    // Let the old school know where the student went
    void this.notificationService
      .notifySchoolAdmins(transfer.fromSchoolId, {
        type: 'TRANSFER_COMPLETED',
        title: 'Transfer completed',
        subtitle: `${student.firstName} ${student.lastName}`,
        body: `${student.firstName} ${student.lastName} has joined ${transfer.toSchool?.name ?? 'their new school'}.`,
        link: '/dashboard/school/applications?tab=outgoing',
        metadata: { transferId },
      })
      .catch(() => undefined);

    return {
      transferId,
      newEnrollmentId: newEnrollment.id,
      message: 'Transfer completed successfully',
    };
  }

  /**
   * Reject transfer
   */
  async rejectTransfer(schoolId: string, transferId: string, dto: RejectTransferDto) {
    const transfer = await this.prisma.transfer.findUnique({
      where: { id: transferId },
    });

    if (!transfer) {
      throw new NotFoundException('Transfer not found');
    }

    if (transfer.toSchoolId !== schoolId) {
      throw new ForbiddenException('You can only reject transfers to your school');
    }

    if (transfer.status === TransferStatus.COMPLETED) {
      throw new ConflictException('Cannot reject a completed transfer');
    }

    // Declining is this school's choice only: the code goes back to the student, who can take it
    // to another school. The reason stays on record for the school that issued the code.
    await this.prisma.transfer.update({
      where: { id: transferId },
      data: {
        status: TransferStatus.PENDING,
        toSchoolId: null,
        approvedAt: null,
        rejectedAt: transfer.kind === 'SCHOOL_CLOSURE' ? null : new Date(),
        rejectionReason: transfer.kind === 'SCHOOL_CLOSURE' ? null : dto.reason,
      },
    });

    return {
      message: 'Transfer declined. The student can still use this code at another school.',
    };
  }

  /**
   * Get historical grades for a completed transfer
   * This allows the source school to view grades from when the student was enrolled
   */
  async getTransferHistoricalGrades(schoolId: string, transferId: string) {
    // Get transfer record
    const transfer = await this.prisma.transfer.findUnique({
      where: { id: transferId },
      include: {
        student: true,
        fromSchool: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    if (!transfer) {
      throw new NotFoundException('Transfer not found');
    }

    // The school the student left, or the school they joined, may read the old records
    if (transfer.fromSchoolId !== schoolId && transfer.toSchoolId !== schoolId) {
      throw new ForbiddenException('You can only view records for transfers to or from your school');
    }

    // Only allow viewing grades for completed transfers
    if (transfer.status !== TransferStatus.COMPLETED) {
      throw new BadRequestException('Historical grades are only available for completed transfers');
    }

    // Get all enrollments the student had in this school (including inactive ones)
    const enrollments = await this.prisma.enrollment.findMany({
      where: {
        studentId: transfer.studentId,
        schoolId: transfer.fromSchoolId,
      },
      include: {
        grades: {
          orderBy: [{ academicYear: 'desc' }, { term: 'desc' }, { createdAt: 'desc' }],
        },
      },
      orderBy: {
        enrollmentDate: 'desc',
      },
    });

    // Map enrollments with grades
    const enrollmentsData = enrollments.map((enrollment) => ({
      id: enrollment.id,
      classLevel: enrollment.classLevel,
      academicYear: enrollment.academicYear,
      enrollmentDate: enrollment.enrollmentDate.toISOString(),
      isActive: enrollment.isActive,
      grades: enrollment.grades.map((grade) => {
        const score = grade.score.toNumber();
        const maxScore = grade.maxScore.toNumber();
        const percentage = maxScore > 0 ? (score / maxScore) * 100 : 0;
        return {
          id: grade.id,
          subject: grade.subject || 'N/A',
          gradeType: grade.gradeType,
          assessmentName: grade.assessmentName,
          sequence: grade.sequence,
          assessmentDate: grade.assessmentDate?.toISOString(),
          score,
          maxScore,
          grade: this.getLetterGrade(percentage),
          term: grade.term,
          academicYear: grade.academicYear,
          remarks: grade.remarks,
          signedAt: grade.signedAt?.toISOString(),
          createdAt: grade.createdAt.toISOString(),
        };
      }),
    }));

    return {
      student: {
        id: transfer.student.id,
        uid: transfer.student.uid,
        firstName: transfer.student.firstName,
        middleName: transfer.student.middleName,
        lastName: transfer.student.lastName,
      },
      enrollments: enrollmentsData,
      fromSchool: {
        id: transfer.fromSchool.id,
        name: transfer.fromSchool.name,
      },
      transfer: {
        id: transfer.id,
        status: transfer.status,
        completedAt: transfer.completedAt?.toISOString(),
      },
    };
  }

  /**
   * List outgoing transfers
   */
  async getOutgoingTransfers(
    schoolId: string,
    status?: TransferStatus,
    page = 1,
    limit = 20,
    schoolType?: string
  ) {
    const skip = (page - 1) * limit;
    void schoolType; // students who left have no active class here, so a section filter would hide them
    const where: any = { fromSchoolId: schoolId, ...(status ? { status } : {}) };

    const [transfers, total] = await Promise.all([
      this.prisma.transfer.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          student: {
            select: {
              id: true,
              uid: true,
              firstName: true,
              lastName: true,
              profileImage: true,
              enrollments: {
                where: { schoolId },
                orderBy: { enrollmentDate: 'desc' },
                take: 1,
                select: { classLevel: true, classArm: { select: { name: true } } },
              },
            },
          },
          toSchool: { select: { id: true, name: true } },
        },
      }),
      this.prisma.transfer.count({ where }),
    ]);

    return {
      transfers,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasNextPage: page * limit < total,
        hasPrevPage: page > 1,
      },
    };
  }

  /**
   * List incoming transfers
   */
  async getIncomingTransfers(
    schoolId: string,
    status?: TransferStatus,
    page = 1,
    limit = 20,
    schoolType?: string
  ) {
    const skip = (page - 1) * limit;
    void schoolType; // a waiting student has no class here yet, so there is no section to filter by

    const where: any = {
      toSchoolId: schoolId,
    };

    if (status) {
      where.status = status;
    }

    const [transfers, total] = await Promise.all([
      this.prisma.transfer.findMany({
        where,
        skip,
        take: limit,
        orderBy: { updatedAt: 'desc' },
        include: {
          student: {
            select: { id: true, uid: true, firstName: true, lastName: true, profileImage: true },
          },
          fromSchool: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      }),
      this.prisma.transfer.count({ where }),
    ]);

    // ADR-025: the receiving school never sees the sending school's finance gate data.
    const paginatedTransfers = transfers.map(({ financeSnapshot: _fs, financeOverrideReason: _fr, ...rest }) => rest);

    return {
      transfers: paginatedTransfers,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasNextPage: page * limit < total,
        hasPrevPage: page > 1,
      },
    };
  }

  /**
   * List recently accepted (completed) transfers to this school.
   * Used for the "Recently accepted students" section with full details:
   * target class, source school/class, and performance from previous school.
   */
  async getRecentlyAcceptedTransfers(schoolId: string, page = 1, limit = 20) {
    const skip = (page - 1) * limit;

    const [transfers, total] = await Promise.all([
      this.prisma.transfer.findMany({
        where: {
          toSchoolId: schoolId,
          status: TransferStatus.COMPLETED,
          completedAt: { not: null },
        },
        orderBy: { completedAt: 'desc' },
        skip,
        take: limit,
        include: {
          student: {
            select: {
              id: true,
              uid: true,
              firstName: true,
              middleName: true,
              lastName: true,
              dateOfBirth: true,
              profileImage: true,
              user: {
                select: {
                  email: true,
                  phone: true,
                },
              },
            },
          },
          fromSchool: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      }),
      this.prisma.transfer.count({
        where: {
          toSchoolId: schoolId,
          status: TransferStatus.COMPLETED,
          completedAt: { not: null },
        },
      }),
    ]);

    if (transfers.length === 0) {
      return {
        items: [],
        meta: {
          total: 0,
          page,
          limit,
          totalPages: 0,
          hasNextPage: false,
          hasPrevPage: false,
        },
      };
    }

    const studentIds = [...new Set(transfers.map((t) => t.studentId))];
    const fromSchoolIds = [...new Set(transfers.map((t) => t.fromSchoolId))];

    // Both sides at once: where they are now (with scores), and the class they left
    const [targetEnrollments, sourceEnrollments] = await Promise.all([
      this.prisma.enrollment.findMany({
      where: {
        studentId: { in: studentIds },
        schoolId,
        isActive: true,
      },
      include: {
        grades: {
          select: {
            score: true,
            maxScore: true,
          },
        },
        classArm: {
          select: { name: true },
        },
      },
      }),
      this.prisma.enrollment.findMany({
        where: {
          studentId: { in: studentIds },
          schoolId: { in: fromSchoolIds },
          isActive: false,
        },
        orderBy: { updatedAt: 'desc' },
        include: { grades: { select: { score: true, maxScore: true } } },
      }),
    ]);
    const targetByStudent = new Map<string, (typeof targetEnrollments)[0]>(
      targetEnrollments.map((e) => [e.studentId, e])
    );

    const sourceByStudentAndSchool = new Map<string, (typeof sourceEnrollments)[0]>();
    for (const e of sourceEnrollments) {
      const key = `${e.studentId}:${e.schoolId}`;
      if (!sourceByStudentAndSchool.has(key)) {
        sourceByStudentAndSchool.set(key, e);
      }
    }

    const items = transfers.map((transfer) => {
      const target = targetByStudent.get(transfer.studentId);
      const source = sourceByStudentAndSchool.get(
        `${transfer.studentId}:${transfer.fromSchoolId}`
      );

      let gradeCount = 0;
      let totalScore = 0;
      let totalMax = 0;
      // Performance at the previous school (scores are no longer copied over)
      const history = source?.grades?.length ? source.grades : target?.grades ?? [];
      if (history.length) {
        gradeCount = history.length;
        for (const g of history) {
          totalScore += g.score.toNumber();
          totalMax += g.maxScore.toNumber();
        }
      }
      const averagePercentage =
        totalMax > 0 ? Math.round((totalScore / totalMax) * 100) : null;

      return {
        id: transfer.id,
        completedAt: transfer.completedAt,
        student: {
          id: transfer.student.id,
          uid: transfer.student.uid,
          firstName: transfer.student.firstName,
          middleName: transfer.student.middleName,
          lastName: transfer.student.lastName,
          dateOfBirth: transfer.student.dateOfBirth,
          profileImage: transfer.student.profileImage,
          email: transfer.student.user?.email,
          phone: transfer.student.user?.phone,
        },
        fromSchool: transfer.fromSchool,
        targetEnrollment: target
          ? {
              id: target.id,
              classLevel: target.classLevel,
              academicYear: target.academicYear,
              classArmName: target.classArm?.name ?? null,
            }
          : null,
        sourceEnrollment: source
          ? {
              classLevel: source.classLevel,
              academicYear: source.academicYear,
            }
          : null,
        performanceSummary: {
          gradeCount,
          averagePercentage,
        },
      };
    });

    return {
      items,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasNextPage: page * limit < total,
        hasPrevPage: page > 1,
      },
    };
  }

  /**
   * Revoke TAC (if not used)
   */
  async revokeTac(schoolId: string, transferId: string) {
    // Get school info for email
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: { name: true },
    });

    const transfer = await this.prisma.transfer.findUnique({
      where: { id: transferId },
      include: {
        student: {
          include: {
            user: {
              select: {
                email: true,
              },
            },
          },
        },
      },
    });

    if (!transfer) {
      throw new NotFoundException('Transfer not found');
    }

    if (transfer.fromSchoolId !== schoolId) {
      throw new ForbiddenException('You can only revoke TACs from your school');
    }

    if (transfer.tacUsedAt) {
      throw new ConflictException('Cannot revoke a TAC that has already been used');
    }

    await this.prisma.transfer.update({
      where: { id: transferId },
      data: {
        tac: null,
        tacGeneratedAt: null,
        tacExpiresAt: null,
        status: TransferStatus.CANCELLED,
      },
    });

    // Send email to student if email exists
    const studentEmail = transfer.student?.user?.email;
    if (studentEmail && school) {
      try {
        await this.emailService.sendTransferRevocationEmail(
          studentEmail,
          `${transfer.student.firstName} ${transfer.student.lastName}`,
          school.name
        );
      } catch (error) {
        // Log error but don't fail the request
        this.logger.error(
          'Failed to send transfer revocation email:',
          error instanceof Error ? error.stack : error
        );
      }
    } else if (!studentEmail) {
      console.warn(
        `Student ${transfer.studentId} does not have an email address. Cannot send revocation notification.`
      );
    }

    return {
      message: 'TAC revoked successfully',
    };
  }
}
