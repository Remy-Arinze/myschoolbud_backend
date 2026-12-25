import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { SchoolSettingsService } from '../school-settings/school-settings.service';
import { teacherArms } from '../people/teacher-arms';
import { DASHBOARD_CACHE_INVALIDATE } from '../common/redis/dashboard-cache.events';
import { addDays, asDbDate, checkDay, type Holiday, inTerm, isValidDay, lagosToday, schoolDaysUntil, type TermDays, ymd } from './school-days';

/** Who is asking: an admin (optionally locked to one section) or a teacher. */
export type AttendanceActor = { userId: string; isAdmin: boolean; teacherId: string | null; section: string | null };

export type RegisterEntry = { enrollmentId: string; status: string; remarks?: string | null };

/** Present and Late count as in school, everywhere: registers, insights and report cards. */
const IN_SCHOOL = new Set(['PRESENT', 'LATE']);
const DEFAULT_STATUSES = ['PRESENT', 'ABSENT', 'LATE', 'EXCUSED', 'SICK'];
/** Consecutive absences that put a student on the admin's watch list. */
const ABSENT_RUN = 3;

type Arm = { id: string; name: string; classTeacherId: string | null; classLevel: { name: string; type: string } };
type TermRow = TermDays & { id: string; name: string };
/** Which classes a figure covers: a whole section, or one class. */
type Scope = { section: string } | { armId: string };
type DayMark = { enrollmentId: string; status: string; remarks: string | null; updatedAt: Date; markedById: string | null };
type RegisterContext = Awaited<ReturnType<AttendanceService['registerContext']>>;

const fullName = (u: { firstName: string | null; lastName: string | null } | null) => (u ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || null : null);

@Injectable()
export class AttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SchoolSettingsService,
    private readonly events: EventEmitter2,
  ) {}

  // ─── One class, one day ────────────────────────────────────────────────────────────────

  /** The register for a class on a day: who is in the class, what is marked, and whether it can change. */
  async getRegister(schoolId: string, actor: AttendanceActor, classArmId: string, day: string) {
    const ctx = await this.registerContext(schoolId, actor, classArmId, day);
    return this.registerView(ctx, ctx.marks, ctx.markedBy);
  }

  /** Save a whole register in one statement: every student's mark for the day. */
  async saveRegister(schoolId: string, actor: AttendanceActor, body: { classArmId?: string; date?: string; entries?: RegisterEntry[] }) {
    const classArmId = body?.classArmId;
    const day = body?.date;
    if (!classArmId || !isValidDay(day)) throw new BadRequestException('Say which class and which day.');
    const entries = Array.isArray(body.entries) ? body.entries : [];
    if (entries.length === 0) throw new BadRequestException('Mark at least one student.');
    if (entries.length > 500) throw new BadRequestException('Too many students in one register.');

    const ctx = await this.registerContext(schoolId, actor, classArmId, day);
    if (!ctx.edit.ok) throw new BadRequestException(ctx.edit.reason);

    const inClass = new Set(ctx.enrollments.map((e) => e.id));
    const allowed = new Set(ctx.statuses);
    const rows = new Map<string, { status: string; remarks: string | null }>();
    for (const e of entries) {
      if (!e?.enrollmentId || !inClass.has(e.enrollmentId)) throw new BadRequestException('A student in this register is not in this class.');
      const status = String(e.status ?? '').toUpperCase();
      if (!allowed.has(status)) throw new BadRequestException(`"${e.status}" is not one of this school's register marks.`);
      const remarks = typeof e.remarks === 'string' && e.remarks.trim() ? e.remarks.trim().slice(0, 200) : null;
      rows.set(e.enrollmentId, { status, remarks });
    }

    const list = [...rows.entries()];
    const [, me] = await Promise.all([
      this.prisma.$executeRaw`
        INSERT INTO "Attendance" ("id", "enrollmentId", "teacherId", "markedById", "date", "status", "remarks", "createdAt", "updatedAt")
        SELECT i.id, i.enrollment_id, ${actor.teacherId}, ${actor.userId}, ${asDbDate(day)}::date, i.status, NULLIF(i.remarks, ''), now(), now()
        FROM unnest(
          ${list.map(() => randomUUID())}::text[],
          ${list.map(([id]) => id)}::text[],
          ${list.map(([, r]) => r.status)}::text[],
          ${list.map(([, r]) => r.remarks ?? '')}::text[]
        ) AS i(id, enrollment_id, status, remarks)
        ON CONFLICT ("enrollmentId", "date") DO UPDATE
          SET "status" = EXCLUDED."status", "remarks" = EXCLUDED."remarks",
              "teacherId" = COALESCE(EXCLUDED."teacherId", "Attendance"."teacherId"),
              "markedById" = EXCLUDED."markedById", "updatedAt" = now()`,
      this.prisma.user.findUnique({ where: { id: actor.userId }, select: { firstName: true, lastName: true } }),
    ]);
    this.events.emit(DASHBOARD_CACHE_INVALIDATE, { schoolId });
    const marks = await this.prisma.attendance.findMany({
      where: { enrollmentId: { in: [...inClass] }, date: asDbDate(day) },
      select: { enrollmentId: true, status: true, remarks: true, updatedAt: true, markedById: true },
    });
    return this.registerView(ctx, marks, fullName(me));
  }

  private registerView(ctx: RegisterContext, marks: DayMark[], markedBy: string | null) {
    const byEnrollment = new Map(marks.map((m) => [m.enrollmentId, m]));
    let last: DayMark | null = null;
    for (const m of marks) if (!last || m.updatedAt > last.updatedAt) last = m;

    // Absences in a row before this day, so the teacher sees who has been away
    const before = new Map<string, number>();
    const broken = new Set<string>();
    for (const r of ctx.recent) {
      if (broken.has(r.enrollmentId)) continue;
      if (r.status === 'ABSENT') before.set(r.enrollmentId, (before.get(r.enrollmentId) ?? 0) + 1);
      else broken.add(r.enrollmentId);
    }

    const students = ctx.enrollments.map((e) => {
      const m = byEnrollment.get(e.id);
      return {
        enrollmentId: e.id,
        studentId: e.student.id,
        name: `${e.student.firstName} ${e.student.lastName}`.trim(),
        photo: e.student.profileImage ?? null,
        status: m?.status ?? null,
        remarks: m?.remarks ?? null,
        absentBefore: before.get(e.id) ?? 0,
      };
    });
    const counts = { present: 0, absent: 0, late: 0, other: 0 };
    for (const st of students) {
      if (!st.status) continue;
      if (st.status === 'PRESENT') counts.present++;
      else if (st.status === 'ABSENT') counts.absent++;
      else if (st.status === 'LATE') counts.late++;
      else counts.other++;
    }
    const markedCount = students.filter((st) => st.status).length;

    return {
      date: ctx.day,
      today: ctx.today,
      arm: { id: ctx.arm.id, name: `${ctx.arm.classLevel.name} ${ctx.arm.name}`, section: ctx.arm.classLevel.type },
      term: ctx.term ? { id: ctx.term.id, name: ctx.term.name } : null,
      schoolDay: ctx.check.schoolDay,
      reason: ctx.check.schoolDay ? null : ctx.check.reason ?? null,
      taken: markedCount > 0,
      complete: students.length > 0 && markedCount >= students.length,
      markedAt: last?.updatedAt ?? null,
      markedBy: last ? markedBy : null,
      canEdit: ctx.edit.ok,
      cannotEditReason: ctx.edit.ok ? null : ctx.edit.reason ?? null,
      editableUntil: ctx.edit.until,
      statuses: ctx.statuses,
      counts,
      students,
    };
  }

  /**
   * Everything a register read or write needs, checked: the class, the day, and who may change it.
   * Two trips to the database: what doesn't depend on the class's section, then what does.
   */
  private async registerContext(schoolId: string, actor: AttendanceActor, classArmId: string, day: string) {
    if (!isValidDay(day)) throw new BadRequestException('Pick a day.');
    const today = lagosToday();
    if (day > today) throw new BadRequestException('Registers are taken on the day, not ahead of it.');

    const inArm = { schoolId, classArmId, isActive: true };
    const [arm, teaches, enrollments, policy, marks, recent] = await Promise.all([
      this.prisma.classArm.findFirst({
        where: { id: classArmId, classLevel: { schoolId } },
        select: { id: true, name: true, classTeacherId: true, classLevel: { select: { name: true, type: true } } },
      }) as Promise<Arm | null>,
      actor.isAdmin || !actor.teacherId ? Promise.resolve(null) : teacherArms(this.prisma as never, actor.teacherId),
      this.prisma.enrollment.findMany({
        where: inArm,
        select: { id: true, student: { select: { id: true, firstName: true, lastName: true, profileImage: true } } },
        orderBy: [{ student: { lastName: 'asc' } }, { student: { firstName: 'asc' } }],
      }),
      this.settings.getAttendancePolicy(schoolId),
      this.prisma.attendance.findMany({
        where: { enrollment: inArm, date: asDbDate(day) },
        select: { enrollmentId: true, status: true, remarks: true, updatedAt: true, markedById: true },
      }),
      this.prisma.attendance.findMany({
        where: { enrollment: inArm, date: { gte: asDbDate(addDays(day, -28)), lt: asDbDate(day) } },
        select: { enrollmentId: true, status: true },
        orderBy: { date: 'desc' },
      }),
    ]);
    if (!arm) throw new NotFoundException('Class not found');
    if (actor.isAdmin && actor.section && arm.classLevel.type !== actor.section) {
      throw new ForbiddenException('This class is in a section you do not manage.');
    }
    if (!actor.isAdmin && !teaches?.has(arm.id)) {
      throw new ForbiddenException('You can only take the register for classes you teach.');
    }

    let lastBy: string | null = null;
    let lastAt = 0;
    for (const m of marks) if (m.markedById && m.updatedAt.getTime() > lastAt) [lastBy, lastAt] = [m.markedById, m.updatedAt.getTime()];
    const [term, holidays, who] = await Promise.all([
      this.termOn(schoolId, arm.classLevel.type, day),
      this.holidaysOn(schoolId, arm.classLevel.type, day, day),
      lastBy ? this.prisma.user.findUnique({ where: { id: lastBy }, select: { firstName: true, lastName: true } }) : Promise.resolve(null),
    ]);
    const check = checkDay(day, term, holidays);
    const statuses = (policy?.statusOptions?.length ? policy.statusOptions : DEFAULT_STATUSES).map((x: string) => x.toUpperCase());
    for (const must of ['ABSENT', 'PRESENT']) if (!statuses.includes(must)) statuses.unshift(must);
    const windowHours = Math.max(0, Number(policy?.markingWindowHours ?? 24));

    // Teachers can fix a register until the window after that school day closes; admins any time
    let edit: { ok: boolean; reason?: string; until: string | null };
    const until = new Date(asDbDate(addDays(day, 1)).getTime() - 60 * 60_000 + windowHours * 3_600_000).toISOString();
    if (!check.schoolDay) edit = { ok: false, reason: `${check.reason}: no register that day.`, until: null };
    else if (enrollments.length === 0) edit = { ok: false, reason: 'No students in this class yet.', until: null };
    else if (actor.isAdmin) edit = { ok: true, until: null };
    else if (Date.now() > Date.parse(until)) {
      edit = {
        ok: false,
        reason: windowHours === 0 ? 'Registers can only be changed on the day. Ask an admin to fix it.' : 'The time to change this register has passed. Ask an admin to fix it.',
        until,
      };
    } else edit = { ok: true, until };

    return { day, today, arm, term, check, enrollments, statuses, edit, marks, recent, markedBy: fullName(who) };
  }

  // ─── The whole school, one day ─────────────────────────────────────────────────────────

  /**
   * The admin's day: every class's register (taken or not, present and absent), students absent
   * several school days in a row, and students under the school's minimum for the term.
   */
  async getDay(schoolId: string, section: string, day: string) {
    if (!isValidDay(day)) throw new BadRequestException('Pick a day.');
    const today = lagosToday();
    if (day > today) throw new BadRequestException('Pick today or an earlier day.');
    section = section.toUpperCase();

    // Two trips: everything filtered by section, then the term's figures once the term is known
    const [term, holidays, armCounts, policy, armRows, marks, runs] = await Promise.all([
      this.termOn(schoolId, section, day),
      this.holidaysOn(schoolId, section, day, day),
      this.prisma.enrollment.groupBy({
        by: ['classArmId'],
        where: { schoolId, isActive: true, classArmId: { not: null }, classArm: { isActive: true, classLevel: { type: section } } },
        _count: { _all: true },
      }),
      this.settings.getAttendancePolicy(schoolId),
      this.prisma.classArm.findMany({
        where: { isActive: true, classLevel: { schoolId, type: section }, enrollments: { some: { schoolId, isActive: true } } },
        select: {
          id: true,
          name: true,
          classLevel: { select: { name: true, level: true } },
          classTeacher: { select: { firstName: true, lastName: true } },
        },
      }),
      this.prisma.$queryRaw<{ arm_id: string; status: string; n: bigint }[]>`
        SELECT e."classArmId" AS arm_id, a.status, count(*) AS n
        FROM "Attendance" a
        JOIN "Enrollment" e ON e.id = a."enrollmentId"
        JOIN "ClassArm" ca ON ca.id = e."classArmId" AND ca."isActive"
        JOIN "ClassLevel" cl ON cl.id = ca."classLevelId" AND cl.type = ${section}
        WHERE e."schoolId" = ${schoolId} AND e."isActive" AND a.date = ${asDbDate(day)}::date
        GROUP BY 1, 2`,
      this.absentRuns(schoolId, { section }, day),
    ]);
    const check = checkDay(day, term, holidays);
    const minPercent = Number(policy?.minAttendancePercent ?? 75);
    const termRates = term ? await this.belowMinimum(schoolId, { section }, term, day, minPercent) : [];
    const arms = armRows.map((a) => ({
      ...a,
      teacher: a.classTeacher ? `${a.classTeacher.firstName} ${a.classTeacher.lastName}`.trim() : null,
    }));
    const size = new Map(armCounts.map((a) => [a.classArmId!, a._count._all]));

    const byArm = new Map<string, { present: number; absent: number; late: number; other: number; marked: number }>();
    for (const m of marks) {
      const c = byArm.get(m.arm_id) ?? { present: 0, absent: 0, late: 0, other: 0, marked: 0 };
      const n = Number(m.n);
      c.marked += n;
      if (m.status === 'PRESENT') c.present += n;
      else if (m.status === 'ABSENT') c.absent += n;
      else if (m.status === 'LATE') c.late += n;
      else c.other += n;
      byArm.set(m.arm_id, c);
    }

    const classes = arms
      .map((a) => {
        const c = byArm.get(a.id) ?? { present: 0, absent: 0, late: 0, other: 0, marked: 0 };
        return {
          classArmId: a.id,
          name: `${a.classLevel.name} ${a.name}`,
          order: a.classLevel.level ?? 0,
          formTeacher: a.teacher,
          students: size.get(a.id) ?? 0,
          taken: c.marked > 0,
          ...c,
        };
      })
      .sort((x, y) => x.order - y.order || x.name.localeCompare(y.name));

    const totals = classes.reduce(
      (t, c) => ({
        classes: t.classes + 1,
        taken: t.taken + (c.taken ? 1 : 0),
        students: t.students + c.students,
        present: t.present + c.present,
        absent: t.absent + c.absent,
        late: t.late + c.late,
        other: t.other + c.other,
      }),
      { classes: 0, taken: 0, students: 0, present: 0, absent: 0, late: 0, other: 0 },
    );

    return {
      date: day,
      today,
      section,
      schoolDay: check.schoolDay,
      reason: check.schoolDay ? null : check.reason,
      term: term ? { id: term.id, name: term.name } : null,
      minPercent,
      totals,
      classes: classes.map(({ order: _order, ...c }) => c),
      absentRuns: runs,
      belowMinimum: termRates,
    };
  }

  /**
   * One class's attendance for its current term, for the class page: registers taken so far,
   * the share of marks that were in school, today's register, and who needs following up.
   */
  async classTerm(schoolId: string, armId: string, section: string) {
    const today = lagosToday();
    const [term, holidays, policy] = await Promise.all([
      this.termOn(schoolId, section, today),
      // Terms run under four months: this covers every holiday since the term began
      this.holidaysOn(schoolId, section, addDays(today, -150), today),
      this.settings.getAttendancePolicy(schoolId),
    ]);
    if (!term) return { term: null, today, schoolDay: false, minPercent: Number(policy?.minAttendancePercent ?? 75) };
    const minPercent = Number(policy?.minAttendancePercent ?? 75);
    const from = asDbDate(ymd(term.startDate));
    const [[row], runs, below] = await Promise.all([
      this.prisma.$queryRaw<{ days: bigint; marked: bigint; present: bigint; today_marked: bigint; today_absent: bigint }[]>`
        SELECT count(DISTINCT a.date) AS days, count(*) AS marked,
               count(*) FILTER (WHERE a.status IN ('PRESENT', 'LATE')) AS present,
               count(*) FILTER (WHERE a.date = ${asDbDate(today)}::date) AS today_marked,
               count(*) FILTER (WHERE a.date = ${asDbDate(today)}::date AND a.status = 'ABSENT') AS today_absent
        FROM "Attendance" a JOIN "Enrollment" e ON e.id = a."enrollmentId"
        WHERE e."schoolId" = ${schoolId} AND e."isActive" AND e."classArmId" = ${armId}
          AND a.date >= ${from}::date AND a.date <= ${asDbDate(today)}::date`,
      this.absentRuns(schoolId, { armId }, today),
      this.belowMinimum(schoolId, { armId }, term, today, minPercent),
    ]);
    const marked = Number(row?.marked ?? 0);
    return {
      term: { id: term.id, name: term.name },
      today,
      schoolDay: checkDay(today, term, holidays).schoolDay,
      minPercent,
      registersTaken: Number(row?.days ?? 0),
      schoolDaysSoFar: schoolDaysUntil(term, holidays, today).length,
      inSchoolPercent: marked ? Math.round((Number(row?.present ?? 0) * 1000) / marked) / 10 : null,
      todayTaken: Number(row?.today_marked ?? 0) > 0,
      todayAbsent: Number(row?.today_absent ?? 0),
      absentRuns: runs,
      belowMinimum: below,
    };
  }

  /** Is the school open today for this section? Weekends, term dates, half-term and calendar holidays. */
  async today(schoolId: string, section: string): Promise<{ day: string; schoolDay: boolean; reason?: string }> {
    const day = lagosToday();
    const [term, holidays] = await Promise.all([this.termOn(schoolId, section, day), this.holidaysOn(schoolId, section, day, day)]);
    return { day, ...checkDay(day, term, holidays) };
  }

  /** Registers not taken today, per section: the Overview's to-do reads this. */
  async untakenToday(schoolId: string, section: string): Promise<{ count: number; schoolDay: boolean }> {
    const day = lagosToday();
    const [term, holidays] = await Promise.all([this.termOn(schoolId, section, day), this.holidaysOn(schoolId, section, day, day)]);
    if (!checkDay(day, term, holidays).schoolDay) return { count: 0, schoolDay: false };
    const [row] = await this.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(DISTINCT e."classArmId") AS n
      FROM "Enrollment" e
      JOIN "ClassArm" ca ON ca.id = e."classArmId" AND ca."isActive"
      JOIN "ClassLevel" cl ON cl.id = ca."classLevelId" AND cl.type = ${section}
      WHERE e."schoolId" = ${schoolId} AND e."isActive"
        AND NOT EXISTS (
          SELECT 1 FROM "Attendance" a JOIN "Enrollment" e2 ON e2.id = a."enrollmentId"
          WHERE e2."classArmId" = e."classArmId" AND e2."isActive" AND a.date = ${asDbDate(day)}::date
        )`;
    return { count: Number(row?.n ?? 0), schoolDay: true };
  }

  /** SQL that limits rows (aliased ca = ClassArm, cl = ClassLevel) to the scope's classes. */
  private scopeSql(scope: Scope) {
    return 'armId' in scope ? Prisma.sql`ca.id = ${scope.armId}` : Prisma.sql`ca."isActive" AND cl.type = ${scope.section}`;
  }

  /** Students whose latest marks up to this day are all Absent, at least ABSENT_RUN of them. */
  private async absentRuns(schoolId: string, scope: Scope, day: string) {
    const rows = await this.prisma.$queryRaw<{ enrollment_id: string; run: bigint; first_name: string; last_name: string; student_id: string; arm: string; level: string }[]>`
      WITH m AS (
        SELECT a."enrollmentId", a.status,
               row_number() OVER (PARTITION BY a."enrollmentId" ORDER BY a.date DESC) AS rn
        FROM "Attendance" a
        JOIN "Enrollment" e ON e.id = a."enrollmentId"
        JOIN "ClassArm" ca ON ca.id = e."classArmId"
        JOIN "ClassLevel" cl ON cl.id = ca."classLevelId"
        WHERE e."schoolId" = ${schoolId} AND e."isActive" AND ${this.scopeSql(scope)}
          AND a.date > ${asDbDate(addDays(day, -28))}::date AND a.date <= ${asDbDate(day)}::date
      ),
      r AS (
        SELECT "enrollmentId", COALESCE(min(rn) FILTER (WHERE status <> 'ABSENT') - 1, count(*)) AS run
        FROM m GROUP BY 1
      )
      SELECT r."enrollmentId" AS enrollment_id, r.run, s."firstName" AS first_name, s."lastName" AS last_name,
             s.id AS student_id, ca.name AS arm, cl.name AS level
      FROM r
      JOIN "Enrollment" e ON e.id = r."enrollmentId"
      JOIN "Student" s ON s.id = e."studentId"
      JOIN "ClassArm" ca ON ca.id = e."classArmId"
      JOIN "ClassLevel" cl ON cl.id = ca."classLevelId"
      WHERE r.run >= ${ABSENT_RUN}
      ORDER BY r.run DESC, s."lastName"
      LIMIT 50`;
    return rows.map((r) => ({
      studentId: r.student_id,
      name: `${r.first_name} ${r.last_name}`.trim(),
      className: `${r.level} ${r.arm}`,
      days: Number(r.run),
    }));
  }

  /** Students under the school's minimum this term, once at least 5 days are marked. */
  private async belowMinimum(schoolId: string, scope: Scope, term: TermRow, day: string, minPercent: number) {
    const rows = await this.prisma.$queryRaw<{ student_id: string; first_name: string; last_name: string; arm: string; level: string; present: bigint; marked: bigint }[]>`
      SELECT s.id AS student_id, s."firstName" AS first_name, s."lastName" AS last_name, ca.name AS arm, cl.name AS level,
             count(*) FILTER (WHERE a.status IN ('PRESENT', 'LATE')) AS present, count(*) AS marked
      FROM "Attendance" a
      JOIN "Enrollment" e ON e.id = a."enrollmentId"
      JOIN "Student" s ON s.id = e."studentId"
      JOIN "ClassArm" ca ON ca.id = e."classArmId"
      JOIN "ClassLevel" cl ON cl.id = ca."classLevelId"
      WHERE e."schoolId" = ${schoolId} AND e."isActive" AND ${this.scopeSql(scope)}
        AND a.date >= ${asDbDate(ymd(term.startDate))}::date AND a.date <= ${asDbDate(day)}::date
      GROUP BY 1, 2, 3, 4, 5
      HAVING count(*) >= 5 AND count(*) FILTER (WHERE a.status IN ('PRESENT', 'LATE')) * 100.0 / count(*) < ${minPercent}
      ORDER BY count(*) FILTER (WHERE a.status IN ('PRESENT', 'LATE')) * 1.0 / count(*) ASC
      LIMIT 50`;
    return rows.map((r) => ({
      studentId: r.student_id,
      name: `${r.first_name} ${r.last_name}`.trim(),
      className: `${r.level} ${r.arm}`,
      present: Number(r.present),
      marked: Number(r.marked),
      percent: Math.round((Number(r.present) * 100) / Number(r.marked)),
    }));
  }

  // ─── Shared lookups ────────────────────────────────────────────────────────────────────

  /** The section's term that contains this day (running or finished), if any. */
  private async termOn(schoolId: string, section: string, day: string): Promise<TermRow | null> {
    const d = asDbDate(day);
    const terms = await this.prisma.term.findMany({
      where: {
        academicSession: { schoolId, schoolType: section },
        status: { in: ['ACTIVE', 'COMPLETED'] },
        startDate: { lte: new Date(d.getTime() + 86_400_000) },
        endDate: { gte: new Date(d.getTime() - 86_400_000) },
      },
      select: { id: true, name: true, startDate: true, endDate: true, halfTermStart: true, halfTermEnd: true },
      orderBy: { startDate: 'desc' },
    });
    // The one-day slack above covers dates saved in Lagos time; inTerm applies the exact rule
    return terms.find((t) => inTerm(day, t)) ?? null;
  }

  /** Holidays on the school calendar for this section that touch the given days. */
  private async holidaysOn(schoolId: string, section: string, from: string, to: string): Promise<Holiday[]> {
    return this.prisma.event.findMany({
      where: {
        schoolId,
        type: 'HOLIDAY',
        OR: [{ schoolType: null }, { schoolType: section }],
        startDate: { lte: new Date(asDbDate(to).getTime() + 86_400_000) },
        endDate: { gte: new Date(asDbDate(from).getTime() - 86_400_000) },
      },
      select: { startDate: true, endDate: true, title: true },
    });
  }
}

export type RegisterView = Awaited<ReturnType<AttendanceService['getRegister']>>;
export type AttendanceDay = Awaited<ReturnType<AttendanceService['getDay']>>;
