import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ClassResultStatus, Prisma, ResultSheetStatus } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { SchoolSettingsService } from '../school-settings/school-settings.service';
import { NotificationService } from '../notification/notification.service';
import { UserWithContext } from '../auth/types/user-with-context.type';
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

type Actor = { userId: string; isAdmin: boolean; teacherId: string | null };

export interface ArmContext {
  schoolId: string;
  term: { id: string; name: string; academicSessionId: string; sessionName: string; endDate: Date; nextTermBegins: Date | null };
  arm: { id: string; name: string; levelId: string; levelName: string; levelType: string; classTeacherId: string | null; trackSubjectIds: string[] };
  students: { enrollmentId: string; studentId: string; userId: string; name: string; publicId: string | null; gender: string | null }[];
  subjects: { id: string; name: string; teacherIds: string[] }[];
  subjectsByStudent: Map<string, string[]>;
  columnsBySubject: Map<string, { columns: ResultColumn[]; fallback: boolean }>;
  grades: (ScoreRow & { id: string; assessmentId: string | null; teacherId: string })[];
  awaitingReview: { assessmentId: string; title: string; subjectId: string; studentId: string; columnKey: string | null }[];
  unplacedAssessments: { id: string; title: string; subjectId: string; type: string; maxScore: number }[];
  sheets: Map<string, { status: ResultSheetStatus; returnReason: string | null; submittedAt: Date | null }>;
  classResult: { status: ClassResultStatus; checkedAt: Date | null; releasedAt: Date | null; reopenReason: string | null } | null;
  reports: Map<string, { formTeacherComment: string | null; principalComment: string | null }>;
  attendance: Map<string, { present: number; marked: number }>;
  grading: GradingInput & { showPositions: boolean; principalBands: { min: number; comment: string }[]; gradeLockDaysAfterTermEnd: number };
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
    const teacher = await this.prisma.teacher.findFirst({ where: { userId: user.id, schoolId }, select: { id: true } });
    if (!teacher) throw new ForbiddenException('You are not a teacher at this school');
    return { userId: user.id, isAdmin: false, teacherId: teacher.id };
  }

  private requireAdmin(a: Actor) {
    if (!a.isAdmin) throw new ForbiddenException('Only the principal or a results admin can do this');
  }

  private isFormTeacher(a: Actor, ctx: ArmContext) {
    return !!a.teacherId && ctx.arm.classTeacherId === a.teacherId;
  }

  /** Subject teacher for this arm, the class teacher in a primary class, or an admin. */
  private canEditSubject(a: Actor, ctx: ArmContext, subjectId: string) {
    if (a.isAdmin) return true;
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
    const [term, arm, policy, enrollmentRows] = await Promise.all([
      this.prisma.term.findFirst({
        where: { id: termId, academicSession: { schoolId } },
        select: { id: true, name: true, endDate: true, nextTermBegins: true, academicSessionId: true, academicSession: { select: { name: true } } },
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
        select: { subjectId: true, teacherId: true, subjectRef: { select: { name: true } } },
      }),
      this.prisma.optionBlockOption.findMany({
        where: { block: { schoolId, classLevelId: arm.classLevel.id } },
        select: { subjectId: true, teacherId: true, subject: { select: { name: true } } },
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
        where: { enrollmentId: { in: enrollmentIds }, date: { lte: term.endDate } },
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
        endDate: term.endDate, nextTermBegins: term.nextTermBegins,
      },
      arm: {
        id: arm.id, name: arm.name, levelId: arm.classLevel.id, levelName: arm.classLevel.name, levelType: arm.classLevel.type,
        classTeacherId: arm.classTeacherId, trackSubjectIds: arm.track?.subjectIds ?? [],
      },
      students: enrollments.map((e) => ({
        enrollmentId: e.id, studentId: e.student.id, userId: e.student.userId,
        name: `${e.student.firstName} ${e.student.lastName}`.trim(), publicId: e.student.publicId, gender: e.student.gender,
      })),
      subjects: subjectRows.map((s) => ({ id: s.id, name: s.name, teacherIds: teacherIdsFor(s.id) })),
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
        .filter((a) => a.resultColumnKey)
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
        ? { status: classResult.status, checkedAt: classResult.checkedAt, releasedAt: classResult.releasedAt, reopenReason: classResult.reopenReason }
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
      scores: ctx.grades.filter((g) => !g.assessmentId || g.columnKey),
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
    const term = await this.prisma.term.findFirst({
      where: { id: termId, academicSession: { schoolId } },
      select: { id: true, academicSessionId: true, academicSession: { select: { schoolType: true } } },
    });
    if (!term) throw new NotFoundException('Term not found');
    const levelType = term.academicSession.schoolType;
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
    const [enrollRows, plan, assigned, sheets, results] = await Promise.all([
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
      this.prisma.classResult.findMany({ where: { termId, classArmId: { in: armIds } }, select: { classArmId: true, status: true, releasedAt: true } }),
    ]);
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
          formTeacher: arm.classTeacher ? `${arm.classTeacher.firstName} ${arm.classTeacher.lastName}`.trim() : null,
          students: studentsHere.length,
          subjects: subjects.size,
          sheetsSubmitted: armSheets.filter((x) => x.status === 'SUBMITTED').length,
          sheetsReturned: armSheets.filter((x) => x.status === 'RETURNED').length,
          comments: studentsHere.filter((e) => commented.has(e.id)).length,
          status: cr?.status ?? 'OPEN',
          releasedAt: cr?.releasedAt ?? null,
        };
      }),
    };
  }

  /** The arms a teacher works on this term: subjects they teach, and their form class. */
  async myClasses(schoolId: string, termId: string, user: UserWithContext) {
    const a = await this.actor(schoolId, user);
    if (!a.teacherId) return { arms: [] };
    const term = await this.prisma.term.findFirst({ where: { id: termId, academicSession: { schoolId } }, select: { academicSessionId: true } });
    if (!term) throw new NotFoundException('Term not found');
    const [teaching, form] = await Promise.all([
      this.prisma.classTeacher.findMany({
        where: { teacherId: a.teacherId, classArmId: { not: null }, subjectId: { not: null }, OR: [{ sessionId: term.academicSessionId }, { sessionId: null }] },
        select: { classArmId: true, subjectId: true, subjectRef: { select: { name: true } } },
      }),
      this.prisma.classArm.findMany({ where: { classTeacherId: a.teacherId, isActive: true }, select: { id: true } }),
    ]);
    const ids = [...new Set([...teaching.map((t) => t.classArmId!), ...form.map((f) => f.id)])];
    const arms = await this.prisma.classArm.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, classLevel: { select: { name: true, level: true } } },
      orderBy: [{ classLevel: { level: 'asc' } }, { name: 'asc' }],
    });
    return {
      arms: arms.map((arm) => ({
        armId: arm.id,
        name: `${arm.classLevel.name} ${arm.name}`.trim(),
        isFormClass: form.some((f) => f.id === arm.id),
        subjects: [
          ...new Map(teaching.filter((t) => t.classArmId === arm.id).map((t) => [t.subjectId!, { id: t.subjectId!, name: t.subjectRef?.name ?? 'Subject' }])).values(),
        ].sort((x, y) => x.name.localeCompare(y.name)),
      })),
    };
  }

  /** The whole class: every student's subjects, totals, positions, comments; for form teachers and admins. */
  async classView(schoolId: string, termId: string, armId: string, user: UserWithContext) {
    const [a, ctx] = await Promise.all([this.actor(schoolId, user), this.loadArm(schoolId, termId, armId)]);
    const teachesHere = ctx.subjects.some((s) => a.teacherId && s.teacherIds.includes(a.teacherId));
    if (!a.isAdmin && !this.isFormTeacher(a, ctx) && !teachesHere) throw new ForbiddenException('This is not one of your classes');
    const result = this.calculate(ctx);
    const teacherNames = await this.teacherNames(ctx.subjects.flatMap((s) => s.teacherIds));
    return {
      term: { id: ctx.term.id, name: ctx.term.name, session: ctx.term.sessionName },
      arm: { id: ctx.arm.id, name: `${ctx.arm.levelName} ${ctx.arm.name}`.trim() },
      status: ctx.classResult?.status ?? 'OPEN',
      releasedAt: ctx.classResult?.releasedAt ?? null,
      reopenReason: ctx.classResult?.reopenReason ?? null,
      showPositions: ctx.grading.showPositions,
      lockedReason: this.locked(ctx),
      can: {
        comment: a.isAdmin || this.isFormTeacher(a, ctx),
        principalComment: a.isAdmin,
        check: a.isAdmin || this.isFormTeacher(a, ctx),
        release: a.isAdmin,
        returnSheet: a.isAdmin || this.isFormTeacher(a, ctx),
      },
      subjects: ctx.subjects.map((s) => ({
        id: s.id,
        name: s.name,
        teachers: s.teacherIds.map((id) => teacherNames.get(id)).filter(Boolean),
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
    const locked =
      this.locked(ctx) ?? (status === ResultSheetStatus.SUBMITTED ? 'Submitted. It can be returned to you if it needs a change.' : null) ?? noTeacher;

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
    dto: { enrollmentId: string; columnKey: string; score: number | null; absent?: boolean },
    user: UserWithContext,
  ) {
    const [a, ctx] = await Promise.all([this.actor(schoolId, user), this.loadArm(schoolId, termId, armId)]);
    if (!this.canEditSubject(a, ctx, subjectId)) throw new ForbiddenException('You do not teach this subject here');
    const locked = this.locked(ctx);
    if (locked) throw new BadRequestException(locked);
    if (this.sheetStatus(ctx, subjectId) === ResultSheetStatus.SUBMITTED) {
      throw new BadRequestException('This sheet is submitted. Ask for it to be returned to change a score.');
    }
    const student = ctx.students.find((s) => s.enrollmentId === dto.enrollmentId);
    if (!student || !ctx.subjectsByStudent.get(dto.enrollmentId)?.includes(subjectId)) {
      throw new BadRequestException('That student does not take this subject');
    }
    const cols = ctx.columnsBySubject.get(subjectId)!;
    const col = cols.columns.find((c) => c.key === dto.columnKey);
    if (!col) throw new BadRequestException('Unknown column');
    if (dto.score != null && (dto.score < 0 || dto.score > col.weight)) {
      throw new BadRequestException(`${col.name} is out of ${col.weight}`);
    }
    const fed = ctx.grades.some((g) => g.enrollmentId === dto.enrollmentId && g.subjectId === subjectId && g.assessmentId && g.columnKey === col.key);
    if (fed) throw new BadRequestException(`${col.name} comes from an online assessment. Change it by re-marking the submission.`);

    const existing = ctx.grades.find(
      (g) => g.enrollmentId === dto.enrollmentId && g.subjectId === subjectId && !g.assessmentId && g.assessmentName?.trim().toLowerCase() === col.name.trim().toLowerCase(),
    );
    if (dto.score == null && !dto.absent) {
      if (existing) {
        await this.prisma.grade.delete({ where: { id: existing.id } });
        ctx.grades = ctx.grades.filter((g) => g.id !== existing.id);
      }
      return this.sheetRow(a, ctx, subjectId, dto.enrollmentId);
    }
    const teacherId = a.teacherId ?? ctx.subjects.find((s) => s.id === subjectId)?.teacherIds.at(0) ?? existing?.teacherId;
    if (!teacherId) throw new BadRequestException('Give this subject a teacher before entering scores');
    const subjectName = ctx.subjects.find((s) => s.id === subjectId)!.name;
    const data = {
      score: dto.absent ? 0 : dto.score!,
      maxScore: col.weight,
      isAbsent: !!dto.absent,
      gradeType: col.gradeType as any,
      assessmentName: col.name,
    };
    if (existing) {
      await this.prisma.grade.update({ where: { id: existing.id }, data });
      Object.assign(existing, { score: data.score, maxScore: data.maxScore, isAbsent: data.isAbsent });
    } else {
      const created = await this.prisma.grade.create({
        data: {
          ...data,
          enrollmentId: dto.enrollmentId,
          teacherId,
          termId,
          subjectId,
          subject: subjectName,
          term: ctx.term.name,
          academicYear: ctx.term.sessionName,
          isPublished: false,
        },
        select: { id: true },
      });
      ctx.grades.push({
        id: created.id, enrollmentId: dto.enrollmentId, subjectId, assessmentName: col.name, gradeType: col.gradeType,
        score: data.score, maxScore: data.maxScore, isAbsent: data.isAbsent, assessmentId: null, teacherId, columnKey: null,
      });
    }
    return this.sheetRow(a, ctx, subjectId, dto.enrollmentId);
  }

  /** The refreshed row (and class figures) after a save, worked out from what was just loaded and written. */
  private sheetRow(a: Actor, ctx: ArmContext, subjectId: string, enrollmentId: string) {
    const s = this.buildSheet(a, ctx, subjectId);
    return { row: s.rows.find((r) => r.enrollmentId === enrollmentId) ?? null, stats: s.stats, rows: s.rows.map((r) => ({ enrollmentId: r.enrollmentId, position: r.position })) };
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
    if (!a.isAdmin && !this.isFormTeacher(a, ctx)) throw new ForbiddenException('Only the form teacher or the principal can return a sheet');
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
    if (!a.isAdmin && !this.isFormTeacher(a, ctx)) throw new ForbiddenException('Only the form teacher or the principal can check a class');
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
    const a = await this.actor(schoolId, user);
    this.requireAdmin(a);
    const ctx = await this.loadArm(schoolId, termId, armId);
    if (this.released(ctx)) throw new BadRequestException('Already released');
    // A class with no form teacher can go straight from submitted sheets to release
    const blockers = this.blockers(ctx, !!ctx.arm.classTeacherId && ctx.classResult?.status !== 'CHECKED');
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
        releasedAt: now.toISOString(),
      };
      const json = snapshot as unknown as Prisma.InputJsonValue;
      return this.prisma.studentTermReport.upsert({
        where: { termId_enrollmentId: { termId, enrollmentId: r.enrollmentId } },
        create: { schoolId, termId, enrollmentId: r.enrollmentId, classArmId: armId, snapshot: json, releasedAt: now, principalComment: snapshot.principalComment },
        update: { snapshot: json, releasedAt: now, principalComment: snapshot.principalComment },
      });
    });

    await this.prisma.$transaction([
      ...ops,
      this.prisma.classResult.upsert({
        where: { termId_classArmId: { termId, classArmId: armId } },
        create: { schoolId, termId, classArmId: armId, status: 'RELEASED', releasedById: user.id, releasedAt: now },
        update: { status: 'RELEASED', releasedById: user.id, releasedAt: now },
      }),
    ]);

    await this.notifications
      .notifyUsers(
        ctx.students.map((s) => s.userId),
        {
          schoolId,
          role: 'STUDENT',
          type: 'RESULTS',
          title: 'Results',
          subtitle: ctx.term.name,
          body: `Your ${ctx.term.name} report card is ready.`,
          link: `/dashboard/student/results?term=${termId}`,
        },
      )
      .catch((e) => this.logger.warn(`Release notice failed: ${e}`));
    return { status: 'RELEASED', students: ctx.students.length };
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
    const arm = await this.prisma.classArm.findFirst({ where: { id: armId, classLevel: { schoolId } }, select: { classTeacherId: true } });
    if (!arm) throw new NotFoundException('Class not found');
    if (!a.isAdmin && arm.classTeacherId !== a.teacherId) throw new ForbiddenException('Only the form teacher or the principal can print these');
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
      where: { enrollment: { studentId: student.id }, snapshot: { not: Prisma.AnyNull } },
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
