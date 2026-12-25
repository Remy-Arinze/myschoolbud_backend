import { Injectable, NotFoundException, BadRequestException, Logger, ForbiddenException, GoneException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { GenerateSchemeOfWorkDto, UpdateSchemeOfWorkStatusDto, UpdateSchemeOfWorkWeekDto, MarkWeekDeliveredDto } from './dto/scheme-of-work.dto';
import { Prisma, SchemeGenerationMode, SchemeOfWorkStatus, SchemeDeliveryCatchUpReason, SchemeApprovalMode, PrismaClient } from '@prisma/client';
import { AiService } from '../../ai/ai.service';
import { CloudinaryService } from '../../storage/cloudinary/cloudinary.service';
import {
  buildHalfTermRange,
  getTeachingWeekInfo,
  DEFAULT_WORKING_DAYS,
} from '../../common/utils/instructional-day.util';
import { SchoolSettingsService } from '../../school-settings/school-settings.service';
import {
  coverageFromStoredWeeks,
  isCatchUpAssessment,
} from '../curriculum/scheme-calendar-packer.util';
import { assertStatusChange } from './scheme-status';
import { isWaitingVersion, NOT_WAITING_VERSION, swapInVersion } from './scheme-versions';
export { assertStatusChange };

/** Confidence contributions — higher when more proof is attached */
const CONFIDENCE = {
  ATTESTATION: 25,
  DELIVERY_NOTE: 20,
  CATCH_UP_REASON: 5,
  LESSON_FILE: 40,
} as const;

@Injectable()
export class SchemeOfWorkService {
  private readonly logger = new Logger(SchemeOfWorkService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly aiService: AiService,
    private readonly cloudinaryService: CloudinaryService,
    private readonly schoolSettingsService: SchoolSettingsService,
  ) {}

  // ==========================================
  // SCHOOL ADMIN / BASE SCHEMES
  // ==========================================

  async generateScheme(_schoolId: string, _dto: GenerateSchemeOfWorkDto, _userId: string) {
    throw new GoneException(
      'Use POST /schools/:schoolId/curriculum/schemes/setup. This generate path is retired so credits and lifecycle stay consistent.',
    );
  }

  async getSchemesBySchool(schoolId: string, query: { classId?: string, termId?: string, subjectId?: string }) {
    return this.prisma.schemeOfWork.findMany({
      where: {
        schoolId,
        ...(query.classId && { classId: query.classId }),
        ...(query.termId && { termId: query.termId }),
        ...(query.subjectId && { subjectId: query.subjectId }),
      },
      include: {
        agoraCurriculum: { include: { subject: true } },
        schoolCurriculum: true,
      },
      orderBy: [{ termId: 'asc' }, { version: 'desc' }],
    });
  }

  async getSchemeById(schoolId: string, id: string) {
    const scheme = await this.prisma.schemeOfWork.findUnique({
      where: { id },
      include: {
        agoraCurriculum: { include: { subject: true } },
        schoolCurriculum: true,
        weeks: { orderBy: { weekNumber: 'asc' } },
      },
    });
    if (!scheme) throw new NotFoundException('Scheme of Work not found');
    if (scheme.schoolId !== schoolId) throw new ForbiddenException('Access denied');
    return scheme;
  }

  async updateSchemeStatus(schoolId: string, id: string, dto: UpdateSchemeOfWorkStatusDto, userId: string) {
    const scheme = await this.getSchemeById(schoolId, id);
    assertStatusChange(scheme.status, dto.status, scheme.weeks.length);

    const curriculumPolicy = await this.schoolSettingsService.getCurriculumPolicy(schoolId);
    if (
      dto.status === SchemeOfWorkStatus.PUBLISHED &&
      curriculumPolicy.schemeApprovalMode === SchemeApprovalMode.ALL &&
      scheme.status !== SchemeOfWorkStatus.APPROVED
    ) {
      throw new BadRequestException('Scheme must be approved before it can be published.');
    }

    // Publishing a new version puts it in the live scheme's place, taught marks and all
    if (dto.status === SchemeOfWorkStatus.PUBLISHED && isWaitingVersion(scheme)) {
      await swapInVersion(this.prisma as unknown as PrismaClient, scheme.id, userId);
      return this.prisma.schemeOfWork.findUnique({ where: { id } });
    }

    return this.prisma.schemeOfWork.update({
      where: { id },
      data: {
        status: dto.status,
        // An archived scheme gives up its slot so a replacement can be set up
        ...(dto.status === SchemeOfWorkStatus.ARCHIVED && { activeKey: null, archivedAt: new Date(), archivedBy: userId }),
        ...(dto.status === SchemeOfWorkStatus.APPROVED && { approvedAt: new Date(), approvedBy: userId }),
        ...(dto.status === SchemeOfWorkStatus.PUBLISHED && { publishedAt: new Date(), publishedBy: userId }),
      },
    });
  }

  // ==========================================
  // TEACHER APIs
  // ==========================================

  async getSchemeForTeacherClassScope(schoolId: string, classId: string, termId: string, teacherUserId: string) {
    // Ensure the teacher actually teaches this class
    const teacher = await this.prisma.teacher.findFirst({
      where: { userId: teacherUserId, schoolId },
    });
    if (!teacher) throw new ForbiddenException('Teacher profile not found');

    const resolved = await this.resolveClassScope(schoolId, classId);
    if (!resolved.classLevelId && !resolved.classId && !resolved.classArmId) {
      throw new NotFoundException('Class not found in this school');
    }

    // Allow form/class teachers and subject teachers assigned via ClassTeacher
    const assignment = await this.prisma.classTeacher.findFirst({
      where: {
        teacherId: teacher.id,
        OR: [
          ...(resolved.classArmId ? [{ classArmId: resolved.classArmId }] : []),
          ...(resolved.classId ? [{ classId: resolved.classId }] : []),
        ],
      },
    });
    const isFormTeacher =
      !!resolved.classArmId &&
      !!(await this.prisma.classArm.findFirst({
        where: { id: resolved.classArmId, classTeacherId: teacher.id },
        select: { id: true },
      }));

    if (!assignment && !isFormTeacher) {
      throw new ForbiddenException('You are not assigned to this class');
    }

    return this.prisma.schemeOfWork.findMany({
      where: {
        schoolId,
        termId,
        status: SchemeOfWorkStatus.PUBLISHED,
        OR: [
          ...(resolved.classLevelId ? [{ classLevelId: resolved.classLevelId }] : []),
          ...(resolved.classArmId ? [{ classArmId: resolved.classArmId }] : []),
          ...(resolved.classId ? [{ classId: resolved.classId }] : []),
        ],
      },
      include: {
        weeks: { orderBy: { weekNumber: 'asc' } },
      },
    });
  }

  /**
   * Class detail UI: resolve ClassArm/Class → class level schemes (Agora imports are level-scoped).
   * Returns one published scheme (optionally filtered by subjectId) plus subject switcher metadata.
   */
  async getPublishedSchemeForClass(
    schoolId: string,
    classId: string,
    options: { subjectId?: string; termId?: string; publishedOnly?: boolean } = {},
  ) {
    const resolved = await this.resolveClassScope(schoolId, classId);
    if (!resolved.classLevelId && !resolved.classId && !resolved.classArmId) {
      throw new NotFoundException('Class not found');
    }

    const whereBase: Prisma.SchemeOfWorkWhereInput = {
      schoolId,
      // A new version waiting for approval never stands in for the live scheme
      ...NOT_WAITING_VERSION,
      status: { in: [SchemeOfWorkStatus.PUBLISHED, SchemeOfWorkStatus.APPROVED, SchemeOfWorkStatus.DRAFT, SchemeOfWorkStatus.GENERATING] },
      OR: [
        ...(resolved.classLevelId ? [{ classLevelId: resolved.classLevelId }] : []),
        ...(resolved.classArmId ? [{ classArmId: resolved.classArmId }] : []),
        ...(resolved.classId ? [{ classId: resolved.classId }] : []),
      ],
    };
    if (options.termId) {
      whereBase.termId = options.termId;
    }

    const schemes = await this.prisma.schemeOfWork.findMany({
      where: {
        ...whereBase,
        status: options.publishedOnly ? SchemeOfWorkStatus.PUBLISHED : { not: SchemeOfWorkStatus.ARCHIVED },
      },
      include: {
        weeks: {
          orderBy: { weekNumber: 'asc' },
          include: { topics: true, deliveries: true },
        },
      },
      orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
    });

    if (schemes.length === 0) {
      return null;
    }

    // Prefer PUBLISHED, then APPROVED, then others
    const rank = (status: string) =>
      status === 'PUBLISHED' ? 0 : status === 'APPROVED' ? 1 : status === 'GENERATING' ? 2 : 3;
    schemes.sort((a, b) => rank(a.status) - rank(b.status));

    const subjectIds = [...new Set(schemes.map((s) => s.subjectId))];
    const subjects = await this.prisma.subject.findMany({
      where: { id: { in: subjectIds } },
      select: { id: true, name: true, code: true },
    });
    const subjectMap = new Map(subjects.map((s) => [s.id, s]));

    const availableSubjects = schemes.map((s) => ({
      subjectId: s.subjectId,
      subjectName: subjectMap.get(s.subjectId)?.name || 'Subject',
      subjectCode: subjectMap.get(s.subjectId)?.code || null,
      schemeId: s.id,
      status: s.status,
      termId: s.termId,
    }));

    // Dedupe subjects preferring published
    const bySubject = new Map<string, (typeof availableSubjects)[0]>();
    for (const row of availableSubjects) {
      const existing = bySubject.get(row.subjectId);
      if (!existing || rank(row.status) < rank(existing.status)) {
        bySubject.set(row.subjectId, row);
      }
    }
    const uniqueSubjects = Array.from(bySubject.values()).sort((a, b) =>
      a.subjectName.localeCompare(b.subjectName),
    );

    let selected =
      (options.subjectId
        ? schemes.find((s) => s.subjectId === options.subjectId)
        : undefined) || schemes[0];

    // If subjectId requested but only via schemeId uniqueness, still ok
    if (options.subjectId) {
      const match = schemes.find((s) => s.subjectId === options.subjectId);
      if (match) selected = match;
    }

    const armId = resolved.classArmId;
    const weeks = (selected.weeks || []).map((w) => {
      const arm = armId ? w.deliveries.find((d) => d.classArmId === armId) : null;
      const isCatchUp = isCatchUpAssessment(w.assessmentType);
      return {
        ...w,
        isDelivered: arm ? arm.status === 'DELIVERED' : w.isDelivered,
        weekStatus: arm?.status || (w.isDelivered ? 'DELIVERED' : 'PENDING'),
        stableKeys: w.topics.map((t) => t.stableKey),
        stableKey: w.topics[0]?.stableKey,
        isCatchUp,
        outsideCalendar: !isCatchUp && !w.calendarStartDate,
      };
    });

    return {
      ...selected,
      weeks,
      classArmId: armId,
      subjectName: subjectMap.get(selected.subjectId)?.name || null,
      availableSubjects: uniqueSubjects,
      calendarCoverage: coverageFromStoredWeeks(weeks),
    };
  }

  async updateWeekForSchool(
    schoolId: string,
    weekId: string,
    dto: MarkWeekDeliveredDto,
    userId: string,
  ) {
    const week = await this.prisma.schemeOfWorkWeek.findUnique({
      where: { id: weekId },
      include: { schemeOfWork: true },
    });
    if (!week) throw new NotFoundException('Week not found');
    if (week.schemeOfWork.schoolId !== schoolId) throw new ForbiddenException('Access denied');

    const teacher = await this.prisma.teacher.findFirst({
      where: { userId, schoolId },
    });

    const classArmId = dto.classArmId || week.schemeOfWork.classArmId || null;
    const persistArmDelivery = async (status: 'PENDING' | 'IN_PROGRESS' | 'DELIVERED' | 'SKIPPED' | 'COMBINED', extra: Record<string, unknown> = {}) => {
      if (!teacher || !classArmId) return;
      await this.prisma.schemeOfWorkWeekDelivery.upsert({
        where: { weekId_classArmId: { weekId, classArmId } },
        create: {
          weekId,
          classArmId,
          teacherId: teacher.id,
          status,
          ...extra,
        },
        update: { status, teacherId: teacher.id, ...extra },
      });
    };

    if (dto.weekStatus === 'SKIPPED' || dto.weekStatus === 'COMBINED') {
      await persistArmDelivery(dto.weekStatus as any, {
        combinedIntoWeekId: dto.combinedIntoWeekId || null,
      });
      if (dto.weekStatus === 'COMBINED' && dto.combinedIntoWeekId) {
        const sourceTopics = await this.prisma.schemeOfWorkWeekTopic.findMany({ where: { schemeOfWorkWeekId: weekId } });
        const destTopics = await this.prisma.schemeOfWorkWeekTopic.findMany({
          where: { schemeOfWorkWeekId: dto.combinedIntoWeekId },
          select: { stableKey: true },
        });
        const destKeys = new Set(destTopics.map((t) => t.stableKey));
        const toCopy = sourceTopics.filter((t) => !destKeys.has(t.stableKey));
        if (toCopy.length) {
          await this.prisma.schemeOfWorkWeekTopic.createMany({
            data: toCopy.map((t, i) => ({
              schemeOfWorkWeekId: dto.combinedIntoWeekId!,
              agoraTopicId: t.agoraTopicId,
              schoolTopicId: t.schoolTopicId,
              stableKey: t.stableKey,
              order: destTopics.length + i,
            })),
          });
        }
      }
      // Done: skipping or combining is this class's answer for the week. (Falling through to the
      // unmark below, as it used to, put the class straight back to PENDING.)
      if (!teacher || !classArmId) throw new BadRequestException('Only the class’s teacher can skip or combine a week for a class.');
      return week;
    }

    // Unmarking — clear delivery state, keep lesson file for history unless they clear later
    if (!dto.isDelivered) {
      await persistArmDelivery('PENDING', { deliveredAt: null, deliveryNote: null, catchUpReason: null, deliveryConfidence: 0 });
      return this.prisma.schemeOfWorkWeek.update({
        where: { id: weekId },
        data: {
          isDelivered: false,
          deliveredAt: null,
          deliveredBy: null,
          deliveryNote: null,
          catchUpReason: null,
          deliveryConfidence: 0,
          privateTeacherNotes:
            dto.privateTeacherNotes !== undefined
              ? dto.privateTeacherNotes
              : week.privateTeacherNotes,
        },
      });
    }

    const rawCurrentWeek = await this.resolveCurrentSchoolWeek(week.schemeOfWork.termId);
    const maxWeekInScheme = await this.prisma.schemeOfWorkWeek.aggregate({
      where: { schemeOfWorkId: week.schemeOfWorkId },
      _max: { weekNumber: true },
    });
    const schemeMaxWeek = maxWeekInScheme._max.weekNumber ?? rawCurrentWeek;
    const currentWeek = Math.min(rawCurrentWeek, schemeMaxWeek);
    this.assertDeliveryWindow(week.weekNumber, currentWeek, dto.catchUpReason);

    const deliveryNote =
      dto.deliveryNote !== undefined ? dto.deliveryNote.trim() : week.deliveryNote;
    const catchUpReason =
      week.weekNumber < currentWeek
        ? (dto.catchUpReason ?? week.catchUpReason)
        : null;
    const privateTeacherNotes =
      dto.privateTeacherNotes !== undefined
        ? dto.privateTeacherNotes
        : week.privateTeacherNotes;

    const confidence = this.computeDeliveryConfidence({
      isDelivered: true,
      deliveryNote,
      catchUpReason,
      lessonNoteUrl: week.lessonNoteUrl,
    });

    const updated = await this.prisma.schemeOfWorkWeek.update({
      where: { id: weekId },
      data: {
        isDelivered: true,
        deliveredAt: week.deliveredAt ?? new Date(),
        deliveredBy: teacher?.id ?? week.deliveredBy,
        deliveryNote: deliveryNote || null,
        catchUpReason,
        privateTeacherNotes,
        deliveryConfidence: confidence,
      },
    });
    await persistArmDelivery('DELIVERED', {
      deliveredAt: updated.deliveredAt,
      deliveryNote: deliveryNote || null,
      catchUpReason,
      deliveryConfidence: confidence,
    });
    return updated;
  }

  async uploadLessonNote(
    schoolId: string,
    weekId: string,
    file: Express.Multer.File,
    userId: string,
  ) {
    if (!file) throw new BadRequestException('Lesson note file is required');

    const week = await this.prisma.schemeOfWorkWeek.findUnique({
      where: { id: weekId },
      include: { schemeOfWork: true },
    });
    if (!week) throw new NotFoundException('Week not found');
    if (week.schemeOfWork.schoolId !== schoolId) throw new ForbiddenException('Access denied');

    const teacher = await this.prisma.teacher.findFirst({
      where: { userId, schoolId },
    });

    const folder = `agora/schools/${schoolId}/scheme-of-work/${week.schemeOfWorkId}/weeks`;
    const publicId = `week-${week.weekNumber}-lesson-${Date.now()}`;
    const { url, publicId: storedPublicId } = await this.cloudinaryService.uploadRawFile(
      file,
      folder,
      publicId,
    );

    // Replace previous file if any
    if (week.lessonNotePublicId) {
      try {
        await this.cloudinaryService.deleteRawFile(week.lessonNotePublicId);
      } catch {
        this.logger.warn(`Failed to delete old lesson note ${week.lessonNotePublicId}`);
      }
    }

    const confidence = this.computeDeliveryConfidence({
      isDelivered: week.isDelivered,
      deliveryNote: week.deliveryNote,
      catchUpReason: week.catchUpReason,
      lessonNoteUrl: url,
    });

    return this.prisma.schemeOfWorkWeek.update({
      where: { id: weekId },
      data: {
        lessonNoteUrl: url,
        lessonNotePublicId: storedPublicId,
        lessonNoteFileName: file.originalname,
        deliveryConfidence: confidence,
        // Uploading evidence after the fact still counts toward audit trail
        deliveredBy: week.deliveredBy ?? teacher?.id ?? null,
      },
    });
  }

  computeDeliveryConfidence(input: {
    isDelivered: boolean;
    deliveryNote?: string | null;
    catchUpReason?: SchemeDeliveryCatchUpReason | null;
    lessonNoteUrl?: string | null;
  }): number {
    if (!input.isDelivered) return 0;
    let score = CONFIDENCE.ATTESTATION;
    if (input.deliveryNote && input.deliveryNote.trim().length >= 10) {
      score += CONFIDENCE.DELIVERY_NOTE;
    }
    if (input.catchUpReason) {
      score += CONFIDENCE.CATCH_UP_REASON;
    }
    if (input.lessonNoteUrl) {
      score += CONFIDENCE.LESSON_FILE;
    }
    return Math.min(100, score);
  }

  private async resolveCurrentSchoolWeek(termId: string): Promise<number> {
    const term = await this.prisma.term.findUnique({
      where: { id: termId },
      select: {
        startDate: true,
        endDate: true,
        status: true,
        halfTermStart: true,
        halfTermEnd: true,
        academicSession: { select: { schoolId: true } },
      },
    });
    if (!term?.startDate || !term?.endDate) {
      throw new BadRequestException('Cannot verify delivery window: term dates are missing');
    }

    const now = new Date();
    const termStart = new Date(term.startDate);
    const termEnd = new Date(term.endDate);
    const halfTerm = buildHalfTermRange(term.halfTermStart, term.halfTermEnd);
    const schoolId = term.academicSession?.schoolId;
    const days = schoolId
      ? await this.schoolSettingsService.getWorkingDays(schoolId)
      : null;
    const teaching = getTeachingWeekInfo(termStart, termEnd, now, {
      workingDays: days?.length ? days : DEFAULT_WORKING_DAYS,
      nonInstructionalRanges: halfTerm ? [halfTerm] : [],
    });

    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const startOfEnd = new Date(termEnd);
    startOfEnd.setHours(0, 0, 0, 0);
    const isPastEnd = startOfToday.getTime() > startOfEnd.getTime();

    if (isPastEnd) {
      return teaching.totalTeachingWeeks;
    }
    // Term not started yet: no week is due, so none can be marked taught
    const startOfStart = new Date(termStart);
    startOfStart.setHours(0, 0, 0, 0);
    if (startOfToday.getTime() < startOfStart.getTime()) {
      return 0;
    }

    const msPerWeek = 7 * 24 * 60 * 60 * 1000;
    let currentWeek = Math.max(
      1,
      Math.floor((now.getTime() - termStart.getTime()) / msPerWeek) + 1,
    );
    const totalWeeks = Math.max(
      1,
      Math.ceil((termEnd.getTime() - termStart.getTime()) / msPerWeek),
    );
    currentWeek = Math.min(currentWeek, totalWeeks);

    if (teaching.currentTeachingWeek != null) {
      return Math.min(currentWeek, teaching.currentTeachingWeek);
    }

    return currentWeek;
  }

  private assertDeliveryWindow(
    weekNumber: number,
    currentWeek: number,
    catchUpReason?: SchemeDeliveryCatchUpReason | null,
  ) {
    if (currentWeek === 0) {
      throw new BadRequestException('The term has not started yet. Weeks can be marked once they are taught.');
    }
    if (weekNumber > currentWeek) {
      throw new BadRequestException(
        `Week ${weekNumber} is in the future (school is on week ${currentWeek}). You cannot mark it delivered yet.`,
      );
    }
    if (weekNumber < currentWeek && !catchUpReason) {
      throw new BadRequestException(
        `Week ${weekNumber} is past (school is on week ${currentWeek}). Choose a catch-up reason (MISSED, CATCH_UP, or COMBINED).`,
      );
    }
  }

  private async resolveClassScope(
    schoolId: string,
    classId: string,
  ): Promise<{ classLevelId: string | null; classArmId: string | null; classId: string | null }> {
    const classArm = await this.prisma.classArm.findUnique({
      where: { id: classId },
      select: { id: true, classLevelId: true, classLevel: { select: { schoolId: true } } },
    });
    if (classArm) {
      // ClassArm has no schoolId — verify via classLevel
      const level = await this.prisma.classLevel.findFirst({
        where: { id: classArm.classLevelId, schoolId },
        select: { id: true },
      });
      if (!level) throw new NotFoundException('Class arm not found in this school');
      return { classLevelId: classArm.classLevelId, classArmId: classArm.id, classId: null };
    }

    const classRecord = await this.prisma.class.findFirst({
      where: { id: classId, schoolId },
      select: { id: true, classLevel: true, type: true },
    });
    if (!classRecord) throw new NotFoundException('Class not found in this school');

    if (classRecord.type !== 'TERTIARY' && classRecord.classLevel) {
      const level = await this.prisma.classLevel.findFirst({
        where: { schoolId, name: classRecord.classLevel, type: classRecord.type },
        select: { id: true },
      });
      if (level) {
        return { classLevelId: level.id, classArmId: null, classId: classRecord.id };
      }
    }

    return { classLevelId: null, classArmId: null, classId: classRecord.id };
  }

  async markWeekDelivered(schoolId: string, weekId: string, dto: MarkWeekDeliveredDto, teacherUserId: string) {
    await this.assertTeacherMarksOwnClass(schoolId, weekId, dto.classArmId, teacherUserId);
    // Same rules as class-detail UI path
    return this.updateWeekForSchool(schoolId, weekId, dto, teacherUserId);
  }

  /**
   * A teacher may only mark weeks for a class they teach (subject assignment or form teacher, the same
   * rule as reading it), and only for a class the scheme covers.
   */
  private async assertTeacherMarksOwnClass(schoolId: string, weekId: string, classArmId: string | undefined, teacherUserId: string) {
    const [week, teacher] = await Promise.all([
      this.prisma.schemeOfWorkWeek.findUnique({
        where: { id: weekId },
        select: { schemeOfWork: { select: { schoolId: true, classLevelId: true, classArmId: true } } },
      }),
      this.prisma.teacher.findFirst({ where: { userId: teacherUserId, schoolId }, select: { id: true } }),
    ]);
    if (!week || week.schemeOfWork.schoolId !== schoolId) throw new NotFoundException('Week not found');
    if (!teacher) throw new ForbiddenException('Teacher profile not found');
    const armId = classArmId || week.schemeOfWork.classArmId;
    if (!armId) throw new BadRequestException('Say which class this week is for.');

    const [arm, assignment] = await Promise.all([
      this.prisma.classArm.findFirst({
        where: { id: armId, classLevel: { schoolId } },
        select: { classLevelId: true, classTeacherId: true },
      }),
      this.prisma.classTeacher.findFirst({ where: { teacherId: teacher.id, classArmId: armId }, select: { id: true } }),
    ]);
    if (!arm) throw new NotFoundException('Class not found in this school');
    const covers = week.schemeOfWork.classArmId ? week.schemeOfWork.classArmId === armId : week.schemeOfWork.classLevelId === arm.classLevelId;
    if (!covers) throw new BadRequestException('This scheme is not for that class.');
    if (!assignment && arm.classTeacherId !== teacher.id) throw new ForbiddenException('You are not assigned to this class');
  }

  // ==========================================
  // STUDENT APIs
  // ==========================================

  async getSchemeForStudentClassScope(schoolId: string, classId: string, termId: string, studentUserId: string) {
    // Students only see PUBLISHED schemes.
    const student = await this.prisma.student.findUnique({ where: { userId: studentUserId } });
    if (!student) throw new ForbiddenException('Student profile not found');

    const resolved = await this.resolveClassScope(schoolId, classId);

    const enrollments = await this.prisma.enrollment.findMany({
      where: {
        studentId: student.id,
        schoolId,
        OR: [
          ...(resolved.classArmId ? [{ classArmId: resolved.classArmId }] : []),
          ...(resolved.classId ? [{ classId: resolved.classId }] : []),
          { classId },
        ],
      },
    });
    if (enrollments.length === 0) throw new ForbiddenException('Student not enrolled in this class');

    const schemes = await this.prisma.schemeOfWork.findMany({
      where: {
        schoolId,
        termId,
        status: SchemeOfWorkStatus.PUBLISHED,
        OR: [
          ...(resolved.classLevelId ? [{ classLevelId: resolved.classLevelId }] : []),
          ...(resolved.classArmId ? [{ classArmId: resolved.classArmId }] : []),
          ...(resolved.classId ? [{ classId: resolved.classId }] : []),
        ],
      },
      include: {
        weeks: {
          orderBy: { weekNumber: 'asc' },
          select: {
            id: true,
            weekNumber: true,
            topic: true,
            subTopics: true,
            studentFriendlyOutcomes: true,
            suggestedActivities: true,
            resources: true,
            assessmentType: true,
            isDelivered: true,
            deliveredAt: true,
          },
        },
      },
    });

    return schemes;
  }
}
