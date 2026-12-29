import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ClassResultStatus, Prisma, ResultSheetStatus, ResultsReleaser } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { SchoolSettingsService } from '../school-settings/school-settings.service';
import { NotificationService } from '../notification/notification.service';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { Workbook } from 'exceljs';
import { Readable } from 'stream';
import {
  bandsFor,
  calculateClassResults,
  ClassResultData,
  DEFAULT_PRINCIPAL_BANDS,
  fallbackColumns,
  GradingInput,
  isSharedPosition,
  principalCommentFor,
  ResultColumn,
  ScoreRow,
} from './result-calculator';

/** Subject-plan kinds a student may or may not take (the rest are compulsory for the level). */
const CHOICE_KINDS = ['ELECTIVE', 'TRADE', 'FAITH', 'LANGUAGE', 'OPTIONAL'];

/** An assessment the teacher chose to leave out of results (null means not decided yet). */
export const NOT_COUNTED = 'none';
const TEMPLATE_TAG = 'schoolbud-sheet';
const TEMPLATE_HEADER_ROW = 5;
const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

export type CellInput = { enrollmentId: string; columnKey: string; score: number | null; absent?: boolean };

type Actor = { userId: string; isAdmin: boolean; teacherId: string | null };

export interface ArmContext {
  schoolId: string;
  term: { id: string; name: string; academicSessionId: string; sessionName: string; endDate: Date; nextTermBegins: Date | null; resultsReleaseAt: Date | null };
  arm: { id: string; name: string; levelId: string; levelName: string; levelType: string; classTeacherId: string | null; trackSubjectIds: string[] };
  students: { enrollmentId: string; studentId: string; userId: string; name: string; publicId: string | null; gender: string | null }[];
  subjects: { id: string; name: string; teacherIds: string[] }[];
  /** Names of the subject teachers above, loaded with them. */
  teacherNames?: Map<string, string>;
  subjectsByStudent: Map<string, string[]>;
  columnsBySubject: Map<string, { columns: ResultColumn[]; fallback: boolean }>;
  grades: (ScoreRow & { id: string; assessmentId: string | null; teacherId: string })[];
  awaitingReview: { assessmentId: string; title: string; subjectId: string; studentId: string; columnKey: string | null }[];
  unplacedAssessments: { id: string; title: string; subjectId: string; type: string; maxScore: number }[];
  sheets: Map<string, { status: ResultSheetStatus; returnReason: string | null; submittedAt: Date | null }>;
  classResult: { status: ClassResultStatus; checkedAt: Date | null; releasedAt: Date | null; studentsNotifiedAt: Date | null; reopenReason: string | null } | null;
  reports: Map<string, { formTeacherComment: string | null; principalComment: string | null }>;
  attendance: Map<string, { present: number; marked: number }>;
  grading: GradingInput & { showPositions: boolean; principalBands: { min: number; comment: string }[]; gradeLockDaysAfterTermEnd: number; releaser: ResultsReleaser };
}

@Injectable()
export class ResultsService {
  private readonly logger = new Logger(ResultsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SchoolSettingsService,
    private readonly notifications: NotificationService,
  ) {}

  // ── Who is asking ──────────────────────────────────────────────────────────

  private async actor(schoolId: string, user: UserWithContext): Promise<Actor> {
    const isAdmin = user.role === 'SCHOOL_ADMIN' || user.role === 'SUPER_ADMIN';
    if (isAdmin) return { userId: user.id, isAdmin, teacherId: null };
    if (user.role !== 'TEACHER') throw new ForbiddenException('Only staff can work on results');
    // Sign-in already loaded this user's teacher profiles; a trip to the database only when it's not there
    const loaded = (user as { teacherProfiles?: Array<{ id: string; schoolId: string }> }).teacherProfiles?.find((t) => t.schoolId === schoolId);
    const teacher = loaded ?? (await this.prisma.teacher.findFirst({ where: { userId: user.id, schoolId }, select: { id: true } }));
    if (!teacher) throw new ForbiddenException('You are not a teacher at this school');
    return { userId: user.id, isAdmin: false, teacherId: teacher.id };
  }

  private requireAdmin(a: Actor) {
    if (!a.isAdmin) throw new ForbiddenException('Only the principal or a results admin can do this');
  }

  /**
   * Form teachers recorded the older way, as the arm's primary teacher row with no subject (as the
   * class page reads them, class-teaching.service): only for arms whose classTeacherId is empty.
   */
  private async formTeacherFromRows(armIds: string[]) {
    const rows = await this.prisma.classTeacher.findMany({
      where: { classArmId: { in: armIds }, isPrimary: true, subjectId: null },
      orderBy: { createdAt: 'desc' },
      select: { classArmId: true, teacherId: true },
    });
    const out = new Map<string, string>();
    for (const r of rows) if (r.classArmId && !out.has(r.classArmId)) out.set(r.classArmId, r.teacherId);
    return out;
  }

  /**
   * The subjects a Primary class teacher scores without being assigned them one by one: every
   * subject in the class's plan that no specialist teacher has for this session.
   */
  private async primaryClassSubjects(schoolId: string, teacherId: string, armIds: string[], sessionId: string) {
    if (!armIds.length) return [];
    const [arms, plan, specialists] = await Promise.all([
      this.prisma.classArm.findMany({ where: { id: { in: armIds }, classLevel: { type: 'PRIMARY' } }, select: { id: true, classLevelId: true } }),
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, classLevel: { type: 'PRIMARY', classArms: { some: { id: { in: armIds } } } } },
        select: { classLevelId: true, subjectId: true, subject: { select: { name: true } } },
      }),
      this.prisma.classTeacher.findMany({
        where: { classArmId: { in: armIds }, subjectId: { not: null }, teacherId: { not: teacherId }, OR: [{ sessionId: null }, { sessionId }] },
        select: { classArmId: true, subjectId: true },
      }),
    ]);
    const specialist = new Set(specialists.map((r) => `${r.classArmId}:${r.subjectId}`));
    return arms.flatMap((arm) =>
      plan
        .filter((p) => p.classLevelId === arm.classLevelId && !specialist.has(`${arm.id}:${p.subjectId}`))
        .map((p) => ({ classArmId: arm.id as string | null, subjectId: p.subjectId as string | null, sessionId: null as string | null, subjectRef: { name: p.subject.name } })),
    );
  }

  /** The active arms this teacher is form teacher of, recorded either way. */
  private async formArmsOf(teacherId: string) {
    const legacy = { isPrimary: true, subjectId: null };
    const [direct, rows] = await Promise.all([
      this.prisma.classArm.findMany({ where: { classTeacherId: teacherId, isActive: true }, select: { id: true } }),
      // Every old-style row on the arms where this teacher has one, so another teacher's newer row can win
      this.prisma.classTeacher.findMany({
        where: { ...legacy, classArm: { isActive: true, classTeacherId: null, classTeachers: { some: { teacherId, ...legacy } } } },
        orderBy: { createdAt: 'desc' },
        select: { classArmId: true, teacherId: true },
      }),
    ]);
    const winners = new Map<string, string>();
    for (const r of rows) if (r.classArmId && !winners.has(r.classArmId)) winners.set(r.classArmId, r.teacherId);
    return [...direct, ...[...winners].filter(([, t]) => t === teacherId).map(([id]) => ({ id }))];
  }

  private isFormTeacher(a: Actor, ctx: ArmContext) {
    return !!a.teacherId && ctx.arm.classTeacherId === a.teacherId;
  }

  /** Admins always can; the form teacher can when the school lets form teachers release this section. */
  private canRelease(a: Actor, ctx: ArmContext) {
    return a.isAdmin || (ctx.grading.releaser === ResultsReleaser.FORM_TEACHER && this.isFormTeacher(a, ctx));
  }

  /**
   * When a release reaches students: now, or the term's release date when that is later.
   * The date only holds back a class whose students haven't seen a card yet; a re-release after a reopen goes out at once.
   */
  private visibleFrom(ctx: ArmContext, now: Date) {
    const hold = ctx.term.resultsReleaseAt;
    return hold && hold > now && !ctx.classResult?.studentsNotifiedAt ? hold : now;
  }

  /**
   * Who enters scores: the subject teacher for this arm, or the class teacher in a primary class.
   * Admins don't enter or change scores; they release what the form teacher has checked.
   */
  private canEditSubject(a: Actor, ctx: ArmContext, subjectId: string) {
    if (!a.teacherId) return false;
    if (ctx.arm.levelType === 'PRIMARY' && ctx.arm.classTeacherId === a.teacherId) return true;
    return !!ctx.subjects.find((s) => s.id === subjectId)?.teacherIds.includes(a.teacherId);
  }

  // ── Loading an arm ─────────────────────────────────────────────────────────

  /** The grading policy, read straight; the settings service only when it hasn't been made yet. */
  private async policyFor(schoolId: string) {
    return (await this.prisma.gradingPolicy.findUnique({ where: { schoolId } })) ?? this.settings.getGradingPolicy(schoolId);
  }

  async loadArm(
    schoolId: string,
    termId: string,
    armId: string,
    preloadedPolicy?: Awaited<ReturnType<SchoolSettingsService['getGradingPolicy']>>,
  ): Promise<ArmContext> {
    const [term, arm, policy, enrollmentRows, legacyForm] = await Promise.all([
      this.prisma.term.findFirst({
        where: { id: termId, academicSession: { schoolId } },
        select: { id: true, name: true, startDate: true, endDate: true, nextTermBegins: true, resultsReleaseAt: true, academicSessionId: true, academicSession: { select: { name: true } } },
      }),
      this.prisma.classArm.findFirst({
        where: { id: armId, classLevel: { schoolId } },
        select: {
          id: true, name: true, classTeacherId: true,
          track: { select: { subjectIds: true } },
          classLevel: { select: { id: true, name: true, type: true } },
        },
      }),
      preloadedPolicy ?? this.policyFor(schoolId),
      this.prisma.enrollment.findMany({
        where: { schoolId, classArmId: armId, OR: [{ termId }, { termId: null, isActive: true }] },
        select: {
          id: true, termId: true,
          student: { select: { id: true, userId: true, firstName: true, lastName: true, publicId: true, gender: true } },
        },
      }),
      this.formTeacherFromRows([armId]),
    ]);
    if (!term) throw new NotFoundException('Term not found');
    if (!arm) throw new NotFoundException('Class not found');
    // One enrollment per student, preferring the one made for this term
    const byStudent = new Map<string, (typeof enrollmentRows)[number]>();
    for (const e of enrollmentRows) {
      const seen = byStudent.get(e.student.id);
      if (!seen || (!seen.termId && e.termId)) byStudent.set(e.student.id, e);
    }
    const enrollments = [...byStudent.values()].sort((a, b) =>
      `${a.student.lastName} ${a.student.firstName}`.localeCompare(`${b.student.lastName} ${b.student.firstName}`),
    );
    const enrollmentIds = enrollments.map((e) => e.id);
    const studentIds = enrollments.map((e) => e.student.id);

    const [plan, assigned, blockOptions, choices, templates, grades, sheets, classResult, reports, attendance, assessments] = await Promise.all([
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, classLevelId: arm.classLevel.id },
        select: { subjectId: true, kind: true, subject: { select: { name: true } } },
      }),
      this.prisma.classTeacher.findMany({
        where: { classArmId: armId, subjectId: { not: null }, OR: [{ sessionId: term.academicSessionId }, { sessionId: null }] },
        select: { subjectId: true, teacherId: true, subjectRef: { select: { name: true } }, teacher: { select: { firstName: true, lastName: true } } },
      }),
      this.prisma.optionBlockOption.findMany({
        where: { block: { schoolId, classLevelId: arm.classLevel.id } },
        select: { subjectId: true, teacherId: true, subject: { select: { name: true } }, teacher: { select: { firstName: true, lastName: true } } },
      }),
      this.prisma.studentSubjectChoice.findMany({
        where: { schoolId, academicSessionId: term.academicSessionId, studentId: { in: studentIds } },
        select: { studentId: true, subjectId: true },
      }),
      this.prisma.assessmentTemplate.findMany({
        where: { schoolId, isActive: true, OR: [{ schoolType: null }, { schoolType: arm.classLevel.type }] },
        orderBy: [{ sequence: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true, subjectId: true, gradeType: true, maxScore: true, weight: true },
      }),
      this.prisma.grade.findMany({
        where: { enrollmentId: { in: enrollmentIds }, termId },
        select: {
          id: true, enrollmentId: true, subjectId: true, subject: true, assessmentName: true, gradeType: true, score: true, maxScore: true,
          isAbsent: true, assessmentId: true, teacherId: true, assessment: { select: { resultColumnKey: true } },
        },
      }),
      this.prisma.resultSheet.findMany({ where: { termId, classArmId: armId } }),
      this.prisma.classResult.findUnique({ where: { termId_classArmId: { termId, classArmId: armId } } }),
      this.prisma.studentTermReport.findMany({ where: { termId, enrollmentId: { in: enrollmentIds } } }),
      this.prisma.attendance.groupBy({
        by: ['enrollmentId', 'status'],
        where: { enrollmentId: { in: enrollmentIds }, date: { gte: term.startDate, lte: term.endDate } },
        _count: { _all: true },
      }),
      this.prisma.assessment.findMany({
        where: { schoolId, termId, OR: [{ classArmId: armId }, { classArmId: null, classId: null }], status: { not: 'DRAFT' } },
        select: {
          id: true, title: true, subjectId: true, type: true, maxScore: true, resultColumnKey: true,
          submissions: { where: { status: { not: 'GRADED' }, studentId: { in: studentIds } }, select: { studentId: true } },
        },
      }),
    ]);

    // Subjects: the level plan when it exists, else whatever has a teacher in this arm or marks
    const subjectIdsInPlay = new Set<string>();
    const compulsory = plan.filter((p) => !CHOICE_KINDS.includes(p.kind)).map((p) => p.subjectId);
    const choiceSubjects = new Set(plan.filter((p) => CHOICE_KINDS.includes(p.kind)).map((p) => p.subjectId));
    const choicesByStudent = new Map<string, string[]>();
    for (const c of choices) choicesByStudent.set(c.studentId, [...(choicesByStudent.get(c.studentId) ?? []), c.subjectId]);

    const subjectsByStudent = new Map<string, string[]>();
    for (const e of enrollments) {
      let list: string[];
      if (plan.length) {
        const own = choicesByStudent.get(e.student.id);
        const electives = own ?? arm.track?.subjectIds ?? [];
        list = [...compulsory, ...electives.filter((s) => choiceSubjects.has(s))];
      } else {
        list = [...new Set([...assigned.map((a) => a.subjectId!), ...grades.filter((g) => g.enrollmentId === e.id).map((g) => g.subjectId!)])];
      }
      list = [...new Set(list.filter(Boolean))];
      list.forEach((s) => subjectIdsInPlay.add(s));
      subjectsByStudent.set(e.id, list);
    }

    // Names come with the rows above; only look up the odd subject none of them named
    const names = new Map<string, string>();
    plan.forEach((x) => names.set(x.subjectId, x.subject.name));
    assigned.forEach((x) => x.subjectRef && names.set(x.subjectId!, x.subjectRef.name));
    blockOptions.forEach((x) => names.set(x.subjectId, x.subject.name));
    grades.forEach((g) => g.subjectId && g.subject && !names.has(g.subjectId) && names.set(g.subjectId, g.subject));
    const unnamed = [...subjectIdsInPlay].filter((id) => !names.has(id));
    if (unnamed.length) {
      const rows = await this.prisma.subject.findMany({ where: { id: { in: unnamed } }, select: { id: true, name: true } });
      rows.forEach((r) => names.set(r.id, r.name));
    }
    const subjectRows = [...subjectIdsInPlay]
      .filter((id) => names.has(id))
      .map((id) => ({ id, name: names.get(id)! }))
      .sort((x, y) => x.name.localeCompare(y.name));
    const teacherIdsFor = (subjectId: string) => [
      ...new Set([
        ...assigned.filter((a) => a.subjectId === subjectId).map((a) => a.teacherId),
        ...blockOptions.filter((o) => o.subjectId === subjectId && o.teacherId).map((o) => o.teacherId!),
      ]),
    ];

    const grading = {
      scale: policy.gradeScaleType,
      customBands: (policy.gradeScaleBands as any) ?? null,
      caWeight: Number(policy.defaultCaWeight),
      examWeight: Number(policy.defaultExamWeight),
      showPositions: policy.showPositions,
      principalBands: ((policy.principalCommentBands as any) ?? null) || DEFAULT_PRINCIPAL_BANDS,
      gradeLockDaysAfterTermEnd: policy.gradeLockDaysAfterTermEnd ?? 7,
      releaser:
        (arm.classLevel.type === 'PRIMARY' ? policy.primaryResultsReleaser : policy.secondaryResultsReleaser) ?? ResultsReleaser.ADMIN,
    };

    const columnsBySubject = new Map<string, { columns: ResultColumn[]; fallback: boolean }>();
    const useTemplates = policy.templatesMode === 'SCHOOL_TEMPLATES';
    for (const s of subjectRows) {
      const own = useTemplates ? templates.filter((t) => t.subjectId === s.id) : [];
      const picked = own.length ? own : useTemplates ? templates.filter((t) => !t.subjectId) : [];
      if (!picked.length) {
        columnsBySubject.set(s.id, { columns: fallbackColumns(grading), fallback: true });
        continue;
      }
      // Weights as the school set them, or the max scores, scaled so the subject totals 100
      const raw = picked.map((t) => {
        const w = t.weight != null ? Number(t.weight) : NaN;
        return Number.isFinite(w) && w > 0 ? (w <= 1 ? w * 100 : w) : Number(t.maxScore);
      });
      const sum = raw.reduce((a, b) => a + b, 0) || 1;
      columnsBySubject.set(s.id, {
        fallback: false,
        columns: picked.map((t, i) => ({
          key: t.id,
          name: t.name,
          weight: Math.round((raw.at(i)! / sum) * 10000) / 100,
          gradeType: t.gradeType as ResultColumn['gradeType'],
        })),
      });
    }

    const studentOfEnrollment = new Map(enrollments.map((e) => [e.student.id, e.id]));
    const att = new Map<string, { present: number; marked: number }>();
    for (const row of attendance) {
      const cur = att.get(row.enrollmentId) ?? { present: 0, marked: 0 };
      cur.marked += row._count._all;
      if (row.status === 'PRESENT' || row.status === 'LATE') cur.present += row._count._all;
      att.set(row.enrollmentId, cur);
    }

    return {
      schoolId,
      term: {
        id: term.id, name: term.name, academicSessionId: term.academicSessionId, sessionName: term.academicSession.name,
        endDate: term.endDate, nextTermBegins: term.nextTermBegins, resultsReleaseAt: term.resultsReleaseAt,
      },
      arm: {
        id: arm.id, name: arm.name, levelId: arm.classLevel.id, levelName: arm.classLevel.name, levelType: arm.classLevel.type,
        classTeacherId: arm.classTeacherId ?? legacyForm.get(arm.id) ?? null,
        trackSubjectIds: arm.track?.subjectIds ?? [],
      },
      students: enrollments.map((e) => ({
        enrollmentId: e.id, studentId: e.student.id, userId: e.student.userId,
        name: `${e.student.firstName} ${e.student.lastName}`.trim(), publicId: e.student.publicId, gender: e.student.gender,
      })),
      subjects: subjectRows.map((s) => ({ id: s.id, name: s.name, teacherIds: teacherIdsFor(s.id) })),
      teacherNames: new Map(
        [...assigned, ...blockOptions]
          .filter((x) => x.teacherId && x.teacher)
          .map((x) => [x.teacherId!, `${x.teacher!.firstName} ${x.teacher!.lastName}`.trim()]),
      ),
      subjectsByStudent,
      columnsBySubject,
      grades: grades
        .filter((g) => g.subjectId)
        .map((g) => ({
          id: g.id, enrollmentId: g.enrollmentId, subjectId: g.subjectId!, assessmentName: g.assessmentName, gradeType: g.gradeType,
          score: Number(g.score), maxScore: Number(g.maxScore), isAbsent: g.isAbsent, assessmentId: g.assessmentId,
          teacherId: g.teacherId, columnKey: g.assessment?.resultColumnKey ?? null,
        })),
      awaitingReview: assessments
        .filter((a) => a.resultColumnKey && a.resultColumnKey !== NOT_COUNTED)
        .flatMap((a) =>
          a.submissions
            .filter((s) => studentOfEnrollment.has(s.studentId))
            .map((s) => ({ assessmentId: a.id, title: a.title, subjectId: a.subjectId, studentId: s.studentId, columnKey: a.resultColumnKey })),
        ),
      unplacedAssessments: assessments
        .filter((a) => !a.resultColumnKey && subjectIdsInPlay.has(a.subjectId))
        .map((a) => ({ id: a.id, title: a.title, subjectId: a.subjectId, type: a.type, maxScore: Number(a.maxScore) })),
      sheets: new Map(sheets.map((s) => [s.subjectId, { status: s.status, returnReason: s.returnReason, submittedAt: s.submittedAt }])),
      classResult: classResult
        ? {
            status: classResult.status, checkedAt: classResult.checkedAt, releasedAt: classResult.releasedAt,
            studentsNotifiedAt: classResult.studentsNotifiedAt, reopenReason: classResult.reopenReason,
          }
        : null,
      reports: new Map(reports.map((r) => [r.enrollmentId, { formTeacherComment: r.formTeacherComment, principalComment: r.principalComment }])),
      attendance: att,
      grading,
    };
  }

  calculate(ctx: ArmContext): ClassResultData {
    return calculateClassResults({
      enrollmentIds: ctx.students.map((s) => s.enrollmentId),
      subjectsByStudent: ctx.subjectsByStudent,
      columnsBySubject: ctx.columnsBySubject,
      // Hand-entered marks and reviewed assessment marks; assessments set to "doesn't count" stay out
      scores: ctx.grades.filter((g) => !g.assessmentId || (g.columnKey && g.columnKey !== NOT_COUNTED)),
      grading: ctx.grading,
    });
  }

  private sheetStatus(ctx: ArmContext, subjectId: string): ResultSheetStatus {
    return ctx.sheets.get(subjectId)?.status ?? ResultSheetStatus.OPEN;
  }

  private released(ctx: ArmContext) {
    return ctx.classResult?.status === ClassResultStatus.RELEASED;
  }

  private locked(ctx: ArmContext) {
    if (this.released(ctx)) return 'This class has been released. The principal can reopen it.';
    const lockAt = new Date(ctx.term.endDate.getTime() + ctx.grading.gradeLockDaysAfterTermEnd * 86_400_000);
    if (Date.now() > lockAt.getTime()) return 'Score entry for this term has closed.';
    return null;
  }

  // ── Views ──────────────────────────────────────────────────────────────────

  /**
   * Every arm of the term's school type, with how far its results have got.
   * Loaded in one batch (not class by class) so a big school stays quick.
   */
  async overview(schoolId: string, termId: string, user: UserWithContext) {
    const a = await this.actor(schoolId, user);
    this.requireAdmin(a);
    const [term, policy] = await Promise.all([
      this.prisma.term.findFirst({
        where: { id: termId, academicSession: { schoolId } },
        select: { id: true, academicSessionId: true, resultsReleaseAt: true, academicSession: { select: { schoolType: true } } },
      }),
      this.policyFor(schoolId),
    ]);
    if (!term) throw new NotFoundException('Term not found');
    const levelType = term.academicSession.schoolType;
    // A term on a shared calendar covers both sections, which may release differently
    const releasers = [
      ...new Set(
        [levelType !== 'SECONDARY' ? policy.primaryResultsReleaser : null, levelType !== 'PRIMARY' ? policy.secondaryResultsReleaser : null].filter(Boolean),
      ),
    ];
    const arms = await this.prisma.classArm.findMany({
      where: { isActive: true, classLevel: { schoolId, isActive: true, ...(levelType ? { type: levelType as any } : {}) } },
      select: {
        id: true, name: true, classLevelId: true, track: { select: { subjectIds: true } },
        classLevel: { select: { name: true, level: true } },
        classTeacher: { select: { firstName: true, lastName: true } },
      },
      orderBy: [{ classLevel: { level: 'asc' } }, { name: 'asc' }],
    });
    const armIds = arms.map((x) => x.id);
    const [enrollRows, plan, assigned, sheets, results, legacyForm] = await Promise.all([
      this.prisma.enrollment.findMany({
        where: { schoolId, classArmId: { in: armIds }, OR: [{ termId }, { termId: null, isActive: true }] },
        select: { id: true, termId: true, classArmId: true, studentId: true },
      }),
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, classLevelId: { in: [...new Set(arms.map((x) => x.classLevelId))] } },
        select: { classLevelId: true, subjectId: true, kind: true },
      }),
      this.prisma.classTeacher.findMany({
        where: { classArmId: { in: armIds }, subjectId: { not: null }, OR: [{ sessionId: term.academicSessionId }, { sessionId: null }] },
        select: { classArmId: true, subjectId: true },
      }),
      this.prisma.resultSheet.findMany({ where: { termId, classArmId: { in: armIds } }, select: { classArmId: true, subjectId: true, status: true } }),
      this.prisma.classResult.findMany({
        where: { termId, classArmId: { in: armIds } },
        select: { classArmId: true, status: true, releasedAt: true, studentsNotifiedAt: true },
      }),
      // Older classes name their form teacher in a ClassTeacher row instead of on the arm
      this.prisma.classTeacher.findMany({
        where: { classArmId: { in: arms.filter((x) => !x.classTeacher).map((x) => x.id) }, isPrimary: true, subjectId: null },
        orderBy: { createdAt: 'desc' },
        select: { classArmId: true, teacher: { select: { firstName: true, lastName: true } } },
      }),
    ]);
    const legacyFormByArm = new Map<string, { firstName: string; lastName: string }>();
    for (const r of legacyForm) if (r.classArmId && !legacyFormByArm.has(r.classArmId)) legacyFormByArm.set(r.classArmId, r.teacher);
    // One enrollment per student per arm, preferring this term's
    const enrollByKey = new Map<string, (typeof enrollRows)[number]>();
    for (const e of enrollRows) {
      const k = `${e.classArmId}:${e.studentId}`;
      const seen = enrollByKey.get(k);
      if (!seen || (!seen.termId && e.termId)) enrollByKey.set(k, e);
    }
    const enrollments = [...enrollByKey.values()];
    const [choices, comments] = await Promise.all([
      this.prisma.studentSubjectChoice.findMany({
        where: { schoolId, academicSessionId: term.academicSessionId, studentId: { in: enrollments.map((e) => e.studentId) } },
        select: { studentId: true, subjectId: true },
      }),
      this.prisma.studentTermReport.findMany({
        where: { termId, enrollmentId: { in: enrollments.map((e) => e.id) }, formTeacherComment: { not: null } },
        select: { enrollmentId: true, formTeacherComment: true },
      }),
    ]);
    const choicesByStudent = new Map<string, string[]>();
    for (const c of choices) choicesByStudent.set(c.studentId, [...(choicesByStudent.get(c.studentId) ?? []), c.subjectId]);
    const commented = new Set(comments.filter((c) => c.formTeacherComment?.trim()).map((c) => c.enrollmentId));

    return {
      releaseAt: term.resultsReleaseAt,
      releaseBy: releasers.length === 1 ? releasers[0] : 'MIXED',
      arms: arms.map((arm) => {
        const studentsHere = enrollments.filter((e) => e.classArmId === arm.id);
        const levelPlan = plan.filter((x) => x.classLevelId === arm.classLevelId);
        const subjects = new Set<string>();
        if (levelPlan.length) {
          const compulsory = levelPlan.filter((x) => !CHOICE_KINDS.includes(x.kind)).map((x) => x.subjectId);
          const choiceSubjects = new Set(levelPlan.filter((x) => CHOICE_KINDS.includes(x.kind)).map((x) => x.subjectId));
          for (const e of studentsHere) {
            compulsory.forEach((id) => subjects.add(id));
            (choicesByStudent.get(e.studentId) ?? arm.track?.subjectIds ?? []).filter((id) => choiceSubjects.has(id)).forEach((id) => subjects.add(id));
          }
        } else if (studentsHere.length) {
          assigned.filter((x) => x.classArmId === arm.id).forEach((x) => subjects.add(x.subjectId!));
        }
        const armSheets = sheets.filter((x) => x.classArmId === arm.id && subjects.has(x.subjectId));
        const cr = results.find((x) => x.classArmId === arm.id);
        return {
          armId: arm.id,
          name: `${arm.classLevel.name} ${arm.name}`.trim(),
          formTeacher: (() => {
            const t = arm.classTeacher ?? legacyFormByArm.get(arm.id);
            return t ? `${t.firstName} ${t.lastName}`.trim() : null;
          })(),
          students: studentsHere.length,
          subjects: subjects.size,
          sheetsSubmitted: armSheets.filter((x) => x.status === 'SUBMITTED').length,
          sheetsReturned: armSheets.filter((x) => x.status === 'RETURNED').length,
          comments: studentsHere.filter((e) => commented.has(e.id)).length,
          status: cr?.status ?? 'OPEN',
          releasedAt: cr?.releasedAt ?? null,
          // Released, but waiting for the term's release date
          scheduled: cr?.status === ClassResultStatus.RELEASED && !cr.studentsNotifiedAt,
        };
      }),
    };
  }

  /** The arms a teacher works on this term: subjects they teach, and their form class. */
  async myClasses(schoolId: string, termId: string, user: UserWithContext) {
    const a = await this.actor(schoolId, user);
    if (!a.teacherId) return { arms: [] };
    const [term, allTeaching, form] = await Promise.all([
      this.prisma.term.findFirst({ where: { id: termId, academicSession: { schoolId } }, select: { academicSessionId: true } }),
      // Every session's rows, narrowed to this term's session below, so this needn't wait for the term
      this.prisma.classTeacher.findMany({
        where: { teacherId: a.teacherId, classArmId: { not: null }, subjectId: { not: null } },
        select: { classArmId: true, subjectId: true, sessionId: true, subjectRef: { select: { name: true } } },
      }),
      this.formArmsOf(a.teacherId!),
    ]);
    if (!term) throw new NotFoundException('Term not found');
    const teaching = allTeaching.filter((t) => t.sessionId === null || t.sessionId === term.academicSessionId);
    // A Primary class teacher teaches every subject in their class's plan that has no specialist
    teaching.push(...(await this.primaryClassSubjects(schoolId, a.teacherId, form.map((f) => f.id), term.academicSessionId)));
    const ids = [...new Set([...teaching.map((t) => t.classArmId!), ...form.map((f) => f.id)])];
    if (!ids.length) return { arms: [] };
    const subjectIds = [...new Set(teaching.map((t) => t.subjectId!))];

    // Everything for the progress figures in one round, not class by class
    const [arms, enrollRows, sheets, results, plan, marks, choices] = await Promise.all([
      this.prisma.classArm.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true, classLevelId: true, track: { select: { subjectIds: true } }, classLevel: { select: { name: true, level: true, type: true } } },
        orderBy: [{ classLevel: { level: 'asc' } }, { name: 'asc' }],
      }),
      this.prisma.enrollment.findMany({
        where: { schoolId, classArmId: { in: ids }, OR: [{ termId }, { termId: null, isActive: true }] },
        select: { id: true, termId: true, classArmId: true, studentId: true },
      }),
      this.prisma.resultSheet.findMany({
        where: { termId, classArmId: { in: ids } },
        select: { classArmId: true, subjectId: true, status: true, returnReason: true, submittedAt: true },
      }),
      this.prisma.classResult.findMany({ where: { termId, classArmId: { in: ids } }, select: { classArmId: true, status: true } }),
      this.prisma.subjectPlanEntry.findMany({
        where: { schoolId, subjectId: { in: subjectIds }, classLevel: { classArms: { some: { id: { in: ids } } } } },
        select: { classLevelId: true, subjectId: true, kind: true },
      }),
      this.prisma.grade.findMany({
        where: { termId, subjectId: { in: subjectIds }, enrollment: { classArmId: { in: ids } } },
        select: { enrollmentId: true, subjectId: true, assessmentId: true, assessment: { select: { resultColumnKey: true } } },
        distinct: ['enrollmentId', 'subjectId', 'assessmentId'],
      }),
      this.prisma.studentSubjectChoice.findMany({
        where: { schoolId, academicSessionId: term.academicSessionId, subjectId: { in: subjectIds }, student: { enrollments: { some: { classArmId: { in: ids } } } } },
        select: { studentId: true, subjectId: true },
      }),
    ]);

    // One enrollment per student per arm, preferring this term's
    const enrollByKey = new Map<string, (typeof enrollRows)[number]>();
    for (const e of enrollRows) {
      const k = `${e.classArmId}:${e.studentId}`;
      const seen = enrollByKey.get(k);
      if (!seen || (!seen.termId && e.termId)) enrollByKey.set(k, e);
    }
    const enrollments = [...enrollByKey.values()];
    const chose = new Set(choices.map((c) => `${c.studentId}:${c.subjectId}`));
    const studentsWithChoices = new Set(choices.map((c) => c.studentId));
    const scored = new Set(
      marks.filter((m) => !m.assessmentId || (m.assessment?.resultColumnKey && m.assessment.resultColumnKey !== NOT_COUNTED)).map((m) => `${m.enrollmentId}:${m.subjectId}`),
    );

    return {
      arms: arms.map((arm) => {
        const here = enrollments.filter((e) => e.classArmId === arm.id);
        const released = results.find((r) => r.classArmId === arm.id)?.status === ClassResultStatus.RELEASED;
        const subjects = [
          ...new Map(teaching.filter((t) => t.classArmId === arm.id).map((t) => [t.subjectId!, { id: t.subjectId!, name: t.subjectRef?.name ?? 'Subject' }])).values(),
        ]
          .sort((x, y) => x.name.localeCompare(y.name))
          .map((s) => {
            const entry = plan.find((p) => p.classLevelId === arm.classLevelId && p.subjectId === s.id);
            const isChoice = entry && CHOICE_KINDS.includes(entry.kind);
            const takers = isChoice
              ? here.filter((e) => (studentsWithChoices.has(e.studentId) ? chose.has(`${e.studentId}:${s.id}`) : arm.track?.subjectIds.includes(s.id)))
              : here;
            const sheet = sheets.find((x) => x.classArmId === arm.id && x.subjectId === s.id);
            return {
              ...s,
              status: released ? 'RELEASED' : (sheet?.status ?? ResultSheetStatus.OPEN),
              returnReason: sheet?.status === ResultSheetStatus.RETURNED ? sheet.returnReason : null,
              students: takers.length,
              entered: takers.filter((e) => scored.has(`${e.id}:${s.id}`)).length,
            };
          });
        return {
          armId: arm.id,
          name: `${arm.classLevel.name} ${arm.name}`.trim(),
          isFormClass: form.some((f) => f.id === arm.id),
          section: arm.classLevel.type,
          released,
          students: here.length,
          subjects,
        };
      }),
    };
  }

  /** The whole class: every student's subjects, totals, positions, comments; for form teachers and admins. */
  async classView(schoolId: string, termId: string, armId: string, user: UserWithContext) {
    const [a, ctx] = await Promise.all([this.actor(schoolId, user), this.loadArm(schoolId, termId, armId)]);
    const teachesHere = ctx.subjects.some((s) => a.teacherId && s.teacherIds.includes(a.teacherId));
    if (!a.isAdmin && !this.isFormTeacher(a, ctx) && !teachesHere) throw new ForbiddenException('This is not one of your classes');
    const result = this.calculate(ctx);
    // A primary class teacher teaches every subject that has no subject teacher of its own
    const classTeacherFor = (s: { teacherIds: string[] }) =>
      !s.teacherIds.length && ctx.arm.levelType === 'PRIMARY' && ctx.arm.classTeacherId ? [ctx.arm.classTeacherId] : s.teacherIds;
    const ids = ctx.subjects.flatMap((s) => classTeacherFor(s));
    // Loaded with the class; ask the database only for a name it somehow missed
    const teacherNames = ctx.teacherNames && ids.every((id) => ctx.teacherNames!.has(id)) ? ctx.teacherNames : await this.teacherNames(ids);
    return {
      term: { id: ctx.term.id, name: ctx.term.name, session: ctx.term.sessionName },
      arm: { id: ctx.arm.id, name: `${ctx.arm.levelName} ${ctx.arm.name}`.trim() },
      status: ctx.classResult?.status ?? 'OPEN',
      releasedAt: ctx.classResult?.releasedAt ?? null,
      scheduled: ctx.classResult?.status === ClassResultStatus.RELEASED && !ctx.classResult.studentsNotifiedAt,
      releaseAt: ctx.term.resultsReleaseAt,
      releaseBy: ctx.grading.releaser,
      reopenReason: ctx.classResult?.reopenReason ?? null,
      showPositions: ctx.grading.showPositions,
      lockedReason: this.locked(ctx),
      can: {
        // Teachers enter, the form (or primary class) teacher checks, and an admin releases,
        // unless the school lets form teachers release their own class
        comment: this.isFormTeacher(a, ctx),
        principalComment: a.isAdmin,
        check: this.isFormTeacher(a, ctx) && ctx.grading.releaser === ResultsReleaser.ADMIN,
        release: this.canRelease(a, ctx),
        reopen: a.isAdmin,
        returnSheet: this.isFormTeacher(a, ctx),
      },
      subjects: ctx.subjects.map((s) => ({
        id: s.id,
        name: s.name,
        teachers: classTeacherFor(s).map((id) => teacherNames.get(id)).filter(Boolean),
        status: this.sheetStatus(ctx, s.id),
        returnReason: ctx.sheets.get(s.id)?.returnReason ?? null,
        stats: result.stats.find((x) => x.subjectId === s.id) ?? null,
        incomplete: result.students.filter((st) => st.subjects.some((x) => x.subjectId === s.id && !x.complete)).length,
      })),
      students: ctx.students.map((st) => {
        const r = result.students.find((x) => x.enrollmentId === st.enrollmentId)!;
        const rep = ctx.reports.get(st.enrollmentId);
        return {
          enrollmentId: st.enrollmentId,
          studentId: st.studentId,
          name: st.name,
          publicId: st.publicId,
          average: r.average,
          position: r.position,
          subjects: r.subjects.map((x) => ({ subjectId: x.subjectId, total: x.total, grade: x.grade, complete: x.complete, position: x.position })),
          attendance: ctx.attendance.get(st.enrollmentId) ?? { present: 0, marked: 0 },
          formTeacherComment: rep?.formTeacherComment ?? null,
          principalComment: rep?.principalComment ?? null,
          suggestedPrincipalComment: principalCommentFor(r.average, ctx.grading.principalBands),
        };
      }),
      classSize: result.classSize,
    };
  }

  /** One subject's score sheet. */
  async sheet(schoolId: string, termId: string, armId: string, subjectId: string, user: UserWithContext) {
    const [a, ctx] = await Promise.all([this.actor(schoolId, user), this.loadArm(schoolId, termId, armId)]);
    return this.buildSheet(a, ctx, subjectId);
  }

  private buildSheet(a: Actor, ctx: ArmContext, subjectId: string) {
    const subject = ctx.subjects.find((s) => s.id === subjectId);
    if (!subject) throw new NotFoundException('This class does not take that subject');
    const canEdit = this.canEditSubject(a, ctx, subjectId);
    if (!canEdit && !a.isAdmin && !this.isFormTeacher(a, ctx)) throw new ForbiddenException('You do not teach this subject here');

    const result = this.calculate(ctx);
    const cols = ctx.columnsBySubject.get(subjectId)!;
    const takers = ctx.students.filter((s) => ctx.subjectsByStudent.get(s.enrollmentId)?.includes(subjectId));
    const status = this.sheetStatus(ctx, subjectId);
    const noTeacher = !a.teacherId && !subject.teacherIds.length
      ? `No teacher takes ${subject.name} in this class yet. Give it one on the teaching board, then scores can go in.`
      : null;
    const viewOnly = !canEdit
      ? ctx.arm.classTeacherId
        ? 'View only. The subject teacher enters these scores and the form teacher checks them before you release.'
        : 'View only. The subject teacher enters these scores. This class has no form teacher, so it can be released once every sheet is submitted.'
      : null;
    const locked =
      this.locked(ctx) ??
      (status === ResultSheetStatus.SUBMITTED ? (canEdit ? 'Submitted. It can be returned to you if it needs a change.' : null) : null) ??
      noTeacher ??
      (a.isAdmin ? viewOnly : null);

    return {
      subject: { id: subject.id, name: subject.name },
      arm: { id: ctx.arm.id, name: `${ctx.arm.levelName} ${ctx.arm.name}`.trim() },
      term: { id: ctx.term.id, name: ctx.term.name },
      status,
      returnReason: ctx.sheets.get(subjectId)?.returnReason ?? null,
      columns: cols.columns,
      fallbackColumns: cols.fallback,
      canEdit: canEdit && !locked,
      lockedReason: locked,
      rows: takers.map((st) => {
        const r = result.students.find((x) => x.enrollmentId === st.enrollmentId)!.subjects.find((x) => x.subjectId === subjectId)!;
        const marks = ctx.grades.filter((g) => g.enrollmentId === st.enrollmentId && g.subjectId === subjectId);
        return {
          enrollmentId: st.enrollmentId,
          studentId: st.studentId,
          name: st.name,
          publicId: st.publicId,
          cells: Object.fromEntries(
            cols.columns.map((c) => {
              const fromAssessments = marks.filter((g) => g.assessmentId && g.columnKey === c.key);
              const manual = marks.find((g) => !g.assessmentId && g.assessmentName?.trim().toLowerCase() === c.name.trim().toLowerCase());
              const awaiting = ctx.awaitingReview.filter((w) => w.studentId === st.studentId && w.subjectId === subjectId && w.columnKey === c.key);
              return [
                c.key,
                {
                  value: r.cells[c.key]?.value ?? null,
                  absent: r.cells[c.key]?.absent ?? false,
                  source: fromAssessments.length ? 'assessment' : manual ? 'manual' : null,
                  assessments: fromAssessments.map((g) => g.assessmentName),
                  awaitingReview: awaiting.map((w) => w.title),
                  // A hand mark is entered out of the column's own marks
                  manualScore: manual && !manual.isAbsent ? (manual.score / (manual.maxScore || 1)) * c.weight : null,
                },
              ];
            }),
          ),
          total: r.total,
          grade: r.grade,
          remark: r.remark,
          position: ctx.grading.showPositions ? r.position : null,
          complete: r.complete,
        };
      }),
      awaitingReview: ctx.awaitingReview.filter((w) => w.subjectId === subjectId).length,
      unplacedAssessments: ctx.unplacedAssessments.filter((x) => x.subjectId === subjectId),
      unmatched: result.unmatched
        .filter((u) => u.subjectId === subjectId)
        .map((u) => ({ assessmentName: u.assessmentName, score: u.score, maxScore: u.maxScore })),
      stats: result.stats.find((x) => x.subjectId === subjectId) ?? null,
    };
  }

  // ── Score entry ────────────────────────────────────────────────────────────

  /** Save one hand-entered cell. score null + absent false clears it. */
  async saveCell(
    schoolId: string,
    termId: string,
    armId: string,
    subjectId: string,
    dto: CellInput,
    user: UserWithContext,
  ) {
    const res = await this.saveCells(schoolId, termId, armId, subjectId, [dto], user);
    if (res.errors.length) throw new BadRequestException(res.errors[0].message);
    const s = res.sheet;
    return { row: s.rows.find((r) => r.enrollmentId === dto.enrollmentId) ?? null, stats: s.stats, rows: s.rows.map((r) => ({ enrollmentId: r.enrollmentId, position: r.position })) };
  }

  /**
   * Save many hand-entered cells at once (typing, a paste, or an uploaded template).
   * Cells that can't be saved come back as errors; the rest are written in one go.
   */
  async saveCells(schoolId: string, termId: string, armId: string, subjectId: string, items: CellInput[], user: UserWithContext) {
    const [a, ctx] = await Promise.all([this.actor(schoolId, user), this.loadArm(schoolId, termId, armId)]);
    this.assertCanEnter(a, ctx, subjectId);
    const cols = ctx.columnsBySubject.get(subjectId)!;
    const subject = ctx.subjects.find((s) => s.id === subjectId)!;
    const nameOf = (enrollmentId: string) => ctx.students.find((s) => s.enrollmentId === enrollmentId)?.name ?? 'A student';

    // The last value for a cell wins
    const byCell = new Map<string, CellInput>();
    for (const it of items) byCell.set(`${it.enrollmentId}:${it.columnKey}`, it);

    const errors: { enrollmentId: string; columnKey: string; name: string; message: string }[] = [];
    const toDelete: string[] = [];
    const toUpdate: { id: string; data: { score: number; maxScore: number; isAbsent: boolean } }[] = [];
    const toCreate: { enrollmentId: string; col: ResultColumn; score: number; isAbsent: boolean }[] = [];

    for (const it of byCell.values()) {
      const fail = (message: string) => errors.push({ enrollmentId: it.enrollmentId, columnKey: it.columnKey, name: nameOf(it.enrollmentId), message });
      const student = ctx.students.find((s) => s.enrollmentId === it.enrollmentId);
      if (!student || !ctx.subjectsByStudent.get(it.enrollmentId)?.includes(subjectId)) {
        fail(`Doesn't take ${subject.name} in this class`);
        continue;
      }
      const col = cols.columns.find((c) => c.key === it.columnKey);
      if (!col) {
        fail('Unknown column');
        continue;
      }
      const score = it.score ?? null;
      if (score != null && (!Number.isFinite(score) || score < 0 || score > col.weight)) {
        fail(`${col.name} is out of ${col.weight}`);
        continue;
      }
      const fed = ctx.grades.some((g) => g.enrollmentId === it.enrollmentId && g.subjectId === subjectId && g.assessmentId && g.columnKey === col.key);
      if (fed) {
        fail(`${col.name} comes from an online assessment. Change it by re-marking the submission.`);
        continue;
      }
      const existing = ctx.grades.find(
        (g) => g.enrollmentId === it.enrollmentId && g.subjectId === subjectId && !g.assessmentId && norm(g.assessmentName) === norm(col.name),
      );
      if (score == null && !it.absent) {
        if (existing) toDelete.push(existing.id);
        continue;
      }
      const data = { score: it.absent ? 0 : score!, maxScore: col.weight, isAbsent: !!it.absent };
      if (existing) {
        const same = !!existing.isAbsent === data.isAbsent && Number(existing.score) === data.score && Number(existing.maxScore) === data.maxScore;
        if (!same) toUpdate.push({ id: existing.id, data });
      } else {
        toCreate.push({ enrollmentId: it.enrollmentId, col, score: data.score, isAbsent: data.isAbsent });
      }
    }

    const teacherId = a.teacherId ?? subject.teacherIds.at(0);
    if (toCreate.length && !teacherId) throw new BadRequestException('Give this subject a teacher before entering scores');

    // Independent writes, sent together: one slow round trip instead of one per cell
    const [, created] = await Promise.all([
      toDelete.length ? this.prisma.grade.deleteMany({ where: { id: { in: toDelete } } }) : null,
      toCreate.length
        ? this.prisma.grade.createManyAndReturn({
            data: toCreate.map((c) => ({
              enrollmentId: c.enrollmentId,
              teacherId: teacherId!,
              termId,
              subjectId,
              subject: subject.name,
              term: ctx.term.name,
              academicYear: ctx.term.sessionName,
              isPublished: false,
              score: c.score,
              maxScore: c.col.weight,
              isAbsent: c.isAbsent,
              gradeType: c.col.gradeType as any,
              assessmentName: c.col.name,
            })),
            select: { id: true, enrollmentId: true, score: true, maxScore: true, isAbsent: true, assessmentName: true, gradeType: true, teacherId: true },
          })
        : [],
      ...toUpdate.map((u) => this.prisma.grade.update({ where: { id: u.id }, data: u.data, select: { id: true } })),
    ]);

    // Bring the loaded marks up to date, then work the sheet out again without reloading
    const gone = new Set(toDelete);
    ctx.grades = ctx.grades.filter((g) => !gone.has(g.id));
    for (const u of toUpdate) Object.assign(ctx.grades.find((g) => g.id === u.id)!, u.data);
    for (const c of created ?? []) {
      ctx.grades.push({
        id: c.id, enrollmentId: c.enrollmentId, subjectId, assessmentName: c.assessmentName, gradeType: c.gradeType,
        score: Number(c.score), maxScore: Number(c.maxScore), isAbsent: c.isAbsent, assessmentId: null, teacherId: c.teacherId, columnKey: null,
      });
    }
    return { sheet: this.buildSheet(a, ctx, subjectId), saved: toDelete.length + toUpdate.length + (created?.length ?? 0), errors };
  }

  private assertCanEnter(a: Actor, ctx: ArmContext, subjectId: string) {
    if (!this.canEditSubject(a, ctx, subjectId)) throw new ForbiddenException('You do not teach this subject here');
    const locked = this.locked(ctx);
    if (locked) throw new BadRequestException(locked);
    if (this.sheetStatus(ctx, subjectId) === ResultSheetStatus.SUBMITTED) {
      throw new BadRequestException('This sheet is submitted. Ask for it to be returned to change a score.');
    }
  }

  // ── Offline template ───────────────────────────────────────────────────────

  /** An Excel file of the sheet: names filled in, one box per column, ready to fill offline and upload. */
  async sheetTemplate(schoolId: string, termId: string, armId: string, subjectId: string, user: UserWithContext) {
    const [a, ctx] = await Promise.all([this.actor(schoolId, user), this.loadArm(schoolId, termId, armId)]);
    if (!this.canEditSubject(a, ctx, subjectId)) throw new ForbiddenException('Only the teacher who enters these scores can download the template');
    const sheet = this.buildSheet(a, ctx, subjectId);
    const wb = new Workbook();
    wb.creator = 'Schoolbud';
    const ws = wb.addWorksheet('Scores', { views: [{ state: 'frozen', xSplit: 3, ySplit: TEMPLATE_HEADER_ROW }] });

    ws.getCell('A1').value = `${sheet.subject.name} · ${sheet.arm.name} · ${sheet.term.name}`;
    ws.getCell('A1').font = { bold: true, size: 13 };
    ws.getCell('A2').value = 'Type each score in its box. Leave a box empty if you have no score yet; type ABS for a student who was absent. Then upload this file on the score sheet.';
    ws.getCell('A2').font = { italic: true, color: { argb: 'FF555555' } };
    // Which sheet this file belongs to, so an upload to the wrong sheet is caught
    ws.getCell('A3').value = `${TEMPLATE_TAG}:${termId}:${armId}:${subjectId}`;
    ws.getCell('A3').font = { color: { argb: 'FFFFFFFF' }, size: 6 };

    const header = ws.getRow(TEMPLATE_HEADER_ROW);
    header.values = ['Ref', 'Student ID', 'Name', ...sheet.columns.map((c) => `${c.name} (out of ${c.weight})`)];
    header.font = { bold: true };
    header.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
      cell.border = { bottom: { style: 'thin', color: { argb: 'FF9AA8BD' } } };
    });
    ws.getColumn(1).hidden = true;
    ws.getColumn(1).width = 28;
    ws.getColumn(2).width = 16;
    ws.getColumn(3).width = 30;
    sheet.columns.forEach((c, i) => (ws.getColumn(4 + i).width = Math.max(14, c.name.length + 12)));

    sheet.rows.forEach((row, r) => {
      const excelRow = ws.getRow(TEMPLATE_HEADER_ROW + 1 + r);
      excelRow.getCell(1).value = row.enrollmentId;
      excelRow.getCell(2).value = row.publicId ?? '';
      excelRow.getCell(3).value = row.name;
      sheet.columns.forEach((c, i) => {
        const cell = excelRow.getCell(4 + i);
        const v = row.cells[c.key];
        if (v?.source === 'assessment') {
          cell.value = v.value ?? '';
          cell.note = 'From an online assessment. Changes here are ignored.';
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDEDED' } };
          cell.font = { color: { argb: 'FF777777' } };
          return;
        }
        cell.value = v?.absent ? 'ABS' : v?.manualScore != null ? Math.round(v.manualScore * 100) / 100 : null;
        cell.dataValidation = {
          type: 'custom',
          allowBlank: true,
          showErrorMessage: true,
          errorTitle: `${c.name} is out of ${c.weight}`,
          error: `Type a number from 0 to ${c.weight}, or ABS.`,
          formulae: [`OR(UPPER(${cell.address})="ABS",AND(ISNUMBER(${cell.address}),${cell.address}>=0,${cell.address}<=${c.weight}))`],
        };
      });
    });

    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    const safe = (s: string) => s.replace(/[^\w-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    return { buffer, filename: `${safe(sheet.arm.name)}-${safe(sheet.subject.name)}-${safe(sheet.term.name)}.xlsx` };
  }

  /**
   * Read a filled template (or any sheet with a name column and score columns) and say what it would change.
   * Nothing is saved here: the teacher checks the list, then it is saved through saveCells.
   */
  async readTemplate(
    schoolId: string,
    termId: string,
    armId: string,
    subjectId: string,
    file: { originalname: string; buffer: Buffer } | undefined,
    user: UserWithContext,
  ) {
    if (!file) throw new BadRequestException('Choose a file to upload');
    const ext = file.originalname.split('.').pop()?.toLowerCase();
    if (!['xlsx', 'csv'].includes(ext ?? '')) throw new BadRequestException('Upload the Excel file (.xlsx) you downloaded, or a CSV');
    const [a, ctx] = await Promise.all([this.actor(schoolId, user), this.loadArm(schoolId, termId, armId)]);
    this.assertCanEnter(a, ctx, subjectId);
    const sheet = this.buildSheet(a, ctx, subjectId);

    const wb = new Workbook();
    try {
      if (ext === 'csv') await wb.csv.read(Readable.from(file.buffer));
      else await wb.xlsx.load(file.buffer as any);
    } catch {
      throw new BadRequestException('That file could not be read. Save it as .xlsx and try again.');
    }
    const ws = wb.worksheets[0];
    if (!ws) throw new BadRequestException('That file has no sheet in it');
    const text = (v: unknown): string => {
      if (v == null) return '';
      if (typeof v === 'object') {
        const o = v as { result?: unknown; text?: unknown; richText?: { text: string }[] };
        if (o.result != null) return String(o.result);
        if (o.richText) return o.richText.map((t) => t.text).join('');
        if (o.text != null) return String(o.text);
      }
      return String(v).trim();
    };

    // A template made for another sheet is refused outright
    const tag = text(ws.getCell('A3').value);
    if (tag.startsWith(`${TEMPLATE_TAG}:`) && tag !== `${TEMPLATE_TAG}:${termId}:${armId}:${subjectId}`) {
      throw new BadRequestException('This file was made for a different class, subject or term. Download the template from this sheet.');
    }

    // Find the header row: the first row in the top ten with a name column and at least one score column
    let headerRow = 0;
    let nameCol = 0;
    let idCol = 0;
    let refCol = 0;
    const colOf = new Map<number, ResultColumn>();
    for (let r = 1; r <= Math.min(10, ws.rowCount) && !headerRow; r++) {
      const found = new Map<number, ResultColumn>();
      let n = 0, id = 0, ref = 0;
      ws.getRow(r).eachCell((cell, c) => {
        const h = norm(text(cell.value).replace(/\(.*\)/, ''));
        if (!h) return;
        if (h === 'ref') ref = c;
        else if (h === 'name' || h === 'student' || h === 'student name' || h === 'full name') n = c;
        else if (h === 'student id' || h === 'id' || h === 'admission no' || h === 'admission number') id = c;
        else {
          const col = sheet.columns.find((x) => norm(x.name) === h);
          if (col) found.set(c, col);
        }
      });
      if ((n || id || ref) && found.size) {
        headerRow = r;
        nameCol = n;
        idCol = id;
        refCol = ref;
        found.forEach((v, k) => colOf.set(k, v));
      }
    }
    if (!headerRow) {
      throw new BadRequestException(
        `No score columns found. The first row needs a Name column and columns named ${sheet.columns.map((c) => c.name).join(', ')}.`,
      );
    }

    const byEnrollment = new Map(sheet.rows.map((r) => [r.enrollmentId, r]));
    const byPublicId = new Map(sheet.rows.filter((r) => r.publicId).map((r) => [norm(r.publicId!), r]));
    const byName = new Map<string, (typeof sheet.rows)[number][]>();
    for (const r of sheet.rows) byName.set(norm(r.name), [...(byName.get(norm(r.name)) ?? []), r]);

    const changes: { enrollmentId: string; name: string; columnKey: string; column: string; before: string; after: string; score: number | null; absent: boolean }[] = [];
    const problems: { line: number; message: string }[] = [];
    const matched = new Set<string>();

    for (let r = headerRow + 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const ref = refCol ? text(row.getCell(refCol).value) : '';
      const pid = idCol ? text(row.getCell(idCol).value) : '';
      const name = nameCol ? text(row.getCell(nameCol).value) : '';
      const values = [...colOf.keys()].map((c) => text(row.getCell(c).value));
      if (!ref && !pid && !name && values.every((v) => !v)) continue;

      const sameName = byName.get(norm(name)) ?? [];
      const student =
        byEnrollment.get(ref) ?? byPublicId.get(norm(pid)) ?? (sameName.length === 1 ? sameName[0] : undefined);
      const who = name || pid || `Row ${r}`;
      if (!student) {
        problems.push({ line: r, message: sameName.length > 1 ? `${who}: two students have this name. Add their student ID.` : `${who}: not on this sheet` });
        continue;
      }
      if (matched.has(student.enrollmentId)) {
        problems.push({ line: r, message: `${student.name} appears more than once; the first row is used` });
        continue;
      }
      matched.add(student.enrollmentId);

      for (const [c, col] of colOf) {
        const cur = student.cells[col.key];
        if (cur?.source === 'assessment') continue;
        const raw = text(row.getCell(c).value);
        const absent = /^abs(ent)?$/i.test(raw);
        const score = raw === '' || absent ? null : Number(raw.replace(/,/g, ''));
        if (score != null && !Number.isFinite(score)) {
          problems.push({ line: r, message: `${student.name}: "${raw}" in ${col.name} isn't a number` });
          continue;
        }
        if (score != null && (score < 0 || score > col.weight)) {
          problems.push({ line: r, message: `${student.name}: ${col.name} is out of ${col.weight}, not ${raw}` });
          continue;
        }
        const before = cur?.absent ? 'ABS' : cur?.manualScore != null ? String(Math.round(cur.manualScore * 100) / 100) : '';
        const after = absent ? 'ABS' : score == null ? '' : String(score);
        if (before === after) continue;
        // An empty box never wipes a score already saved; clearing is done on the sheet itself
        if (after === '') continue;
        changes.push({ enrollmentId: student.enrollmentId, name: student.name, columnKey: col.key, column: col.name, before, after, score, absent });
      }
    }
    const missing = sheet.rows.filter((r) => !matched.has(r.enrollmentId)).length;
    return { changes, problems, studentsInFile: matched.size, studentsNotInFile: missing };
  }


  /** Choose which column an online assessment counts toward (null = doesn't count). */
  async placeAssessment(schoolId: string, assessmentId: string, columnKey: string | null, user: UserWithContext) {
    const a = await this.actor(schoolId, user);
    const assessment = await this.prisma.assessment.findFirst({ where: { id: assessmentId, schoolId }, select: { id: true, teacherId: true } });
    if (!assessment) throw new NotFoundException('Assessment not found');
    if (!a.isAdmin && assessment.teacherId !== a.teacherId) throw new ForbiddenException('Only the teacher who set it can place it');
    await this.prisma.assessment.update({ where: { id: assessmentId }, data: { resultColumnKey: columnKey } });
    return { assessmentId, columnKey };
  }

  // ── The chain ──────────────────────────────────────────────────────────────

  async submitSheet(schoolId: string, termId: string, armId: string, subjectId: string, user: UserWithContext) {
    const [a, ctx] = await Promise.all([this.actor(schoolId, user), this.loadArm(schoolId, termId, armId)]);
    if (!this.canEditSubject(a, ctx, subjectId)) throw new ForbiddenException('You do not teach this subject here');
    const locked = this.locked(ctx);
    if (locked) throw new BadRequestException(locked);
    const result = this.calculate(ctx);
    const missing = result.students.filter((s) => s.subjects.some((x) => x.subjectId === subjectId && !x.complete)).length;
    if (missing) throw new BadRequestException(`${missing} student${missing === 1 ? ' is' : 's are'} still missing a score. Enter it or mark them absent.`);
    const waiting = ctx.awaitingReview.filter((w) => w.subjectId === subjectId).length;
    if (waiting) throw new BadRequestException(`${waiting} online submission${waiting === 1 ? '' : 's'} still need${waiting === 1 ? 's' : ''} your review.`);

    await this.prisma.resultSheet.upsert({
      where: { termId_classArmId_subjectId: { termId, classArmId: armId, subjectId } },
      create: { schoolId, termId, classArmId: armId, subjectId, status: 'SUBMITTED', submittedById: user.id, submittedAt: new Date() },
      update: { status: 'SUBMITTED', submittedById: user.id, submittedAt: new Date(), returnReason: null },
    });

    // Last sheet in: tell the form teacher
    const allIn = ctx.subjects.every((s) => s.id === subjectId || this.sheetStatus(ctx, s.id) === ResultSheetStatus.SUBMITTED);
    if (allIn && ctx.arm.classTeacherId) {
      await this.notifyTeacher(ctx.arm.classTeacherId, schoolId, {
        title: 'Results',
        subtitle: 'All scores in',
        body: `Every subject for ${ctx.arm.levelName} ${ctx.arm.name} is in. Add your comments and mark the class checked.`,
        link: `/dashboard/teacher/results?term=${termId}&arm=${armId}`,
      });
    }
    return { status: 'SUBMITTED', allSubjectsIn: allIn };
  }

  async returnSheet(schoolId: string, termId: string, armId: string, subjectId: string, reason: string, user: UserWithContext) {
    const [a, ctx] = await Promise.all([this.actor(schoolId, user), this.loadArm(schoolId, termId, armId)]);
    if (!this.isFormTeacher(a, ctx)) throw new ForbiddenException('Only the form teacher returns a sheet to its teacher');
    if (this.released(ctx)) throw new BadRequestException('Reopen the class before returning a sheet');
    if (!reason?.trim()) throw new BadRequestException('Say what needs fixing');
    if (this.sheetStatus(ctx, subjectId) !== ResultSheetStatus.SUBMITTED) throw new BadRequestException('Only a submitted sheet can be returned');
    await this.prisma.$transaction([
      this.prisma.resultSheet.update({
        where: { termId_classArmId_subjectId: { termId, classArmId: armId, subjectId } },
        data: { status: 'RETURNED', returnedById: user.id, returnedAt: new Date(), returnReason: reason.trim() },
      }),
      // A class can't stay checked with a sheet out for fixing
      this.prisma.classResult.updateMany({ where: { termId, classArmId: armId, status: 'CHECKED' }, data: { status: 'OPEN', checkedAt: null, checkedById: null } }),
    ]);
    const subject = ctx.subjects.find((s) => s.id === subjectId);
    for (const t of subject?.teacherIds ?? []) {
      await this.notifyTeacher(t, schoolId, {
        title: 'Results',
        subtitle: 'Sheet returned',
        body: `${subject!.name} for ${ctx.arm.levelName} ${ctx.arm.name} needs a change: ${reason.trim()}`,
        link: `/dashboard/teacher/results?term=${termId}&arm=${armId}&subject=${subjectId}`,
      });
    }
    return { status: 'RETURNED' };
  }

  async saveComments(
    schoolId: string,
    termId: string,
    armId: string,
    items: { enrollmentId: string; formTeacherComment?: string | null; principalComment?: string | null }[],
    user: UserWithContext,
  ) {
    const [a, ctx] = await Promise.all([this.actor(schoolId, user), this.loadArm(schoolId, termId, armId)]);
    const form = this.isFormTeacher(a, ctx);
    if (!a.isAdmin && !form) throw new ForbiddenException('Only the form teacher or the principal can write comments');
    if (this.released(ctx)) throw new BadRequestException('This class has been released. The principal can reopen it.');
    const ids = new Set(ctx.students.map((s) => s.enrollmentId));
    const ops: Prisma.PrismaPromise<unknown>[] = [];
    for (const it of items) {
      if (!ids.has(it.enrollmentId)) continue;
      const data: { formTeacherComment?: string | null; principalComment?: string | null } = {};
      if (it.formTeacherComment !== undefined) {
        if (!form) throw new ForbiddenException("Only the form teacher writes the form teacher's comment");
      }
      if (it.formTeacherComment !== undefined) data.formTeacherComment = it.formTeacherComment?.trim().slice(0, 600) || null;
      if (it.principalComment !== undefined) {
        if (!a.isAdmin) throw new ForbiddenException("Only the principal writes the principal's comment");
        data.principalComment = it.principalComment?.trim().slice(0, 600) || null;
      }
      ops.push(
        this.prisma.studentTermReport.upsert({
          where: { termId_enrollmentId: { termId, enrollmentId: it.enrollmentId } },
          create: { schoolId, termId, enrollmentId: it.enrollmentId, classArmId: armId, ...data },
          update: data,
        }),
      );
    }
    if (ops.length) await this.prisma.$transaction(ops);
    return { saved: ops.length };
  }

  /** Fill empty principal comments from the school's bands. */
  async fillPrincipalComments(schoolId: string, termId: string, armId: string, user: UserWithContext, overwrite = false) {
    const a = await this.actor(schoolId, user);
    this.requireAdmin(a);
    const ctx = await this.loadArm(schoolId, termId, armId);
    const result = this.calculate(ctx);
    const items = result.students
      .filter((s) => overwrite || !ctx.reports.get(s.enrollmentId)?.principalComment)
      .map((s) => ({ enrollmentId: s.enrollmentId, principalComment: principalCommentFor(s.average, ctx.grading.principalBands) }))
      .filter((x) => x.principalComment);
    return this.saveComments(schoolId, termId, armId, items, user);
  }

  /** What still stands between a class and release. */
  private blockers(ctx: ArmContext, requireComments: boolean): string[] {
    const out: string[] = [];
    const open = ctx.subjects.filter((s) => this.sheetStatus(ctx, s.id) !== ResultSheetStatus.SUBMITTED);
    if (open.length) out.push(`${open.length} subject${open.length === 1 ? '' : 's'} not submitted: ${open.map((s) => s.name).join(', ')}`);
    if (!ctx.students.length) out.push('No students in this class');
    if (requireComments) {
      const missing = ctx.students.filter((s) => !ctx.reports.get(s.enrollmentId)?.formTeacherComment?.trim()).length;
      if (missing) out.push(`${missing} student${missing === 1 ? '' : 's'} without a form teacher comment`);
    }
    return out;
  }

  async markChecked(schoolId: string, termId: string, armId: string, user: UserWithContext) {
    const [a, ctx] = await Promise.all([this.actor(schoolId, user), this.loadArm(schoolId, termId, armId)]);
    if (!this.isFormTeacher(a, ctx)) throw new ForbiddenException('Only the form teacher checks a class');
    if (ctx.grading.releaser === ResultsReleaser.FORM_TEACHER) {
      throw new BadRequestException('Your school lets form teachers release their own class. Release it instead.');
    }
    if (this.released(ctx)) throw new BadRequestException('Already released');
    const blockers = this.blockers(ctx, true);
    if (blockers.length) throw new BadRequestException(blockers.join('. '));
    await this.prisma.classResult.upsert({
      where: { termId_classArmId: { termId, classArmId: armId } },
      create: { schoolId, termId, classArmId: armId, status: 'CHECKED', checkedById: user.id, checkedAt: new Date() },
      update: { status: 'CHECKED', checkedById: user.id, checkedAt: new Date() },
    });
    await this.notifications
      .notifySchoolAdmins(schoolId, {
        type: 'RESULTS',
        title: 'Results',
        subtitle: 'Ready to release',
        body: `${ctx.arm.levelName} ${ctx.arm.name} has been checked and is ready to release.`,
        link: `/dashboard/school/results?term=${termId}&arm=${armId}`,
      })
      .catch((e) => this.logger.warn(`Checked notice failed: ${e}`));
    return { status: 'CHECKED' };
  }

  /** Freeze the class's results into each student's report and show them to students. */
  async release(schoolId: string, termId: string, armId: string, user: UserWithContext) {
    const [a, ctx] = await Promise.all([this.actor(schoolId, user), this.loadArm(schoolId, termId, armId)]);
    if (!this.canRelease(a, ctx)) {
      throw new ForbiddenException(
        ctx.grading.releaser === ResultsReleaser.FORM_TEACHER
          ? 'Only the form teacher or the principal can release this class'
          : 'Only the principal or a results admin can do this',
      );
    }
    if (this.released(ctx)) throw new BadRequestException('Already released');
    const byFormTeacher = !a.isAdmin;
    // The form teacher's release needs their comments; a class with no form teacher can go straight from submitted sheets
    const blockers = this.blockers(ctx, byFormTeacher || (!!ctx.arm.classTeacherId && ctx.classResult?.status !== 'CHECKED'));
    if (blockers.length) throw new BadRequestException(blockers.join('. '));

    const result = this.calculate(ctx);
    const [school, formTeacher] = await Promise.all([
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true, logo: true, address: true, city: true, state: true, phone: true, email: true } }),
      ctx.arm.classTeacherId
        ? this.prisma.teacher.findUnique({ where: { id: ctx.arm.classTeacherId }, select: { firstName: true, lastName: true } })
        : null,
    ]);
    const nextTerm =
      ctx.term.nextTermBegins ??
      (
        await this.prisma.term.findFirst({
          where: { academicSession: { schoolId }, startDate: { gt: ctx.term.endDate } },
          orderBy: { startDate: 'asc' },
          select: { startDate: true },
        })
      )?.startDate ??
      null;
    const now = new Date();
    const visibleAt = this.visibleFrom(ctx, now);
    const live = visibleAt <= now;
    const allPositions = result.students.map((s) => s.position);
    const subjectName = new Map(ctx.subjects.map((s) => [s.id, s.name]));

    const ops = result.students.map((r) => {
      const st = ctx.students.find((s) => s.enrollmentId === r.enrollmentId)!;
      const rep = ctx.reports.get(r.enrollmentId);
      const snapshot = {
        version: 1,
        school,
        student: { name: st.name, publicId: st.publicId, gender: st.gender },
        className: `${ctx.arm.levelName} ${ctx.arm.name}`.trim(),
        term: { id: ctx.term.id, name: ctx.term.name, session: ctx.term.sessionName },
        showPositions: ctx.grading.showPositions,
        subjects: [...r.subjects].sort((x, y) => (subjectName.get(x.subjectId) ?? '').localeCompare(subjectName.get(y.subjectId) ?? '')).map((x) => {
          const cols = ctx.columnsBySubject.get(x.subjectId)!.columns;
          const stats = result.stats.find((s) => s.subjectId === x.subjectId);
          const peers = result.students.flatMap((s) => s.subjects.filter((y) => y.subjectId === x.subjectId).map((y) => y.position));
          return {
            name: subjectName.get(x.subjectId) ?? 'Subject',
            cells: cols.map((c) => ({ name: c.name, weight: c.weight, value: x.cells[c.key]?.value ?? null, absent: x.cells[c.key]?.absent ?? false })),
            total: x.total,
            grade: x.grade,
            remark: x.remark,
            position: x.position,
            positionShared: isSharedPosition(x.position, peers),
            classAverage: stats?.average ?? null,
            highest: stats?.highest ?? null,
            lowest: stats?.lowest ?? null,
            takers: stats?.students ?? null,
          };
        }),
        average: r.average,
        position: r.position,
        positionShared: isSharedPosition(r.position, allPositions),
        classSize: result.classSize,
        attendance: ctx.attendance.get(r.enrollmentId) ?? { present: 0, marked: 0 },
        formTeacherName: formTeacher ? `${formTeacher.firstName} ${formTeacher.lastName}`.trim() : null,
        formTeacherComment: rep?.formTeacherComment ?? null,
        principalComment: rep?.principalComment ?? principalCommentFor(r.average, ctx.grading.principalBands),
        nextTermBegins: nextTerm ? nextTerm.toISOString() : null,
        gradeKey: bandsFor(ctx.grading),
        releasedAt: visibleAt.toISOString(),
      };
      const json = snapshot as unknown as Prisma.InputJsonValue;
      return this.prisma.studentTermReport.upsert({
        where: { termId_enrollmentId: { termId, enrollmentId: r.enrollmentId } },
        create: { schoolId, termId, enrollmentId: r.enrollmentId, classArmId: armId, snapshot: json, releasedAt: visibleAt, principalComment: snapshot.principalComment },
        update: { snapshot: json, releasedAt: visibleAt, principalComment: snapshot.principalComment },
      });
    });

    await this.prisma.$transaction([
      ...ops,
      this.prisma.classResult.upsert({
        where: { termId_classArmId: { termId, classArmId: armId } },
        create: { schoolId, termId, classArmId: armId, status: 'RELEASED', releasedById: user.id, releasedAt: visibleAt, studentsNotifiedAt: live ? now : null },
        update: { status: 'RELEASED', releasedById: user.id, releasedAt: visibleAt, studentsNotifiedAt: live ? now : null },
      }),
    ]);

    if (live) await this.notifyStudents(schoolId, termId, ctx.term.name, ctx.students.map((s) => s.userId));
    if (byFormTeacher) {
      const className = `${ctx.arm.levelName} ${ctx.arm.name}`.trim();
      await this.notifications
        .notifySchoolAdmins(schoolId, {
          type: 'RESULTS',
          title: 'Results',
          subtitle: 'Released by the form teacher',
          body: live
            ? `${className}'s ${ctx.term.name} results were released by the form teacher.`
            : `${className}'s ${ctx.term.name} results were released by the form teacher. Students see them on ${lagosDay(visibleAt)}.`,
          link: `/dashboard/school/results?term=${termId}&arm=${armId}`,
        })
        .catch((e) => this.logger.warn(`Form teacher release notice failed: ${e}`));
    }
    return { status: 'RELEASED', students: ctx.students.length, visibleAt, scheduled: !live };
  }

  private async notifyStudents(schoolId: string, termId: string, termName: string, userIds: string[]) {
    if (!userIds.length) return;
    await this.notifications
      .notifyUsers(userIds, {
        schoolId,
        role: 'STUDENT',
        type: 'RESULTS',
        title: 'Results',
        subtitle: termName,
        body: `Your ${termName} report card is ready.`,
        link: `/dashboard/student/results?term=${termId}`,
      })
      .catch((e) => this.logger.warn(`Release notice failed: ${e}`));
  }

  // ── Release date ───────────────────────────────────────────────────────────

  /**
   * Set (or clear) the day this term's results reach students: 8am Lagos time on that day.
   * Classes already released and still waiting move to the new day; clearing it sends them now.
   */
  async setReleaseDate(schoolId: string, termId: string, date: string | null, user: UserWithContext) {
    this.requireAdmin(await this.actor(schoolId, user));
    const term = await this.prisma.term.findFirst({ where: { id: termId, academicSession: { schoolId } }, select: { id: true } });
    if (!term) throw new NotFoundException('Term not found');
    const now = new Date();
    let at: Date | null = null;
    if (date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('Pick a date');
      at = new Date(`${date}T08:00:00+01:00`);
      if (Number.isNaN(at.getTime())) throw new BadRequestException('Pick a date');
      if (date < lagosDate(now)) throw new BadRequestException('Pick today or a later date');
    }
    await this.prisma.term.update({ where: { id: termId }, data: { resultsReleaseAt: at } });

    const waiting = await this.prisma.classResult.findMany({
      where: { schoolId, termId, status: ClassResultStatus.RELEASED, studentsNotifiedAt: null },
      select: { classArmId: true },
    });
    if (waiting.length) {
      const goesOut = at && at > now ? at : now;
      const armIds = waiting.map((w) => w.classArmId);
      await this.prisma.$transaction([
        this.prisma.classResult.updateMany({ where: { termId, classArmId: { in: armIds }, studentsNotifiedAt: null }, data: { releasedAt: goesOut } }),
        this.prisma.$executeRaw`
          UPDATE "StudentTermReport"
          SET "releasedAt" = ${goesOut},
              "snapshot" = jsonb_set("snapshot"::jsonb, '{releasedAt}', to_jsonb(${goesOut.toISOString()}::text))
          WHERE "termId" = ${termId} AND "classArmId" = ANY(${armIds}) AND "snapshot" IS NOT NULL`,
      ]);
      if (goesOut <= now) await this.sendDueReleases();
    }
    return { releaseAt: at, moved: waiting.length };
  }

  /** Tell students once a held-back release reaches its day. Claims each class first so it is told once. */
  @Cron('*/5 * * * *')
  async sendDueReleases() {
    const due = await this.prisma.classResult.findMany({
      where: { status: ClassResultStatus.RELEASED, studentsNotifiedAt: null, releasedAt: { lte: new Date() } },
      select: { id: true, schoolId: true, termId: true, classArmId: true, term: { select: { name: true } } },
      take: 100,
    });
    for (const cr of due) {
      try {
        const claimed = await this.prisma.classResult.updateMany({ where: { id: cr.id, studentsNotifiedAt: null }, data: { studentsNotifiedAt: new Date() } });
        if (!claimed.count) continue;
        const rows = await this.prisma.studentTermReport.findMany({
          where: { termId: cr.termId, classArmId: cr.classArmId, snapshot: { not: Prisma.AnyNull } },
          select: { enrollment: { select: { student: { select: { userId: true } } } } },
        });
        await this.notifyStudents(cr.schoolId, cr.termId, cr.term.name, rows.map((r) => r.enrollment.student.userId).filter(Boolean));
      } catch (e) {
        this.logger.warn(`Due release notice failed for ${cr.id}: ${e}`);
      }
    }
  }

  /** Release every checked class in the term. */
  async releaseChecked(schoolId: string, termId: string, user: UserWithContext) {
    const a = await this.actor(schoolId, user);
    this.requireAdmin(a);
    const checked = await this.prisma.classResult.findMany({ where: { schoolId, termId, status: 'CHECKED' }, select: { classArmId: true } });
    const released: string[] = [];
    const failed: { armId: string; reason: string }[] = [];
    for (const c of checked) {
      try {
        await this.release(schoolId, termId, c.classArmId, user);
        released.push(c.classArmId);
      } catch (e) {
        failed.push({ armId: c.classArmId, reason: e instanceof Error ? e.message : String(e) });
      }
    }
    return { released: released.length, failed };
  }

  async reopen(schoolId: string, termId: string, armId: string, reason: string, user: UserWithContext) {
    const a = await this.actor(schoolId, user);
    this.requireAdmin(a);
    if (!reason?.trim()) throw new BadRequestException('Say why the class is being reopened');
    const cr = await this.prisma.classResult.findUnique({ where: { termId_classArmId: { termId, classArmId: armId } } });
    if (cr?.schoolId !== schoolId || cr.status !== 'RELEASED') throw new BadRequestException('Only a released class can be reopened');
    await this.prisma.classResult.update({
      where: { id: cr.id },
      data: { status: 'CHECKED', reopenedById: user.id, reopenedAt: new Date(), reopenReason: reason.trim() },
    });
    // Students keep seeing the last released card until it is released again
    return { status: 'CHECKED' };
  }

  // ── Report cards ───────────────────────────────────────────────────────────

  /** Released reports for an arm (for the batch PDF). */
  async releasedReports(schoolId: string, termId: string, armId: string, user: UserWithContext) {
    const a = await this.actor(schoolId, user);
    const arm = await this.prisma.classArm.findFirst({ where: { id: armId, classLevel: { schoolId } }, select: { id: true, classTeacherId: true } });
    if (!arm) throw new NotFoundException('Class not found');
    const formTeacherId = arm.classTeacherId ?? (await this.formTeacherFromRows([arm.id])).get(arm.id) ?? null;
    if (!a.isAdmin && formTeacherId !== a.teacherId) throw new ForbiddenException('Only the form teacher or the principal can print these');
    const rows = await this.prisma.studentTermReport.findMany({
      where: { schoolId, termId, classArmId: armId, snapshot: { not: Prisma.AnyNull } },
      select: { snapshot: true },
    });
    return rows.map((r) => r.snapshot as any).sort((x, y) => String(x.student?.name).localeCompare(String(y.student?.name)));
  }

  /** A student's own released reports, newest term first. */
  async myReports(userId: string) {
    const student = await this.prisma.student.findFirst({ where: { userId }, select: { id: true } });
    if (!student) throw new NotFoundException('Student not found');
    const rows = await this.prisma.studentTermReport.findMany({
      // A card held for the term's release date stays hidden until then
      where: { enrollment: { studentId: student.id }, snapshot: { not: Prisma.AnyNull }, releasedAt: { lte: new Date() } },
      orderBy: { releasedAt: 'desc' },
      select: { termId: true, snapshot: true, releasedAt: true },
    });
    return rows.map((r) => ({ termId: r.termId, releasedAt: r.releasedAt, report: r.snapshot as any }));
  }

  async myReport(userId: string, termId: string) {
    const all = await this.myReports(userId);
    const hit = all.find((r) => r.termId === termId);
    if (!hit) throw new NotFoundException('Your report card for this term has not been released yet');
    return hit.report;
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private async teacherNames(ids: string[]) {
    const rows = ids.length
      ? await this.prisma.teacher.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, firstName: true, lastName: true } })
      : [];
    return new Map(rows.map((t) => [t.id, `${t.firstName} ${t.lastName}`.trim()]));
  }

  private async notifyTeacher(teacherId: string, schoolId: string, msg: { title: string; subtitle: string; body: string; link: string }) {
    const t = await this.prisma.teacher.findUnique({ where: { id: teacherId }, select: { userId: true } });
    if (!t?.userId) return;
    await this.notifications
      .notifyUsers([t.userId], { schoolId, role: 'TEACHER', type: 'RESULTS', ...msg })
      .catch((e) => this.logger.warn(`Teacher notice failed: ${e}`));
  }
}

/** YYYY-MM-DD for the day in Lagos. */
function lagosDate(d: Date) {
  return new Date(d.getTime() + 3_600_000).toISOString().slice(0, 10);
}

/** "Friday 19 December" in Lagos. */
function lagosDay(d: Date) {
  return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Africa/Lagos' });
}
