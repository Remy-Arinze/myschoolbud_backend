import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ConflictException,
  Logger,
  Optional,
} from '@nestjs/common';
import { assertRoomForNewTerm } from '../subscriptions/plan-access';
import { PrismaService } from '../database/prisma.service';
import { EmailService } from '../email/email.service';
import { SchoolRepository } from '../schools/domain/repositories/school.repository';
import {
  InitializeSessionDto,
  CreateTermDto,
  MigrateStudentsDto,
  UpdateTermDatesDto,
  UpdateSessionDatesDto,
  RecalibrateTermsMode,
  SessionType,
  TermDateDto,
} from './dto/initialize-session.dto';
import { SchoolValidatorService } from '../schools/shared/school-validator.service';
import { AcademicSessionDto, TermDto, ActiveSessionDto } from './dto/session.dto';
import { Prisma, SessionStatus, TermStatus } from '@prisma/client';

/** Student moves worked out ahead of a session or term start, applied in one transaction. */
type MigrationPlan = {
  creates: Array<Omit<Prisma.EnrollmentCreateManyInput, 'termId'>>;
  deactivateIds: string[];
  /** Students leaving from the top level: their closed enrollments are recorded as graduated */
  graduates?: string[];
  promotedStudents: Array<{ email: string; name: string; previousClass: string; newClass: string }>;
  count: number;
  /** Where each student goes (promotion only), for the review screen. */
  moves: Array<{
    studentId: string;
    name: string;
    fromLevelId: string;
    fromLevel: string;
    fromLevelOrder: number;
    fromArm: string | null;
    toLevel: string | null;
    toArm: string | null;
    held: boolean;
  }>;
};
import { Cron, CronExpression } from '@nestjs/schedule';
import { NotificationService } from '../notification/notification.service';
import { NotificationInboxService } from '../notification/notification-inbox.service';
import {
  buildHalfTermRange,
  getTeachingWeekInfo,
  DEFAULT_WORKING_DAYS,
  type WorkingDay,
} from '../common/utils/instructional-day.util';
import {
  getTermPhase,
  isExamScheduleActive,
  isLessonScheduleActive,
} from '../common/utils/term-phase.util';
import { buildNigerianHolidayEvents } from '../common/utils/nigerian-holidays.util';
import { EventType } from '@prisma/client';
import { SchoolSettingsService } from '../school-settings/school-settings.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CALENDAR_CHANGED_EVENT, type CalendarChanged } from '../common/events/calendar-changed';

const DEFAULT_WORKING_DAYS_FOR_TERM = DEFAULT_WORKING_DAYS as WorkingDay[];
const SESSION_START_GRACE_DAYS = 7;
/**
 * Service for managing academic sessions and terms
 * Handles the "Start Term" wizard and student migration logic
 */
@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly schoolRepository: SchoolRepository,
    private readonly emailService: EmailService,
    private readonly schoolValidator: SchoolValidatorService,
    private readonly notificationService: NotificationService,
    private readonly notificationInbox: NotificationInboxService,
    private readonly schoolSettingsService: SchoolSettingsService,
    @Optional() private readonly events?: EventEmitter2,
  ) { }

  /**
   * Find the active session for a school type, including legacy sessions with null schoolType.
   */
  private async findActiveSessionForSchoolType(
    schoolId: string,
    schoolType?: string | null,
  ) {
    const normalizedType = schoolType ?? null;

    const session = await this.prisma.academicSession.findFirst({
      where: {
        schoolId,
        status: SessionStatus.ACTIVE,
        schoolType: normalizedType,
      },
    });

    if (session) {
      return session;
    }

    // Sessions closed between terms by the old rule: the latest one still has terms to come.
    const midYear = await this.prisma.academicSession.findFirst({
      where: { schoolId, schoolType: normalizedType },
      orderBy: { startDate: 'desc' },
      include: { terms: { where: { status: TermStatus.DRAFT }, select: { id: true }, take: 1 } },
    });
    if (midYear && midYear.status === SessionStatus.COMPLETED && midYear.terms.length > 0) {
      return this.prisma.academicSession.update({
        where: { id: midYear.id },
        data: { status: SessionStatus.ACTIVE },
      });
    }

    if (!normalizedType) {
      return null;
    }

    // Legacy: sessions created before per-type scoping used null schoolType
    return this.prisma.academicSession.findFirst({
      where: {
        schoolId,
        status: SessionStatus.ACTIVE,
        schoolType: null,
      },
    });
  }

  /**
   * Mark a session COMPLETED when no terms remain ACTIVE (e.g. admin ended the last term).
   */
  private async completeSessionIfNoActiveTerms(
    sessionId: string,
    opts: { ignoreUpcoming?: boolean } = {},
  ): Promise<boolean> {
    // A session is over when no term is running and, unless a new year is being started on purpose,
    // no term is still to come. The holiday between terms is part of the session.
    const statuses = opts.ignoreUpcoming ? [TermStatus.ACTIVE] : [TermStatus.ACTIVE, TermStatus.DRAFT];
    const openTermCount = await this.prisma.term.count({
      where: {
        academicSessionId: sessionId,
        status: { in: statuses },
      },
    });

    if (openTermCount > 0) {
      return false;
    }

    await this.prisma.academicSession.update({
      where: { id: sessionId },
      data: { status: SessionStatus.COMPLETED },
    });

    return true;
  }

  /**
   * Create a term for an academic session
   */
  async createTerm(schoolId: string, sessionId: string, dto: CreateTermDto): Promise<TermDto> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }
    await this.schoolValidator.validateSchoolActive(school.id);

    const session = await this.prisma.academicSession.findFirst({
      where: {
        id: sessionId,
        schoolId: school.id,
      },
    });

    if (!session) {
      throw new NotFoundException('Academic session not found');
    }

    const termNumber = parseInt(dto.number);
    if (termNumber < 1 || termNumber > 3) {
      throw new BadRequestException('Term number must be between 1 and 3');
    }

    // Check if term number already exists
    const existingTerm = await this.prisma.term.findFirst({
      where: {
        academicSessionId: sessionId,
        number: termNumber,
      },
    });

    if (existingTerm) {
      throw new ConflictException(`Term ${termNumber} already exists for this session`);
    }

    const startDate = new Date(dto.startDate);
    const endDate = new Date(dto.endDate);

    // Validate dates are within session dates
    if (startDate < session.startDate || endDate > session.endDate) {
      throw new BadRequestException('Term dates must be within session dates');
    }
    if (startDate >= endDate) {
      throw new BadRequestException('Start date must be before end date');
    }
    await this.assertTermOrder(sessionId, termNumber, startDate, endDate);

    const term = await this.prisma.term.create({
      data: {
        name: dto.name,
        number: termNumber,
        startDate: startDate,
        endDate: endDate,
        halfTermStart: dto.halfTermStart ? new Date(dto.halfTermStart) : null,
        halfTermEnd: dto.halfTermEnd ? new Date(dto.halfTermEnd) : null,
        midtermStart: dto.midtermStart ? new Date(dto.midtermStart) : null,
        midtermEnd: dto.midtermEnd ? new Date(dto.midtermEnd) : null,
        examStart: dto.examStart ? new Date(dto.examStart) : null,
        examEnd: dto.examEnd ? new Date(dto.examEnd) : null,
        status: TermStatus.DRAFT,
        academicSessionId: sessionId,
      } as any,
    });

    return this.toTermDto(term, session.schoolId);
  }

  /**
   * Get active session and term for a school (optionally filtered by school type)
   */
  async getActiveSession(schoolId: string, schoolType?: string): Promise<ActiveSessionDto> {
    // Every dashboard page asks for this, so it is one round of parallel queries: the active
    // session with its current term (joined), and the settings the DTOs need (school-level only).
    const activeTerm = {
      terms: { where: { status: TermStatus.ACTIVE }, orderBy: { number: 'desc' as const }, take: 1 },
    };
    const [direct, mapOptions] = await Promise.all([
      this.prisma.academicSession.findFirst({
        where: { schoolId, status: SessionStatus.ACTIVE, schoolType: schoolType ?? null },
        include: activeTerm,
      }),
      this.getTermMapOptions(schoolId),
    ]);

    let sessionWithTerms = direct;
    if (!sessionWithTerms) {
      // Rare paths (mid-year sessions closed by the old rule, legacy untyped sessions).
      const school = await this.schoolRepository.findById(schoolId);
      if (!school) throw new BadRequestException('School not found');
      const session = await this.findActiveSessionForSchoolType(school.id, schoolType);
      sessionWithTerms = session
        ? await this.prisma.academicSession.findUnique({ where: { id: session.id }, include: activeTerm })
        : null;
    }

    if (!sessionWithTerms) {
      return { session: undefined, term: undefined };
    }

    const due = sessionWithTerms.terms[0] as any;
    if (due?.endingAt && due.endingAt <= new Date()) {
      await this.finalizeDueEndings(schoolId);
      return this.getActiveSession(schoolId, schoolType);
    }

    return {
      session: this.mapToSessionDto(sessionWithTerms, mapOptions),
      term: sessionWithTerms.terms.length > 0 ? this.mapToTermDto(sessionWithTerms.terms[0], mapOptions) : undefined,
    };
  }

  /**
   * Start a new term (the core "Start Term" wizard logic)
   * Supports school-type-specific sessions (PRIMARY, SECONDARY, TERTIARY)
   */
  async startNewTerm(
    schoolId: string,
    dto: InitializeSessionDto & { termId?: string }
  ): Promise<{
    session: AcademicSessionDto;
    term: TermDto;
    migratedCount: number;
  }> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }
    await this.schoolValidator.validateSchoolActive(school.id);
    // A Free school with more people than Free covers keeps running, but can't move into a new term unpaid
    await assertRoomForNewTerm(this.prisma, school.id);

    let session: any;
    let term: any;
    const schoolType = dto.schoolType || null;
    const isTertiary = schoolType === 'TERTIARY';

    if (dto.type === SessionType.NEW_SESSION) {
      const activeSession = await this.findActiveSessionForSchoolType(
        school.id,
        schoolType,
      );

      if (activeSession) {
        const completedStaleSession = await this.completeSessionIfNoActiveTerms(
          activeSession.id,
          { ignoreUpcoming: true },
        );

        if (!completedStaleSession) {
          throw new ConflictException(
            `Cannot start a new session while ${activeSession.name} is active for ${schoolType || 'this school'}. Please end the current session first.`
          );
        }
      }

      // Validate session duration (must be at least 10 months)
      const startDate = new Date(dto.startDate);
      const endDate = new Date(dto.endDate);
      const monthsDiff =
        (endDate.getFullYear() - startDate.getFullYear()) * 12 +
        (endDate.getMonth() - startDate.getMonth());
      const daysDiff = Math.floor(
        (endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)
      );

      if (monthsDiff < 10 || daysDiff < 300) {
        throw new BadRequestException(
          'An academic session must span at least 10 months (approximately one year). Please select appropriate start and end dates.'
        );
      }

      if (monthsDiff > 12 || daysDiff > 370) {
        throw new BadRequestException(
          'An academic session cannot exceed 12 months.'
        );
      }

      // Session names are unique per school type — use a new year label for each session
      const existingSession = await this.prisma.academicSession.findFirst({
        where: {
          schoolId: school.id,
          name: dto.name,
          schoolType: schoolType,
        },
      });

      if (existingSession) {
        throw new ConflictException(
          `A session named "${dto.name}" already exists for ${schoolType || 'this school'}. Each academic year needs a unique session name (e.g. 2026/2027). Use session date editing to fix mistakes in the current session.`
        );
      }

      // Determine which term to activate (defaults to 1 for backward compat)
      const startingTermNumber = dto.startingTermNumber || 1;

      // Create terms/semesters based on school type
      // TERTIARY: 2 semesters, PRIMARY/SECONDARY: 3 terms
      const termCount = isTertiary ? 2 : 3;
      const termLabel = isTertiary ? 'Semester' : 'Term';

      // Validate startingTermNumber range
      if (startingTermNumber > termCount) {
        throw new BadRequestException(
          `Starting ${termLabel.toLowerCase()} number cannot exceed ${termCount} for ${isTertiary ? 'tertiary' : 'primary/secondary'} schools.`
        );
      }

      // Build the date ranges for each term – either from custom termDates or auto-calculated
      const termRanges = this.buildTermDateRanges(
        startDate,
        endDate,
        termCount,
        dto.termDates,
      );

      // Where students are now: the section's latest term, found before the new session exists
      // (otherwise a session started at 2nd term would find its own, empty, 1st term).
      const previousTerm = await this.findLatestTermForSection(school.id, schoolType);

      // Work out every student move first (reads only), so the writes below are a handful of
      // batched statements that either all happen or none do.
      // Students repeating a class this year (promotion only)
      const holdBack = new Set<string>(
        Array.isArray((dto as any).holdBack)
          ? (dto as any).holdBack.filter((id: unknown): id is string => typeof id === 'string').slice(0, 5000)
          : [],
      );

      // Give the new year its class arms before anyone is placed in them (idempotent)
      await this.rollArmsForward(school.id, schoolType, dto.name);
      // The year being closed: its teaching assignments are copied onto the new arms below
      const closingSessions = await this.prisma.academicSession.findMany({
        where: { schoolId: school.id, status: SessionStatus.ACTIVE, schoolType },
        select: { id: true },
      });

      const migration = dto.carryOver
        ? await this.planCarryOver(school.id, previousTerm?.id, null, schoolType)
        : await this.planPromotion(school.id, previousTerm?.id, schoolType, dto.name, { holdBack });

      const created = await this.prisma.$transaction(
        async (tx) => {
          const newSession = await tx.academicSession.create({
            data: {
              name: dto.name,
              startDate: startDate,
              endDate: endDate,
              status: SessionStatus.ACTIVE,
              schoolId: school.id,
              schoolType: schoolType,
            },
          });

          // Deactivate previous session for the same school type
          await tx.academicSession.updateMany({
            where: {
              schoolId: school.id,
              status: SessionStatus.ACTIVE,
              schoolType: schoolType,
              id: { not: newSession.id },
            },
            data: { status: SessionStatus.COMPLETED },
          });

          await this.carryTeachingForward(tx, school.id, schoolType, dto.name, newSession.id, closingSessions.map((x) => x.id));

          // Create all terms, activate the starting term
          let startingTerm: any = null;
          for (const range of termRanges) {
            const isStartingTerm = range.number === startingTermNumber;
            const ordinal = range.number === 1 ? '1st' : range.number === 2 ? '2nd' : '3rd';
            const createdTerm = await tx.term.create({
              data: {
                name: `${ordinal} ${termLabel}`,
                number: range.number,
                startDate: range.startDate,
                endDate: range.endDate,
                status: isStartingTerm
                  ? TermStatus.ACTIVE
                  : range.number < startingTermNumber
                    ? TermStatus.COMPLETED
                    : TermStatus.DRAFT,
                academicSessionId: newSession.id,
              },
            });
            if (isStartingTerm) startingTerm = createdTerm;
          }

          // Deactivate previous terms for the same school type
          await tx.term.updateMany({
            where: {
              academicSession: { schoolId: school.id, schoolType: schoolType },
              status: TermStatus.ACTIVE,
              id: { not: startingTerm.id },
            },
            data: { status: TermStatus.COMPLETED, endingAt: null } as any,
          });

          await this.applyMigration(tx, migration, startingTerm.id);
          // Last year's timetable, moved onto this year's arms: a starting point the school edits,
          // never an empty grid on the first day.
          if (previousTerm) {
            const armMap = await this.armsCarriedInto(tx, school.id, schoolType, dto.name);
            await this.cloneTimetables(previousTerm.id, startingTerm.id, tx, armMap);
          }
          return { session: newSession, term: startingTerm };
        },
        { timeout: 60_000 },
      );
      session = created.session;
      term = created.term;
      const migratedCount = migration.count;

      // Seed Nigerian public holidays onto the school calendar for this session window
      await this.seedNigerianHolidaysForSession(school.id, startDate, endDate, schoolType);

      // Send session start notifications to all school members (in background)
      this.sendSessionTermNotifications(
        school.id,
        school.name,
        session.name,
        term.name,
        new Date(dto.startDate),
        new Date(dto.endDate),
        true, // isNewSession
        schoolType
      );

      // Send promotion emails to promoted students (in background)
      if (migration.promotedStudents.length > 0) {
        this.sendPromotionEmails(migration.promotedStudents, session.name, school.name, school.id);
      }

      return {
        session: await this.toSessionDto(session),
        term: await this.toTermDto(term, school.id),
        migratedCount,
      };
    } else {
      // NEW_TERM - start a term of an existing session
      if (!dto.termId) {
        throw new BadRequestException('termId is required for NEW_TERM type');
      }

      const existingTerm = await this.prisma.term.findUnique({
        where: { id: dto.termId },
        include: { academicSession: true },
      });

      if (!existingTerm || existingTerm.academicSession.schoolId !== school.id) {
        throw new NotFoundException('Term not found');
      }

      const parentSession = existingTerm.academicSession;
      const sessionSchoolType = parentSession.schoolType || null;

      // The term runs on the dates the admin confirmed in the wizard (planned dates by default).
      const termStart = dto.startDate ? new Date(dto.startDate) : existingTerm.startDate;
      const termEnd = dto.endDate ? new Date(dto.endDate) : existingTerm.endDate;
      const day = (d: Date) => d.toISOString().slice(0, 10);
      if (!(termStart < termEnd)) {
        throw new BadRequestException(`${existingTerm.name} must end after it starts.`);
      }
      if (day(termStart) < day(parentSession.startDate) || day(termEnd) > day(parentSession.endDate)) {
        throw new BadRequestException(
          `${existingTerm.name} must fall within ${parentSession.name} (${day(parentSession.startDate)} to ${day(parentSession.endDate)}).`,
        );
      }

      // The term students and the timetable come from: the section's latest term before this one,
      // whether it is still active or was ended first (the wizard asks admins to end it first).
      const previousTerm = await this.findLatestTermForSection(school.id, sessionSchoolType, {
        excludeId: existingTerm.id,
        startsBefore: existingTerm.startDate,
      });

      const migration = await this.planCarryOver(school.id, previousTerm?.id, existingTerm.id, sessionSchoolType);

      term = await this.prisma.$transaction(
        async (tx) => {
          const activated = await tx.term.update({
            where: { id: existingTerm.id },
            data: { status: TermStatus.ACTIVE, startDate: termStart, endDate: termEnd },
          });

          // Close whichever term was still running in this section
          await tx.term.updateMany({
            where: {
              academicSession: { schoolId: school.id, schoolType: sessionSchoolType },
              status: TermStatus.ACTIVE,
              id: { not: existingTerm.id },
            },
            data: { status: TermStatus.COMPLETED, endingAt: null } as any,
          });

          if (parentSession.status !== SessionStatus.ACTIVE) {
            await tx.academicSession.update({
              where: { id: parentSession.id },
              data: { status: SessionStatus.ACTIVE },
            });
          }

          if (previousTerm) {
            await this.cloneTimetables(previousTerm.id, existingTerm.id, tx);
          }
          await this.applyMigration(tx, migration, existingTerm.id);
          return activated;
        },
        { timeout: 60_000 },
      );
      session = { ...parentSession, status: SessionStatus.ACTIVE };

      // Send term start notifications to all school members (in background)
      this.sendSessionTermNotifications(
        school.id,
        school.name,
        session?.name || '',
        term.name,
        term.startDate,
        term.endDate,
        false, // isNewSession = false (this is a new term)
        sessionSchoolType
      );

      return {
        session: await this.toSessionDto(session),
        term: await this.toTermDto(term, school.id),
        migratedCount: migration.count,
      };
    }
  }

  /**
   * The section's most recent term that has run (active or completed).
   */
  private async findLatestTermForSection(
    schoolId: string,
    schoolType: string | null,
    opts: { excludeId?: string; startsBefore?: Date } = {},
  ) {
    return this.prisma.term.findFirst({
      where: {
        academicSession: { schoolId, schoolType: schoolType || null },
        status: { in: [TermStatus.ACTIVE, TermStatus.COMPLETED] },
        ...(opts.excludeId ? { id: { not: opts.excludeId } } : {}),
        ...(opts.startsBefore ? { startDate: { lt: opts.startsBefore } } : {}),
      },
      orderBy: [{ academicSession: { startDate: 'desc' } }, { number: 'desc' }],
    });
  }

  /** Writes a planned student move inside a transaction: two statements, however many students. */
  private async applyMigration(tx: Prisma.TransactionClient, plan: MigrationPlan, termId: string) {
    if (plan.creates.length > 0) {
      await tx.enrollment.createMany({ data: plan.creates.map((c) => ({ ...c, termId })) });
    }
    if (plan.deactivateIds.length > 0) {
      await tx.enrollment.updateMany({
        where: { id: { in: plan.deactivateIds } },
        data: { isActive: false },
      });
    }
    if (plan.graduates?.length) {
      await tx.enrollment.updateMany({
        where: { id: { in: plan.deactivateIds }, studentId: { in: plan.graduates } },
        data: { endedAt: new Date(), endReason: 'GRADUATED' },
      });
    }
  }

  /** Last year's arm id -> this year's arm with the same name in the same class level. */
  private async armsCarriedInto(
    tx: Prisma.TransactionClient,
    schoolId: string,
    schoolType: string | null,
    targetAcademicYear: string,
  ): Promise<Map<string, string>> {
    const rows = await tx.$queryRaw<{ old_id: string; new_id: string }[]>`
      SELECT old.id AS old_id, nw.id AS new_id
      FROM "ClassArm" old
      JOIN "ClassLevel" cl ON cl.id = old."classLevelId" AND cl."schoolId" = ${schoolId}
       AND (${schoolType}::text IS NULL OR cl.type = ${schoolType}::text)
      JOIN "ClassArm" nw ON nw."classLevelId" = old."classLevelId" AND lower(nw.name) = lower(old.name)
       AND nw."academicYear" = ${targetAcademicYear} AND nw.id <> old.id AND nw."isActive"
      WHERE old."academicYear" < ${targetAcademicYear}`;
    return new Map((rows ?? []).map((r) => [r.old_id, r.new_id]));
  }

  /**
   * Clone timetables from one term to another. With an arm map (a new year), lessons move onto the
   * new year's arms and lessons of arms with no successor are left behind.
   */
  private async cloneTimetables(
    fromTermId: string,
    toTermId: string,
    db: Prisma.TransactionClient = this.prisma,
    armMap?: Map<string, string>,
  ): Promise<number> {
    const [existingPeriods, alreadyThere] = await Promise.all([
      db.timetablePeriod.findMany({ where: { termId: fromTermId } }),
      db.timetablePeriod.findMany({
        where: { termId: toTermId },
        select: { classId: true, classArmId: true, dayOfWeek: true, startTime: true },
      }),
    ]);

    const slot = (p: { classId: string | null; classArmId: string | null; dayOfWeek: any; startTime: string }) =>
      `${p.classId ?? ''}|${p.classArmId ?? ''}|${p.dayOfWeek}|${p.startTime}`;
    const taken = new Set(alreadyThere.map(slot));

    const data = existingPeriods
      .filter((p) => !armMap || !p.classArmId || armMap.has(p.classArmId))
      .map((p) => (armMap && p.classArmId ? { ...p, classArmId: armMap.get(p.classArmId)! } : p))
      .filter((p) => {
        const key = slot(p);
        if (taken.has(key)) return false;
        taken.add(key);
        return true;
      })
      .map((period) => ({
        dayOfWeek: period.dayOfWeek,
        startTime: period.startTime,
        endTime: period.endTime,
        type: period.type,
        subjectId: period.subjectId,
        courseId: period.courseId,
        teacherId: period.teacherId,
        roomId: period.roomId,
        classId: period.classId,
        classArmId: period.classArmId,
        optionBlockId: period.optionBlockId,
        termId: toTermId,
      }));

    if (data.length > 0) {
      await db.timetablePeriod.createMany({ data });
    }
    return data.length;
  }

  /**
   * Migrate students (promote or carry over)
   */
  async migrateStudents(
    schoolId: string,
    dto: MigrateStudentsDto
  ): Promise<{ migratedCount: number }> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    const term = await this.prisma.term.findUnique({
      where: { id: dto.termId },
      include: { academicSession: true },
    });

    if (!term || term.academicSession.schoolId !== school.id) {
      throw new NotFoundException('Term not found');
    }

    if (dto.carryOver) {
      // Find previous term
      const previousTerm = await this.prisma.term.findFirst({
        where: {
          academicSessionId: term.academicSessionId,
          number: { lt: term.number },
        },
        orderBy: {
          number: 'desc',
        },
      });

      if (!previousTerm) {
        throw new BadRequestException('No previous term found for carry over');
      }

      const migratedCount = await this.carryOverStudents(school.id, term.id, previousTerm.id);
      return { migratedCount };
    } else {
      const migratedCount = await this.promoteStudents(school.id, term.id);
      return { migratedCount };
    }
  }

  /**
   * Ensure ClassLevels have nextLevelId set up for promotion
   * This fixes existing ClassLevels that were created without the progression chain
   */
  private async ensureClassLevelProgression(
    schoolId: string,
    schoolType?: string | null
  ): Promise<void> {
    // Get all class levels for this school type, ordered by level
    const classLevels = await this.prisma.classLevel.findMany({
      where: {
        schoolId,
        type: schoolType || undefined,
      },
      orderBy: {
        level: 'asc',
      },
    });

    // Check if any levels need nextLevelId set
    const needsUpdate = classLevels.some(
      (level, index) => index < classLevels.length - 1 && !level.nextLevelId
    );

    if (needsUpdate) {
      console.log(`Setting up nextLevelId chain for ${classLevels.length} class levels...`);
      // Set up the chain
      for (let i = 0; i < classLevels.length - 1; i++) {
        if (!classLevels[i].nextLevelId) {
          await this.prisma.classLevel.update({
            where: { id: classLevels[i].id },
            data: { nextLevelId: classLevels[i + 1].id },
          });
        }
      }
    }
  }

  /**
   * Promotion Logic: Move students from currentLevel to nextLevel
   * JSS1 -> JSS2, SS3 -> ALUMNI
   * Handles both:
   * - Enrollments with classArm linked (proper setup)
   * - Enrollments with only classLevel string (legacy/simple setup)
   */
  private async promoteStudents(
    schoolId: string,
    termId: string,
    schoolType?: string | null
  ): Promise<number> {
    // Ensure ClassLevel progression is set up
    await this.ensureClassLevelProgression(schoolId, schoolType);

    // Get the previous active term for this school type (could be from previous session)
    const previousTerm = await this.prisma.term.findFirst({
      where: {
        academicSession: {
          schoolId: schoolId,
          schoolType: schoolType || null,
        },
        id: { not: termId },
        status: { in: [TermStatus.ACTIVE, TermStatus.COMPLETED] },
      },
      orderBy: [{ academicSession: { startDate: 'desc' } }, { number: 'desc' }],
    });

    // Get all active enrollments - either from previous term OR enrollments without termId
    // Don't filter by class.type since classId might be null
    const previousEnrollments = await this.prisma.enrollment.findMany({
      where: {
        schoolId: schoolId,
        isActive: true,
        // Either has the previous term's ID, or has no termId (legacy enrollment)
        OR: [...(previousTerm ? [{ termId: previousTerm.id }] : []), { termId: null }],
      },
      include: {
        classArm: {
          include: {
            classLevel: true,
          },
        },
        class: true,
      },
    });

    // If schoolType is specified, filter enrollments by class type (if class exists) or by classLevel name pattern
    const filteredEnrollments = schoolType
      ? previousEnrollments.filter((e) => {
        // If class is linked, check its type
        if (e.class?.type) {
          return e.class.type === schoolType;
        }
        // Otherwise, try to infer from classLevel string
        // PRIMARY: Class 1-6, Primary 1-6
        // SECONDARY: JSS1-3, SS1-3
        // TERTIARY: 100L-500L
        const level = e.classLevel?.toUpperCase() || '';
        if (schoolType === 'PRIMARY') {
          return level.includes('CLASS') || level.includes('PRIMARY') || /^P[1-6]$/i.test(level);
        }
        if (schoolType === 'SECONDARY') {
          return level.includes('JSS') || level.includes('SS') || level.includes('SECONDARY');
        }
        if (schoolType === 'TERTIARY') {
          return /\d+L/.test(level) || level.includes('LEVEL');
        }
        return true; // Include if can't determine
      })
      : previousEnrollments;

    let promotedCount = 0;

    for (const enrollment of filteredEnrollments) {
      // Try to get current level from classArm first, then fall back to looking up by name
      let currentLevel: any = null;

      if (enrollment.classArm?.classLevel) {
        currentLevel = enrollment.classArm.classLevel;
      } else if (enrollment.classLevel) {
        // Look up ClassLevel by name for this school
        currentLevel = await this.prisma.classLevel.findFirst({
          where: {
            schoolId: schoolId,
            OR: [{ name: enrollment.classLevel }, { code: enrollment.classLevel }],
          },
        });
      }

      if (!currentLevel) {
        // Can't determine current level, skip but log
        console.warn(
          `Cannot determine class level for enrollment ${enrollment.id}, classLevel: ${enrollment.classLevel}`
        );
        continue;
      }

      // Find next level
      const nextLevel = currentLevel.nextLevelId
        ? await this.prisma.classLevel.findUnique({
          where: { id: currentLevel.nextLevelId },
        })
        : null;

      if (!nextLevel) {
        // Highest level (SS3/500L) -> ALUMNI
        // Mark enrollment as completed
        await this.prisma.enrollment.update({
          where: { id: enrollment.id },
          data: { isActive: false, endedAt: new Date(), endReason: 'GRADUATED' },
        });
        promotedCount++;
        continue;
      }

      // Try to find a class arm for the next level
      const nextClassArm = await this.prisma.classArm.findFirst({
        where: {
          classLevelId: nextLevel.id,
          isActive: true,
        },
      });

      // Create new enrollment in next level
      await this.prisma.enrollment.create({
        data: {
          studentId: enrollment.studentId,
          schoolId: schoolId,
          classArmId: nextClassArm?.id || null, // May be null if no class arms set up
          termId: termId,
          classLevel: nextLevel.name,
          academicYear: enrollment.academicYear,
          isActive: true,
          debtBalance: 0,
        },
      });

      // Deactivate old enrollment
      await this.prisma.enrollment.update({
        where: { id: enrollment.id },
        data: { isActive: false },
      });

      promotedCount++;
    }

    return promotedCount;
  }

  /**
   * Promotion Logic with tracking - same as promoteStudents but also returns
   * details of promoted students for email notifications
   */
  /**
   * Plans moving every student in the section up one level (the top level graduates).
   * Students in `holdBack` repeat their level instead. Reads everything it needs in a fixed
   * number of queries; writes nothing.
   * A student keeps their arm name where the next level has one (JSS 1 Gold → JSS 2 Gold);
   * otherwise students are spread evenly across the next level's arms.
   * With `preview`, levels whose arms for the new year don't exist yet use last year's arm
   * names (the start rolls them forward), so the review shows where everyone will land.
   */
  private async planPromotion(
    schoolId: string,
    previousTermId: string | undefined,
    schoolType: string | null | undefined,
    targetAcademicYear: string,
    opts: { holdBack?: Set<string>; preview?: boolean } = {},
  ): Promise<MigrationPlan> {
    const holdBack = opts.holdBack ?? new Set<string>();
    if (!opts.preview) {
      // Ensure ClassLevel progression is set up
      await this.ensureClassLevelProgression(schoolId, schoolType);
    }

    const [levels, previousEnrollments, allArms] = await Promise.all([
      this.prisma.classLevel.findMany({ where: { schoolId } }),
      this.prisma.enrollment.findMany({
        where: {
          schoolId: schoolId,
          isActive: true,
          OR: [...(previousTermId ? [{ termId: previousTermId }] : []), { termId: null }],
        },
        include: {
          classArm: { include: { classLevel: true } },
          class: true,
          student: { include: { user: true } },
        },
      }),
      this.prisma.classArm.findMany({
        where: { isActive: true, classLevel: { schoolId } },
        select: { id: true, name: true, classLevelId: true, academicYear: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    const filteredEnrollments = this.filterEnrollmentsBySection(previousEnrollments, schoolType);

    const levelById = new Map(levels.map((l) => [l.id, l]));
    const levelByName = new Map<string, (typeof levels)[number]>();
    for (const l of levels) {
      levelByName.set(l.name, l);
      if ((l as any).code) levelByName.set((l as any).code, l);
    }
    // In a preview the progression chain may not be stored yet: follow level order instead.
    const sectionLevels = levels
      .filter((l) => !schoolType || l.type === schoolType)
      .sort((x, y) => x.level - y.level);
    const nextOf = (l: (typeof levels)[number]) => {
      if (l.nextLevelId) return levelById.get(l.nextLevelId);
      if (!opts.preview) return undefined;
      const i = sectionLevels.findIndex((x) => x.id === l.id);
      return i >= 0 ? sectionLevels[i + 1] : undefined;
    };

    // The arms students move into: the new year's, or (preview only) last year's names.
    const armsByLevel = new Map<string, typeof allArms>();
    for (const arm of allArms) {
      const list = armsByLevel.get(arm.classLevelId) ?? [];
      list.push(arm);
      armsByLevel.set(arm.classLevelId, list);
    }
    const armsFor = (levelId: string) => {
      const all = armsByLevel.get(levelId) ?? [];
      const target = all.filter((a) => a.academicYear === targetAcademicYear);
      if (target.length || !opts.preview) return target;
      const latest = all.reduce((y, a) => (a.academicYear > y ? a.academicYear : y), '');
      return all.filter((a) => a.academicYear === latest);
    };

    const nextLevelNames = [...new Set(levels.map((l) => nextOf(l)?.name).filter((n): n is string => !!n))];
    const classes = nextLevelNames.length
      ? await this.prisma.class.findMany({
        where: {
          schoolId,
          isActive: true,
          OR: [{ name: { in: nextLevelNames } }, { classLevel: { in: nextLevelNames } }],
        },
      })
      : [];
    const spread = new Map<string, number>();

    const plan: MigrationPlan = { creates: [], deactivateIds: [], promotedStudents: [], count: 0, moves: [] };
    const moved = new Set<string>();

    // Enrollments tied to the previous term first, so they win over loose (term-less) ones.
    const ordered = [...filteredEnrollments].sort((x, y) => (x.termId ? 0 : 1) - (y.termId ? 0 : 1));

    for (const enrollment of ordered) {
      const currentLevel =
        enrollment.classArm?.classLevel ??
        (enrollment.classLevel ? levelByName.get(enrollment.classLevel) : undefined);

      if (!currentLevel) {
        this.logger.warn(
          `Cannot determine class level for enrollment ${enrollment.id}, classLevel: ${enrollment.classLevel}`
        );
        continue;
      }

      const already = moved.has(enrollment.studentId);
      plan.deactivateIds.push(enrollment.id);
      if (already) continue;
      moved.add(enrollment.studentId);
      plan.count++;

      const previousClassName = currentLevel.name || enrollment.classLevel || 'Unknown';
      const held = holdBack.has(enrollment.studentId);
      const destination = held ? currentLevel : nextOf(currentLevel);
      const email = enrollment.student?.user?.email;
      const name = `${enrollment.student?.firstName ?? ''} ${enrollment.student?.lastName ?? ''}`.trim();
      const move = {
        studentId: enrollment.studentId,
        name,
        fromLevelId: currentLevel.id,
        fromLevel: currentLevel.name,
        fromLevelOrder: currentLevel.level,
        fromArm: enrollment.classArm?.name ?? null,
        toLevel: destination?.name ?? null,
        toArm: null as string | null,
        held,
      };

      if (!destination) {
        // Highest level -> ALUMNI
        (plan.graduates ??= []).push(enrollment.studentId);
        plan.moves.push(move);
        if (email) {
          plan.promotedStudents.push({ email, name, previousClass: previousClassName, newClass: 'Graduated/Alumni' });
        }
        continue;
      }

      let nextClassArmId: string | null = null;
      let nextClassId: string | null = null;
      const nextArms = armsFor(destination.id);
      if (nextArms.length > 0) {
        const sameName = enrollment.classArm
          ? nextArms.find((arm) => arm.name.toLowerCase() === enrollment.classArm!.name.toLowerCase())
          : undefined;
        const arm = sameName ?? nextArms[(spread.get(destination.id) ?? 0) % nextArms.length];
        if (!sameName) spread.set(destination.id, (spread.get(destination.id) ?? 0) + 1);
        nextClassArmId = arm.id;
        move.toArm = arm.name;
      } else {
        const nextClass = classes.find((c) => c.name === destination.name || c.classLevel === destination.name);
        nextClassId = nextClass?.id ?? (held ? enrollment.classId : null);
      }
      plan.moves.push(move);

      plan.creates.push({
        studentId: enrollment.studentId,
        schoolId,
        classArmId: nextClassArmId,
        classId: nextClassId,
        classLevel: destination.name,
        academicYear: targetAcademicYear,
        isActive: true,
        debtBalance: 0,
      });
      if (email && !held) {
        plan.promotedStudents.push({ email, name, previousClass: previousClassName, newClass: destination.name });
      }
    }

    return plan;
  }

  /**
   * Gives every class arm in the section a copy in the new academic year (same name, capacity and
   * class teacher), so promoted students have arms to land in. Safe to run twice.
   */
  private async rollArmsForward(schoolId: string, schoolType: string | null, targetAcademicYear: string): Promise<number> {
    const arms = await this.prisma.classArm.findMany({
      where: {
        isActive: true,
        classLevel: { schoolId, isActive: true, ...(schoolType ? { type: schoolType } : {}) },
      },
      select: { classLevelId: true, name: true, capacity: true, classTeacherId: true, academicYear: true },
    });
    const byLevel = new Map<string, typeof arms>();
    for (const a of arms) {
      const list = byLevel.get(a.classLevelId) ?? [];
      list.push(a);
      byLevel.set(a.classLevelId, list);
    }
    const data: Prisma.ClassArmCreateManyInput[] = [];
    for (const [levelId, list] of byLevel) {
      const have = new Set(list.filter((a) => a.academicYear === targetAcademicYear).map((a) => a.name.toLowerCase()));
      const older = list.filter((a) => a.academicYear < targetAcademicYear);
      const latest = older.reduce((y, a) => (a.academicYear > y ? a.academicYear : y), '');
      for (const a of older.filter((x) => x.academicYear === latest)) {
        if (have.has(a.name.toLowerCase())) continue;
        data.push({
          classLevelId: levelId,
          name: a.name,
          capacity: a.capacity,
          classTeacherId: a.classTeacherId,
          academicYear: targetAcademicYear,
          isActive: true,
        });
      }
    }
    if (!data.length) return 0;
    const res = await this.prisma.classArm.createMany({ data, skipDuplicates: true });
    return res.count;
  }

  /**
   * Who teaches what carries into the new year: each new arm gets the subject teachers and class
   * teacher of the arm with the same name in the same class last year. Teachers usually stay with a
   * class level, so this is the right starting point; the admin changes what differs on Who teaches.
   */
  private async carryTeachingForward(
    tx: Prisma.TransactionClient,
    schoolId: string,
    schoolType: string | null,
    targetAcademicYear: string,
    newSessionId: string,
    closingSessionIds: string[],
  ): Promise<number> {
    return tx.$executeRaw`
      INSERT INTO "ClassTeacher" ("id", "classArmId", "teacherId", "subjectId", "sessionId", "isPrimary", "isFormTeacher", "origin", "createdAt", "updatedAt")
      SELECT DISTINCT ON (nw.id, ct."subjectId", ct."isPrimary")
             gen_random_uuid()::text, nw.id, ct."teacherId", ct."subjectId",
             CASE WHEN ct."subjectId" IS NULL THEN NULL ELSE ${newSessionId} END,
             ct."isPrimary", ct."isFormTeacher", ct."origin", now(), now()
      FROM "ClassTeacher" ct
      JOIN "ClassArm" old ON old.id = ct."classArmId"
      JOIN "ClassLevel" cl ON cl.id = old."classLevelId" AND cl."schoolId" = ${schoolId}
       AND (${schoolType}::text IS NULL OR cl.type = ${schoolType}::text)
      JOIN "ClassArm" nw ON nw."classLevelId" = old."classLevelId" AND lower(nw.name) = lower(old.name)
       AND nw."academicYear" = ${targetAcademicYear} AND nw.id <> old.id AND nw."isActive"
      WHERE old."academicYear" = (
              SELECT max(a2."academicYear") FROM "ClassArm" a2
              WHERE a2."classLevelId" = old."classLevelId" AND a2."academicYear" < ${targetAcademicYear}
            )
        AND (ct."sessionId" IS NULL OR ct."sessionId" = ANY(${closingSessionIds}::text[]))
        AND NOT EXISTS (
          SELECT 1 FROM "ClassTeacher" x
          WHERE x."classArmId" = nw.id AND x."subjectId" IS NOT DISTINCT FROM ct."subjectId" AND x."isPrimary" = ct."isPrimary"
        )
      ORDER BY nw.id, ct."subjectId", ct."isPrimary", ct."updatedAt" DESC
      ON CONFLICT DO NOTHING`;
  }

  /**
   * Who moves where if this section starts a new year now: one group per class, graduates included.
   */
  async getPromotionPreview(schoolId: string, schoolType: string | undefined, targetAcademicYear: string) {
    const section = schoolType || null;
    const previousTerm = await this.findLatestTermForSection(schoolId, section);
    const plan = await this.planPromotion(schoolId, previousTerm?.id, section, targetAcademicYear || 'next', { preview: true });

    const groups = new Map<string, {
      key: string;
      fromLevel: string;
      fromArm: string | null;
      order: number;
      toLevel: string | null;
      toArm: string | null;
      graduating: boolean;
      students: { id: string; name: string }[];
    }>();
    for (const m of plan.moves) {
      const key = `${m.fromLevelId}|${m.fromArm ?? ''}`;
      let g = groups.get(key);
      if (!g) {
        g = {
          key,
          fromLevel: m.fromLevel,
          fromArm: m.fromArm,
          order: m.fromLevelOrder,
          toLevel: m.held ? null : m.toLevel,
          toArm: m.held ? null : m.toArm,
          graduating: !m.held && !m.toLevel,
          students: [],
        };
        groups.set(key, g);
      }
      g.students.push({ id: m.studentId, name: m.name });
    }
    const list = [...groups.values()].sort(
      (a, b) => a.order - b.order || (a.fromArm ?? '').localeCompare(b.fromArm ?? ''),
    );
    for (const g of list) g.students.sort((a, b) => a.name.localeCompare(b.name));
    return {
      fromTerm: previousTerm ? { id: previousTerm.id, name: previousTerm.name } : null,
      total: plan.count,
      groups: list.map(({ order, ...g }) => g),
    };
  }

  /**
   * Everything the School year page shows, for every section in one request: each section's
   * latest session (with its terms) and the one before it.
   */
  async getYearOverview(schoolId: string) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: { id: true, hasPrimary: true, hasSecondary: true, hasTertiary: true },
    });
    if (!school) throw new BadRequestException('School not found');
    const types = [
      school.hasPrimary && 'PRIMARY',
      school.hasSecondary && 'SECONDARY',
      school.hasTertiary && 'TERTIARY',
    ].filter((t): t is string => !!t);

    const load = () =>
      this.prisma.academicSession.findMany({
        where: { schoolId, OR: [{ schoolType: { in: types } }, { schoolType: null }] },
        include: { terms: { orderBy: { number: 'asc' } } },
        orderBy: { startDate: 'desc' },
      });
    const [firstLoad, opts] = await Promise.all([load(), this.getTermMapOptions(schoolId)]);
    let sessions = firstLoad;
    // A term whose undo window has passed locks now, so the page never shows a stale state.
    const now = new Date();
    if (sessions.some((s) => s.terms.some((t: any) => t.status === TermStatus.ACTIVE && t.endingAt && t.endingAt <= now))) {
      await this.finalizeDueEndings(schoolId);
      sessions = await load();
    }

    return {
      sections: types.map((type) => {
        const own = sessions.filter((s) => s.schoolType === type);
        const list = own.length ? own : sessions.filter((s) => s.schoolType === null);
        return {
          schoolType: type,
          current: list[0] ? this.mapToSessionDto(list[0], opts) : null,
          previous: list[1] ? this.mapToSessionDto(list[1], opts) : null,
          usedNames: own.map((s) => s.name),
        };
      }),
    };
  }

  /** Narrows enrollments to one section, by class type or, failing that, the level's name. */
  private filterEnrollmentsBySection<T extends { class?: { type?: string | null } | null; classLevel?: string | null }>(
    enrollments: T[],
    schoolType?: string | null,
  ): T[] {
    if (!schoolType) return enrollments;
    return enrollments.filter((e) => {
      if (e.class?.type) {
        return e.class.type === schoolType;
      }
      const level = e.classLevel?.toUpperCase() || '';
      if (schoolType === 'PRIMARY') {
        return level.includes('CLASS') || level.includes('PRIMARY') || /^P[1-6]$/i.test(level);
      }
      if (schoolType === 'SECONDARY') {
        return level.includes('JSS') || level.includes('SS') || level.includes('SECONDARY');
      }
      if (schoolType === 'TERTIARY') {
        return /\d+L/.test(level) || level.includes('LEVEL');
      }
      return true;
    });
  }

  /**
   * Carry Over Logic: Clone all active Enrollments from previous term
   * Keep students in the exact same ClassArm/Class
   * Handles enrollments with or without classId linked
   */
  private async carryOverStudents(
    schoolId: string,
    termId: string,
    previousTermId?: string,
    schoolType?: string | null
  ): Promise<number> {
    const plan = await this.planCarryOver(schoolId, previousTermId, termId, schoolType);
    await this.prisma.$transaction((tx) => this.applyMigration(tx, plan, termId));
    return plan.count;
  }

  /**
   * Plans copying every student's place (same class and arm, debt carried) into a new term.
   * Students already enrolled in that term are left alone. Reads only.
   */
  private async planCarryOver(
    schoolId: string,
    previousTermId: string | undefined,
    targetTermId: string | null,
    schoolType?: string | null,
  ): Promise<MigrationPlan> {
    const [previousEnrollments, alreadyEnrolled] = await Promise.all([
      this.prisma.enrollment.findMany({
        where: {
          schoolId: schoolId,
          isActive: true,
          OR: [...(previousTermId ? [{ termId: previousTermId }] : []), { termId: null }],
        },
        include: { class: true },
      }),
      targetTermId
        ? this.prisma.enrollment.findMany({
          where: { schoolId, termId: targetTermId },
          select: { studentId: true },
        })
        : Promise.resolve([] as { studentId: string }[]),
    ]);

    const seen = new Set(alreadyEnrolled.map((e) => e.studentId));
    const plan: MigrationPlan = { creates: [], deactivateIds: [], promotedStudents: [], count: 0, moves: [] };
    const ordered = this.filterEnrollmentsBySection(previousEnrollments, schoolType).sort(
      (x, y) => (x.termId ? 0 : 1) - (y.termId ? 0 : 1),
    );
    for (const enrollment of ordered) {
      // The student's place moves to the new term: last term's enrollment stays as history, no longer current.
      // (Without this every student ended up with two active enrollments and was counted twice.)
      if (targetTermId) plan.deactivateIds.push(enrollment.id);
      if (seen.has(enrollment.studentId)) continue;
      seen.add(enrollment.studentId);
      plan.creates.push({
        studentId: enrollment.studentId,
        schoolId: schoolId,
        classId: enrollment.classId,
        classArmId: enrollment.classArmId, // Keep same class arm
        classLevel: enrollment.classLevel,
        academicYear: enrollment.academicYear,
        isActive: true,
        debtBalance: enrollment.debtBalance, // Carry over debt
      });
      plan.count++;
    }
    return plan;
  }

  /**
   * End the current active term (optionally filtered by school type)
   */
  /**
   * End the running term. With `undoHours` the term keeps running until then and can be undone;
   * after that it locks as COMPLETED (see finalizeDueEndings).
   */
  async endTerm(
    schoolId: string,
    schoolType?: string,
    opts: { undoHours?: number } = {},
  ): Promise<{ term: TermDto }> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Find active term for the specified school type
    const activeTerm = await this.prisma.term.findFirst({
      where: {
        academicSession: {
          schoolId: school.id,
          schoolType: schoolType || null,
        },
        status: TermStatus.ACTIVE,
      },
      include: {
        academicSession: true,
      },
    });

    if (!activeTerm) {
      throw new NotFoundException(`No active term found${schoolType ? ` for ${schoolType}` : ''}`);
    }
    const undoHours = Number(opts.undoHours ?? 0);
    if (!Number.isFinite(undoHours) || undoHours < 0 || undoHours > 72) {
      throw new BadRequestException('The undo window must be between 0 and 72 hours');
    }
    if (undoHours > 0) {
      if ((activeTerm as any).endingAt) {
        throw new ConflictException(`${activeTerm.name} is already set to end on ${(activeTerm as any).endingAt.toISOString()}`);
      }
      const endingAt = new Date(Date.now() + undoHours * 3_600_000);
      const pending = await this.prisma.term.update({
        where: { id: activeTerm.id },
        data: { endingAt } as any,
      });
      this.logger.log(`Term ${activeTerm.name} set to end at ${endingAt.toISOString()} for school ${school.id}`);
      return { term: await this.toTermDto(pending, school.id) };
    }

    // Update term status to COMPLETED
    const updatedTerm = await this.prisma.term.update({
      where: { id: activeTerm.id },
      data: { status: TermStatus.COMPLETED, endingAt: null, ...this.actualEnd(activeTerm, new Date()) } as any,
    });

    // When the last active term ends, close the session so a new one can start
    await this.completeSessionIfNoActiveTerms(activeTerm.academicSessionId);

    return {
      term: await this.toTermDto(updatedTerm, activeTerm.academicSessionId ? activeTerm.academicSession?.schoolId : undefined),
    };
  }

  /**
   * End the current active session (optionally filtered by school type)
   * This marks the session and all its terms as COMPLETED
   */
  async endSession(
    schoolId: string,
    schoolType?: string
  ): Promise<{ session: AcademicSessionDto }> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    const activeSession = await this.findActiveSessionForSchoolType(
      school.id,
      schoolType,
    );

    if (!activeSession) {
      throw new NotFoundException(
        `No active session found${schoolType ? ` for ${schoolType}` : ''}`
      );
    }

    const sessionWithTerms = await this.prisma.academicSession.findUnique({
      where: { id: activeSession.id },
      include: { terms: true },
    });

    if (!sessionWithTerms) {
      throw new NotFoundException(
        `No active session found${schoolType ? ` for ${schoolType}` : ''}`
      );
    }

    // Mark all terms in this session as COMPLETED
    await this.prisma.term.updateMany({
      where: {
        academicSessionId: sessionWithTerms.id,
      },
      data: {
        status: TermStatus.COMPLETED,
        endingAt: null,
      } as any,
    });

    // Mark session as COMPLETED
    const updatedSession = await this.prisma.academicSession.update({
      where: { id: sessionWithTerms.id },
      data: { status: SessionStatus.COMPLETED },
      include: {
        terms: {
          orderBy: { number: 'asc' },
        },
      },
    });

    return {
      session: await this.toSessionDto(updatedSession),
    };
  }

  /** Undo a pending term end while there is still time. */
  async cancelTermEnding(schoolId: string, termId: string): Promise<{ term: TermDto }> {
    const term = await this.prisma.term.findFirst({
      where: { id: termId, academicSession: { schoolId } },
    });
    if (!term) throw new NotFoundException('Term not found');
    if (term.status !== TermStatus.ACTIVE || !(term as any).endingAt) {
      throw new BadRequestException(`${term.name} is not waiting to end`);
    }
    if ((term as any).endingAt <= new Date()) {
      await this.finalizeDueEndings(schoolId);
      throw new BadRequestException(`${term.name} has already ended and is now locked`);
    }
    const updated = await this.prisma.term.update({ where: { id: term.id }, data: { endingAt: null } as any });
    this.logger.log(`Pending end of ${term.name} undone for school ${schoolId}`);
    return { term: await this.toTermDto(updated, schoolId) };
  }

  /**
   * A term that locks before its planned end ends on the day it locked (school time), so the
   * calendar, week counts and report cards show when it really finished. Never before it started.
   */
  private actualEnd(term: { startDate?: Date; endDate?: Date }, lockedAt?: Date | null): { endDate?: Date } {
    if (!term.startDate || !term.endDate || !lockedAt) return {};
    const lagosDay = new Date(lockedAt.getTime() + 60 * 60_000).toISOString().slice(0, 10);
    const lockDay = new Date(`${lagosDay}T00:00:00.000Z`);
    if (lockDay >= term.endDate) return {};
    return { endDate: lockDay > term.startDate ? lockDay : term.startDate };
  }

  /** Locks every term whose undo window has passed. Runs every few minutes and before reads that show terms. */
  async finalizeDueEndings(schoolId?: string): Promise<number> {
    const due = await this.prisma.term.findMany({
      where: {
        status: TermStatus.ACTIVE,
        endingAt: { lte: new Date() },
        ...(schoolId ? { academicSession: { schoolId } } : {}),
      } as any,
      select: { id: true, academicSessionId: true, startDate: true, endDate: true, endingAt: true } as any,
    });
    for (const t of due as any[]) {
      await this.prisma.term.update({
        where: { id: t.id },
        data: { status: TermStatus.COMPLETED, endingAt: null, ...this.actualEnd(t, t.endingAt) } as any,
      });
      await this.completeSessionIfNoActiveTerms(t.academicSessionId);
    }
    if (due.length) this.logger.log(`Locked ${due.length} term(s) after their undo window`);
    return due.length;
  }

  @Cron('*/5 * * * *')
  async finalizeDueEndingsJob() {
    try {
      await this.finalizeDueEndings();
    } catch (e) {
      this.logger.error(`Could not lock ended terms: ${(e as Error).message}`);
    }
  }

  /** Terms must run in number order with at least a day between them. */
  private async assertTermOrder(sessionId: string, number: number, start: Date, end: Date, excludeId?: string) {
    const others = await this.prisma.term.findMany({
      where: { academicSessionId: sessionId, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { name: true, number: true, startDate: true, endDate: true },
    });
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const pretty = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    for (const o of others) {
      if (o.number < number && day(o.endDate) >= day(start)) {
        throw new BadRequestException(`This would start on or before ${o.name} ends (${pretty(o.endDate)}). Start it after that day.`);
      }
      if (o.number > number && day(o.startDate) <= day(end)) {
        throw new BadRequestException(`This would run into ${o.name}, which starts ${pretty(o.startDate)}. End it before that day.`);
      }
    }
  }

  /**
   * Reactivate a completed term (continue a term that was ended early)
   * Only allows reactivation if the term's end date hasn't passed yet
   */
  async reactivateTerm(
    schoolId: string,
    termId: string,
    schoolType?: string
  ): Promise<{ term: TermDto }> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    // Find the term
    const term = await this.prisma.term.findUnique({
      where: { id: termId },
      include: {
        academicSession: true,
      },
    });

    if (!term) {
      throw new NotFoundException('Term not found');
    }

    // Verify term belongs to this school
    if (term.academicSession.schoolId !== school.id) {
      throw new BadRequestException('Term does not belong to this school');
    }

    // Verify school type matches if specified
    if (schoolType && term.academicSession.schoolType !== schoolType) {
      throw new BadRequestException('Term does not match the specified school type');
    }

    // Check if term is COMPLETED (only completed terms can be reactivated)
    if (term.status !== TermStatus.COMPLETED) {
      throw new BadRequestException('Only completed terms can be reactivated');
    }

    // Check if term's end date hasn't passed yet
    const now = new Date();
    if (term.endDate < now) {
      throw new BadRequestException(
        `Cannot reactivate this term - its end date (${term.endDate.toLocaleDateString()}) has already passed`
      );
    }

    // Finished terms are locked. Ending a term now comes with an undo window instead.
    throw new BadRequestException(
      `${term.name} has finished and is locked. To change your mind, use Undo before a term locks.`,
    );
  }

  /**
   * Get all sessions for a school (optionally filtered by school type)
   */
  async getSessions(schoolId: string, schoolType?: string): Promise<AcademicSessionDto[]> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    const sessions = await this.prisma.academicSession.findMany({
      where: {
        schoolId: school.id,
        schoolType: schoolType || null,
      },
      include: {
        terms: {
          orderBy: {
            number: 'asc',
          },
        },
      },
      orderBy: {
        startDate: 'desc',
      },
    });

    const opts = await this.getTermMapOptions(school.id);
    return sessions.map((s) => this.mapToSessionDto(s, opts));
  }

  private async getTermMapOptions(schoolId?: string): Promise<{
    workingDays: WorkingDay[];
    examBlackoutEnabled: boolean;
  }> {
    if (!schoolId) {
      return { workingDays: DEFAULT_WORKING_DAYS_FOR_TERM, examBlackoutEnabled: true };
    }
    try {
      const [days, policy] = await Promise.all([
        this.schoolSettingsService.getWorkingDays(schoolId),
        this.schoolSettingsService.getTimetablePolicy(schoolId),
      ]);
      return {
        workingDays: (days?.length ? days : DEFAULT_WORKING_DAYS_FOR_TERM) as WorkingDay[],
        examBlackoutEnabled: policy.examBlackoutEnabled !== false,
      };
    } catch {
      return { workingDays: DEFAULT_WORKING_DAYS_FOR_TERM, examBlackoutEnabled: true };
    }
  }

  private async toTermDto(term: any, schoolId?: string): Promise<TermDto> {
    const sid = schoolId ?? term.academicSession?.schoolId;
    return this.mapToTermDto(term, await this.getTermMapOptions(sid));
  }

  private async toSessionDto(session: any): Promise<AcademicSessionDto> {
    return this.mapToSessionDto(session, await this.getTermMapOptions(session.schoolId));
  }

  private mapToSessionDto(
    session: any,
    opts?: { workingDays: WorkingDay[]; examBlackoutEnabled: boolean },
  ): AcademicSessionDto {
    return {
      id: session.id,
      name: session.name,
      startDate: session.startDate,
      endDate: session.endDate,
      status: session.status,
      schoolId: session.schoolId,
      schoolType: session.schoolType,
      terms: session.terms ? session.terms.map((t: any) => this.mapToTermDto(t, opts)) : [],
      createdAt: session.createdAt,
    };
  }

  private mapToTermDto(
    term: any,
    opts?: { workingDays: WorkingDay[]; examBlackoutEnabled: boolean },
  ): TermDto {
    const now = new Date();
    const termStart = new Date(term.startDate);
    const termEnd = new Date(term.endDate);
    const workingDays = opts?.workingDays?.length ? opts.workingDays : DEFAULT_WORKING_DAYS_FOR_TERM;
    const examBlackoutEnabled = opts?.examBlackoutEnabled !== false;

    const msPerWeek = 7 * 24 * 60 * 60 * 1000;
    const totalWeeks = Math.max(1, Math.ceil((termEnd.getTime() - termStart.getTime()) / msPerWeek));

    const halfTerm = buildHalfTermRange(term.halfTermStart, term.halfTermEnd);
    const teaching = getTeachingWeekInfo(termStart, termEnd, now, {
      workingDays,
      nonInstructionalRanges: halfTerm ? [halfTerm] : [],
    });

    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const startOfTermEnd = new Date(termEnd);
    startOfTermEnd.setHours(0, 0, 0, 0);
    const daysRemaining = Math.ceil(
      (startOfTermEnd.getTime() - startOfToday.getTime()) / (1000 * 60 * 60 * 24),
    );
    const isPastEndDate = daysRemaining < 0;
    const startOfTermStart = new Date(termStart);
    startOfTermStart.setHours(0, 0, 0, 0);
    const isInSession =
      startOfToday.getTime() >= startOfTermStart.getTime() &&
      startOfToday.getTime() <= startOfTermEnd.getTime();
    const isOperationallyActive = term.status === TermStatus.ACTIVE && isInSession;
    const phaseInput = {
      startDate: termStart,
      endDate: termEnd,
      status: term.status,
      examStart: term.examStart,
      examEnd: term.examEnd,
      examTimetablePublishedAt: term.examTimetablePublishedAt,
    };
    const termPhase = getTermPhase(phaseInput, now);
    const isInExamPeriod = isExamScheduleActive(phaseInput, now);
    const isLessonScheduleActiveNow = isLessonScheduleActive(
      phaseInput,
      now,
      examBlackoutEnabled,
    );

    // Calendar weeks (legacy) — freeze at term end when still ACTIVE but overdue
    let currentWeek: number | undefined;
    if (term.status === TermStatus.ACTIVE && termStart <= now && isInSession) {
      currentWeek = Math.max(1, Math.floor((now.getTime() - termStart.getTime()) / msPerWeek) + 1);
      currentWeek = Math.min(currentWeek, totalWeeks);
    } else if (term.status === TermStatus.ACTIVE && isPastEndDate) {
      currentWeek = totalWeeks;
    }

    let currentTeachingWeek: number | undefined;
    if (term.status === TermStatus.ACTIVE && termStart <= now && isInSession) {
      currentTeachingWeek = teaching.currentTeachingWeek;
    } else if (term.status === TermStatus.ACTIVE && isPastEndDate) {
      currentTeachingWeek = teaching.totalTeachingWeeks;
    }

    return {
      id: term.id,
      name: term.name,
      number: term.number,
      startDate: term.startDate,
      endDate: term.endDate,
      halfTermStart: term.halfTermStart,
      halfTermEnd: term.halfTermEnd,
      midtermStart: term.midtermStart,
      midtermEnd: term.midtermEnd,
      examStart: term.examStart,
      examEnd: term.examEnd,
      examTimetablePublishedAt: term.examTimetablePublishedAt,
      status: term.status,
      endingAt: term.endingAt ?? null,
      academicSessionId: term.academicSessionId,
      currentWeek,
      totalWeeks,
      currentTeachingWeek,
      totalTeachingWeeks: teaching.totalTeachingWeeks,
      daysRemaining,
      isPastEndDate,
      isOperationallyActive,
      isInExamPeriod,
      isLessonScheduleActive: isLessonScheduleActiveNow,
      termPhase,
      createdAt: term.createdAt,
    };
  }

  /**
   * Idempotent seed of Nigerian public holidays as HOLIDAY events for a session window.
   */
  private async seedNigerianHolidaysForSession(
    schoolId: string,
    startDate: Date,
    endDate: Date,
    schoolType?: string | null,
  ): Promise<void> {
    try {
      const seeds = buildNigerianHolidayEvents(startDate, endDate);
      const existing = await (this.prisma as any).event.findMany({
        where: {
          schoolId,
          type: EventType.HOLIDAY,
          startDate: { gte: startDate, lte: endDate },
        },
        select: { title: true, startDate: true },
      });
      const keys = new Set(
        existing.map(
          (e: { title: string; startDate: Date }) =>
            `${e.title}|${e.startDate.toISOString().slice(0, 10)}`,
        ),
      );

      const data: any[] = [];
      for (const seed of seeds) {
        const key = `${seed.title}|${seed.startDate.toISOString().slice(0, 10)}`;
        if (keys.has(key)) continue;
        data.push({
          title: seed.title,
          description: seed.description,
          startDate: seed.startDate,
          endDate: seed.endDate,
          type: EventType.HOLIDAY,
          schoolType: schoolType || null,
          schoolId,
          isAllDay: true,
          syncStatus: 'PENDING',
        });
        keys.add(key);
      }
      if (data.length > 0) {
        await (this.prisma as any).event.createMany({ data });
      }
    } catch (err) {
      this.logger.warn(
        `Failed to seed Nigerian holidays for school ${schoolId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Build date ranges for terms. Uses custom termDates if provided,
   * otherwise auto-calculates equal-split ranges (preserving existing behavior).
   */
  private buildTermDateRanges(
    sessionStart: Date,
    sessionEnd: Date,
    termCount: number,
    customTermDates?: TermDateDto[],
  ): Array<{ number: number; startDate: Date; endDate: Date }> {
    // If custom dates are provided, validate and use them
    if (customTermDates && customTermDates.length > 0) {
      // Validate we have the right count
      if (customTermDates.length !== termCount) {
        throw new BadRequestException(
          `Expected ${termCount} term date entries but received ${customTermDates.length}.`
        );
      }

      // Validate each term's dates
      const ranges = customTermDates
        .sort((a, b) => a.number - b.number)
        .map((td) => {
          const start = new Date(td.startDate);
          const end = new Date(td.endDate);

          if (start >= end) {
            throw new BadRequestException(
              `Term ${td.number}: start date must be before end date.`
            );
          }

          if (start < sessionStart || end > sessionEnd) {
            throw new BadRequestException(
              `Term ${td.number}: dates must be within the session period ` +
              `(${sessionStart.toISOString().split('T')[0]} to ${sessionEnd.toISOString().split('T')[0]}).`
            );
          }

          return { number: td.number, startDate: start, endDate: end };
        });

      for (let i = 1; i < ranges.length; i++) {
        if (ranges[i].startDate.toISOString().slice(0, 10) <= ranges[i - 1].endDate.toISOString().slice(0, 10)) {
          throw new BadRequestException(
            `Term ${ranges[i].number} must start after term ${ranges[i - 1].number} ends.`
          );
        }
      }

      return ranges;
    }

    // Default: auto-calculate equal splits (preserves existing behavior)
    const sessionDurationMs = sessionEnd.getTime() - sessionStart.getTime();
    const termDurationMs = sessionDurationMs / termCount;
    const ranges: Array<{ number: number; startDate: Date; endDate: Date }> = [];

    for (let i = 0; i < termCount; i++) {
      // Split the session evenly and leave a two-week holiday around each boundary.
      const WEEK = 7 * 24 * 60 * 60 * 1000;
      const termStart = i === 0
        ? new Date(sessionStart)
        : new Date(sessionStart.getTime() + termDurationMs * i + WEEK);
      const termEnd = i === termCount - 1
        ? new Date(sessionEnd)
        : new Date(sessionStart.getTime() + termDurationMs * (i + 1) - WEEK);

      ranges.push({ number: i + 1, startDate: termStart, endDate: termEnd });
    }

    return ranges;
  }

  /**
   * Update session dates after creation.
   * Start date changes allowed before session start or within SESSION_START_GRACE_DAYS.
   */
  async updateSessionDates(
    schoolId: string,
    sessionId: string,
    dto: UpdateSessionDatesDto,
  ): Promise<AcademicSessionDto> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }
    await this.schoolValidator.validateSchoolActive(school.id);

    const session = await this.prisma.academicSession.findFirst({
      where: { id: sessionId, schoolId: school.id },
      include: { terms: { orderBy: { number: 'asc' } } },
    });

    if (!session) {
      throw new NotFoundException('Academic session not found');
    }

    const hasTermsToCome = (session.terms ?? []).some((t: any) => t.status === TermStatus.DRAFT);
    if (session.status !== SessionStatus.ACTIVE && !hasTermsToCome) {
      throw new BadRequestException('Only active sessions can have their dates adjusted');
    }

    const now = new Date();
    const originalStart = new Date(session.startDate);
    const newStart = dto.startDate ? new Date(dto.startDate) : session.startDate;
    const newEnd = dto.endDate ? new Date(dto.endDate) : session.endDate;

    if (newStart >= newEnd) {
      throw new BadRequestException('Start date must be before end date');
    }

    const monthsDiff =
      (newEnd.getFullYear() - newStart.getFullYear()) * 12 +
      (newEnd.getMonth() - newStart.getMonth());
    const daysDiff = Math.floor((newEnd.getTime() - newStart.getTime()) / (1000 * 60 * 60 * 24));

    if (monthsDiff < 10 || daysDiff < 300) {
      throw new BadRequestException(
        'An academic session must span at least 10 months (approximately one year).'
      );
    }
    if (monthsDiff > 12 || daysDiff > 370) {
      throw new BadRequestException('An academic session cannot exceed 12 months.');
    }

    if (dto.startDate && newStart.getTime() !== originalStart.getTime()) {
      const gracePeriodEnd = new Date(originalStart);
      gracePeriodEnd.setDate(gracePeriodEnd.getDate() + SESSION_START_GRACE_DAYS);
      if (now > gracePeriodEnd) {
        throw new BadRequestException(
          'Session start date can only be adjusted before the session starts or within the first week of the session.'
        );
      }
    }

    for (const term of session.terms) {
      if (term.status === TermStatus.COMPLETED || term.status === TermStatus.ARCHIVED) {
        if (new Date(term.startDate) < newStart || new Date(term.endDate) > newEnd) {
          throw new BadRequestException(
            `Cannot change session dates: ${term.name} is completed and would fall outside the new session period.`
          );
        }
      }
    }

    for (const term of session.terms) {
      if (term.status === TermStatus.ACTIVE) {
        if (new Date(term.startDate) < newStart || new Date(term.endDate) > newEnd) {
          throw new BadRequestException(
            `Cannot change session dates: ${term.name} would fall outside the new session period. Adjust term dates first.`
          );
        }
      }
    }

    const recalibrate = dto.recalibrateTerms === RecalibrateTermsMode.DRAFT_ONLY;

    if (!recalibrate) {
      for (const term of session.terms) {
        if (term.status === TermStatus.DRAFT) {
          if (new Date(term.startDate) < newStart || new Date(term.endDate) > newEnd) {
            throw new BadRequestException(
              `Cannot change session dates: ${term.name} would fall outside the new session period. Enable recalibrate draft terms or adjust manually.`
            );
          }
        }
      }
    }

    await this.prisma.academicSession.update({
      where: { id: sessionId },
      data: {
        ...(dto.startDate && { startDate: newStart }),
        ...(dto.endDate && { endDate: newEnd }),
      },
    });

    if (recalibrate) {
      const isTertiary = session.schoolType === 'TERTIARY';
      const termCount = isTertiary ? 2 : 3;
      const ranges = this.buildTermDateRanges(newStart, newEnd, termCount);

      for (const range of ranges) {
        const term = session.terms.find((t) => t.number === range.number);
        if (!term || term.status !== TermStatus.DRAFT) continue;

        await this.prisma.term.update({
          where: { id: term.id },
          data: {
            startDate: range.startDate,
            endDate: range.endDate,
            halfTermStart: null,
            halfTermEnd: null,
            midtermStart: null,
            midtermEnd: null,
            examStart: null,
            examEnd: null,
            examTimetablePublishedAt: null,
            examTimetablePublishedBy: null,
          } as any,
        });
      }
    }

    if (dto.startDate || dto.endDate) {
      await this.seedNigerianHolidaysForSession(
        school.id,
        newStart,
        newEnd,
        session.schoolType,
      );
    }

    const updated = await this.prisma.academicSession.findUnique({
      where: { id: sessionId },
      include: { terms: { orderBy: { number: 'asc' } } },
    });

    this.events?.emit(CALENDAR_CHANGED_EVENT, { schoolId: school.id, termIds: session.terms.map((t) => t.id) } satisfies CalendarChanged);
    return this.toSessionDto(updated!);
  }

  /**
   * Update term dates after creation.
   * Validates new dates are within the parent session's date range.
   */
  async updateTermDates(
    schoolId: string,
    sessionId: string,
    termId: string,
    dto: UpdateTermDatesDto,
  ): Promise<TermDto> {
    const school = await this.schoolRepository.findById(schoolId);
    if (!school) {
      throw new BadRequestException('School not found');
    }

    const term = await this.prisma.term.findFirst({
      where: {
        id: termId,
        academicSessionId: sessionId,
        academicSession: { schoolId: school.id },
      },
      include: { academicSession: true },
    });

    if (!term) {
      throw new NotFoundException('Term not found');
    }

    // Guard: Block editing of COMPLETED or ARCHIVED terms
    if (term.status === TermStatus.COMPLETED || term.status === TermStatus.ARCHIVED) {
      throw new BadRequestException(
        'Cannot modify dates of a completed or archived term. ' +
        'Only ACTIVE or DRAFT terms can have their dates adjusted.'
      );
    }

    const now = new Date();
    const originalStart = new Date(term.startDate);
    const newStart = dto.startDate ? new Date(dto.startDate) : term.startDate;
    const newEnd = dto.endDate ? new Date(dto.endDate) : term.endDate;

    // Validation 1: Start date must be before end date
    if (newStart >= newEnd) {
      throw new BadRequestException('Start date must be before end date');
    }

    // Validation 2: Term dates must be within session dates
    if (newStart < term.academicSession.startDate || newEnd > term.academicSession.endDate) {
      throw new BadRequestException('Term dates must be within session dates');
    }

    // Validation 2b: terms stay in order, with no overlap
    if (dto.startDate || dto.endDate) {
      await this.assertTermOrder(term.academicSessionId, term.number, newStart, newEnd, term.id);
    }

    // Validation 2c: a running term can't be given an end date that has already passed
    if (term.status === TermStatus.ACTIVE && dto.endDate && newEnd.toISOString().slice(0, 10) < now.toISOString().slice(0, 10)) {
      throw new BadRequestException('A running term can not end in the past. Use End term instead.');
    }

    // Validation 3: Start date adjustment restriction
    // Only allow adjustment pre-term or up to 1 week after it has started
    if (dto.startDate && newStart.getTime() !== originalStart.getTime()) {
      const gracePeriodEnd = new Date(originalStart);
      gracePeriodEnd.setDate(gracePeriodEnd.getDate() + 7);

      if (now > gracePeriodEnd) {
        throw new BadRequestException(
          'Term start date can only be adjusted before the term starts or within the first week of the term. ' +
          'This is to ensure the integrity of academic records and student progression.'
        );
      }
    }

    const unpublishExamTimetable =
      term.examTimetablePublishedAt &&
      (dto.examStart !== undefined || dto.examEnd !== undefined);

    const updated = await this.prisma.term.update({
      where: { id: termId },
      data: {
        ...(dto.startDate && { startDate: newStart }),
        ...(dto.endDate && { endDate: newEnd }),
        ...(dto.halfTermStart !== undefined && { halfTermStart: dto.halfTermStart ? new Date(dto.halfTermStart) : null }),
        ...(dto.halfTermEnd !== undefined && { halfTermEnd: dto.halfTermEnd ? new Date(dto.halfTermEnd) : null }),
        ...(dto.midtermStart !== undefined && { midtermStart: dto.midtermStart ? new Date(dto.midtermStart) : null }),
        ...(dto.midtermEnd !== undefined && { midtermEnd: dto.midtermEnd ? new Date(dto.midtermEnd) : null }),
        ...(dto.examStart !== undefined && { examStart: dto.examStart ? new Date(dto.examStart) : null }),
        ...(dto.examEnd !== undefined && { examEnd: dto.examEnd ? new Date(dto.examEnd) : null }),
        ...(unpublishExamTimetable && {
          examTimetablePublishedAt: null,
          examTimetablePublishedBy: null,
        }),
      } as any,
    });

    // Schemes of work re-date their weeks onto the new term dates
    if (term.academicSession?.schoolId) {
      this.events?.emit(CALENDAR_CHANGED_EVENT, { schoolId: term.academicSession.schoolId, termIds: [termId] } satisfies CalendarChanged);
    }
    return this.toTermDto(updated, term.academicSession?.schoolId);
  }

  /**
   * Get all school members (admins, teachers, students) with email addresses
   */
  private async getSchoolMembers(
    schoolId: string,
    schoolType?: string | null
  ): Promise<
    Array<{
      email: string;
      name: string;
      role: string;
    }>
  > {
    const members: Array<{ email: string; name: string; role: string }> = [];

    // Get school admins
    const admins = await this.prisma.schoolAdmin.findMany({
      where: { schoolId },
      include: { user: true },
    });

    for (const admin of admins) {
      if (admin.user?.email) {
        members.push({
          email: admin.user.email,
          name: `${admin.firstName} ${admin.lastName}`,
          role: admin.role || 'School Administrator',
        });
      }
    }

    // Get teachers
    const teachers = await this.prisma.teacher.findMany({
      where: { schoolId },
      include: { user: true },
    });

    for (const teacher of teachers) {
      const email = teacher.user?.email || teacher.email;
      if (email) {
        members.push({
          email,
          name: `${teacher.firstName} ${teacher.lastName}`,
          role: 'Teacher',
        });
      }
    }

    // Get students (optionally filtered by school type via class level)
    const students = await this.prisma.student.findMany({
      where: {
        enrollments: {
          some: {
            schoolId,
            isActive: true,
          },
        },
      },
      include: {
        user: true,
        enrollments: {
          where: {
            schoolId,
            isActive: true,
          },
          include: {
            class: true,
          },
        },
      },
    });

    for (const student of students) {
      // If schoolType is specified, filter students
      if (schoolType) {
        const enrollment = student.enrollments[0];
        if (enrollment) {
          // Check if student is in this school type
          const classType = enrollment.class?.type;
          const levelStr = enrollment.classLevel?.toUpperCase() || '';

          let matchesType = false;
          if (classType === schoolType) {
            matchesType = true;
          } else if (!classType) {
            // Infer from classLevel
            if (schoolType === 'PRIMARY') {
              matchesType = levelStr.includes('CLASS') || levelStr.includes('PRIMARY');
            } else if (schoolType === 'SECONDARY') {
              matchesType = levelStr.includes('JSS') || levelStr.includes('SS');
            } else if (schoolType === 'TERTIARY') {
              matchesType =
                /\d+L/.test(levelStr) || levelStr.includes('LEVEL') || levelStr.includes('YEAR');
            }
          }

          if (!matchesType) continue;
        }
      }

      if (student.user?.email) {
        members.push({
          email: student.user.email,
          name: `${student.firstName} ${student.lastName}`,
          role: 'Student',
        });
      }
    }

    return members;
  }

  /**
   * Send session/term start notification emails to all school members
   */
  private async sendSessionTermNotifications(
    schoolId: string,
    schoolName: string,
    sessionName: string,
    termName: string,
    startDate: Date,
    endDate: Date,
    isNewSession: boolean,
    schoolType?: string | null
  ): Promise<void> {
    try {
      const members = await this.getSchoolMembers(schoolId, schoolType);

      if (members.length === 0) {
        this.logger.log('No school members found to notify');
        return;
      }

      this.logger.log(
        `Sending ${isNewSession ? 'session' : 'term'} notifications to ${members.length} members`
      );

      // Send emails in background (don't await)
      this.emailService
        .sendBulkEmails(
          members.map((m) => ({ to: m.email, name: m.name, role: m.role })),
          isNewSession ? 'session' : 'term',
          sessionName,
          termName,
          startDate,
          endDate,
          schoolName,
          schoolId,
        )
        .then((result) => {
          this.logger.log(
            `Session/term notifications: ${result.sent} sent, ${result.failed} failed`
          );
        })
        .catch((error) => {
          this.logger.error('Failed to send session/term notifications:', error);
        });

      // In-app + push for all school members
      void this.fanOutSessionTermInbox(
        schoolId,
        schoolName,
        sessionName,
        termName,
        isNewSession,
      );
    } catch (error) {
      this.logger.error('Error preparing session/term notifications:', error);
    }
  }

  private async fanOutSessionTermInbox(
    schoolId: string,
    schoolName: string,
    sessionName: string,
    termName: string,
    isNewSession: boolean,
  ) {
    try {
      const members = await this.notificationInbox.getAllSchoolMemberUserIds(schoolId);
      const type = isNewSession ? 'SESSION_STARTED' : 'TERM_STARTED';
      const title = isNewSession ? 'New session started' : 'New term started';
      const subtitle = isNewSession ? sessionName : termName;
      const body = isNewSession
        ? `${sessionName} has started at ${schoolName}. ${termName} is the current term.`
        : `${termName} of ${sessionName} has started at ${schoolName}.`;

      const inputs = [
        ...members.admins.map((userId) => ({
          userId,
          schoolId,
          role: 'SCHOOL_ADMIN' as const,
          type,
          title,
          subtitle,
          body,
          link: '/dashboard/school/settings/session',
        })),
        ...members.teachers.map((userId) => ({
          userId,
          schoolId,
          role: 'TEACHER' as const,
          type,
          title,
          subtitle,
          body,
          link: '/dashboard/teacher/calendar',
        })),
        ...members.students.map((userId) => ({
          userId,
          schoolId,
          role: 'STUDENT' as const,
          type,
          title,
          subtitle,
          body,
          link: '/dashboard/student/overview',
        })),
      ];
      await this.notificationInbox.createAndFanOut(inputs);
    } catch (err: any) {
      this.logger.warn(`In-app session/term notify failed: ${err?.message || err}`);
    }
  }

  /** Daily: remind when an active term ends within 7 days */
  @Cron(CronExpression.EVERY_DAY_AT_8AM)
  async checkTermEndingReminders() {
    const now = new Date();
    const in7 = new Date(now);
    in7.setDate(in7.getDate() + 7);

    const terms = await this.prisma.term.findMany({
      where: {
        status: TermStatus.ACTIVE,
        endDate: { gte: now, lte: in7 },
      },
      include: { academicSession: { include: { school: { select: { name: true } } } } },
    });

    for (const term of terms) {
      const schoolId = term.academicSession.schoolId;
      const schoolName = term.academicSession.school?.name || 'your school';
      const daysLeft = Math.ceil(
        (term.endDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24),
      );
      const members = await this.notificationInbox.getAllSchoolMemberUserIds(schoolId);
      const title = 'Term ending soon';
      const subtitle = term.name;
      const body = `${term.name} at ${schoolName} ends in ${daysLeft} day${daysLeft === 1 ? '' : 's'}.`;
      const type = 'TERM_ENDING_SOON';
      try {
        await this.notificationInbox.createAndFanOut([
          ...members.admins.map((userId) => ({
            userId,
            schoolId,
            role: 'SCHOOL_ADMIN',
            type,
            title,
            subtitle,
            body,
            link: '/dashboard/school/settings/session',
            metadata: { termId: term.id, daysLeft },
          })),
          ...members.teachers.map((userId) => ({
            userId,
            schoolId,
            role: 'TEACHER',
            type,
            title,
            subtitle,
            body,
            link: '/dashboard/teacher/calendar',
            metadata: { termId: term.id, daysLeft },
          })),
          ...members.students.map((userId) => ({
            userId,
            schoolId,
            role: 'STUDENT',
            type,
            title,
            subtitle,
            body,
            link: '/dashboard/student/overview',
            metadata: { termId: term.id, daysLeft },
          })),
        ]);
      } catch (err: any) {
        this.logger.warn(`Term ending reminder failed for ${term.id}: ${err?.message || err}`);
      }
    }
  }

  /**
   * Send promotion emails to promoted students
   */
  private async sendPromotionEmails(
    promotedStudents: Array<{
      email: string;
      name: string;
      previousClass: string;
      newClass: string;
    }>,
    sessionName: string,
    schoolName: string,
    schoolId?: string,
  ): Promise<void> {
    if (promotedStudents.length === 0) return;

    this.logger.log(`Sending promotion emails to ${promotedStudents.length} students`);

    // Process in batches
    const batchSize = 10;
    for (let i = 0; i < promotedStudents.length; i += batchSize) {
      const batch = promotedStudents.slice(i, i + batchSize);

      await Promise.all(
        batch.map(async (student) => {
          try {
            await this.emailService.sendStudentPromotionEmail(
              student.email,
              student.name,
              student.previousClass,
              student.newClass,
              sessionName,
              schoolName,
              schoolId,
            );
          } catch (error) {
            this.logger.error(`Failed to send promotion email to ${student.email}`);
          }
        })
      );

      // Small delay between batches
      if (i + batchSize < promotedStudents.length) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }
}
