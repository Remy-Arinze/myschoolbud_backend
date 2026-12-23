import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../database/prisma.service';
import { authCache } from '../auth/auth-cache';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { PermissionResource, hasPrincipalAccess } from '../schools/dto/permission.dto';
import { DASHBOARD_CACHE_INVALIDATE } from '../common/redis/dashboard-cache.events';

/** Why a student's time at a school ended. Moving up a level is not an ending. */
export const LEAVING_REASONS = ['LEFT', 'TRANSFERRED_OUT', 'GRADUATED', 'EXPELLED', 'DECEASED', 'OTHER'] as const;
export type LeavingReason = (typeof LEAVING_REASONS)[number];
/** Reasons an admin can record by hand: transfers and graduation are recorded by their own flows. */
const MANUAL_REASONS: LeavingReason[] = ['LEFT', 'EXPELLED', 'DECEASED', 'OTHER'];
/** A withdrawal can be undone for this long */
const UNDO_DAYS = 7;

/**
 * A student's profile at a school, as one read: where they are (or when and why they left),
 * attendance this term, released report cards, fees, and their history here.
 * Plus leaving: withdraw with a reason, undo for a few days, and delete records entered by mistake.
 */
@Injectable()
export class StudentHubService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
  ) {}

  async hub(schoolId: string, studentId: string, user: UserWithContext) {
    const [enrollments, reports, canSeeFees, transfers] = await Promise.all([
      this.prisma.enrollment.findMany({
        where: { schoolId, studentId },
        orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
        select: {
          id: true,
          isActive: true,
          classLevel: true,
          academicYear: true,
          createdAt: true,
          endedAt: true,
          endReason: true,
          endNote: true,
          endedById: true,
          updatedAt: true,
          classArm: {
            select: {
              id: true,
              name: true,
              classLevel: { select: { name: true, type: true } },
              classTeacher: { select: { id: true, firstName: true, lastName: true } },
            },
          },
        },
      }),
      this.prisma.$queryRaw<{ term_id: string; term_name: string; session: string | null; arm_id: string; average: number | null; position: number | null; class_size: number | null; present: number | null; marked: number | null }[]>`
        SELECT t.id AS term_id, t.name AS term_name, s.name AS session, r."classArmId" AS arm_id,
               (r.snapshot->>'average')::float AS average, CASE WHEN (r.snapshot->>'showPositions')::boolean THEN (r.snapshot->>'position')::int END AS position,
               (r.snapshot->>'classSize')::int AS class_size,
               (r.snapshot->'attendance'->>'present')::int AS present, (r.snapshot->'attendance'->>'marked')::int AS marked
        FROM "StudentTermReport" r
        JOIN "Enrollment" e ON e.id = r."enrollmentId"
        JOIN "Term" t ON t.id = r."termId"
        LEFT JOIN "AcademicSession" s ON s.id = t."academicSessionId"
        WHERE r."schoolId" = ${schoolId} AND e."studentId" = ${studentId} AND r."releasedAt" IS NOT NULL AND r."releasedAt" <= now() AND r.snapshot IS NOT NULL
        ORDER BY t."startDate" DESC`,
      this.canSeeFees(schoolId, user),
      this.prisma.transfer.findMany({
        where: { studentId, OR: [{ fromSchoolId: schoolId }, { toSchoolId: schoolId }] },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          status: true,
          fromSchoolId: true,
          toSchoolId: true,
          createdAt: true,
          completedAt: true,
          fromSchool: { select: { name: true } },
          toSchool: { select: { name: true } },
        },
      }),
    ]);
    if (!enrollments.length) throw new NotFoundException('This student has no record at your school');
    const current = enrollments[0];

    const armId = current.isActive ? current.classArm?.id : null;
    const [term, fees, removable, endedBy] = await Promise.all([
      current.isActive && current.classArm
        ? this.prisma.term.findFirst({
            where: { status: 'ACTIVE', academicSession: { schoolId, schoolType: current.classArm.classLevel.type } },
            orderBy: { startDate: 'desc' },
            select: { id: true, name: true, startDate: true },
          })
        : Promise.resolve(null),
      canSeeFees ? this.feesFor(schoolId, studentId) : Promise.resolve(null),
      this.whatIsAttached(schoolId, studentId),
      current.endedById ? this.prisma.user.findUnique({ where: { id: current.endedById }, select: { firstName: true, lastName: true } }) : Promise.resolve(null),
    ]);
    const marks = term
      ? await this.prisma.attendance.findMany({
          where: { enrollmentId: current.id, date: { gte: new Date(term.startDate.toISOString().slice(0, 10)) } },
          orderBy: { date: 'desc' },
          select: { date: true, status: true, remarks: true },
        })
      : [];
    const present = marks.filter((m) => m.status === 'PRESENT' || m.status === 'LATE').length;

    const ended = !current.isActive && current.endedAt;
    const undoUntil = ended && current.endedById && MANUAL_REASONS.includes(current.endReason as LeavingReason)
      ? new Date(current.updatedAt.getTime() + UNDO_DAYS * 86_400_000)
      : null;

    return {
      status: current.isActive ? 'ENROLLED' : ended ? 'LEFT' : 'INACTIVE',
      current: {
        enrollmentId: current.id,
        classArmId: armId ?? current.classArm?.id ?? null,
        className: current.classArm ? `${current.classArm.classLevel.name} ${current.classArm.name}`.trim() : current.classLevel,
        section: current.classArm?.classLevel.type ?? null,
        academicYear: current.academicYear,
        formTeacher: current.classArm?.classTeacher
          ? { id: current.classArm.classTeacher.id, name: `${current.classArm.classTeacher.firstName} ${current.classArm.classTeacher.lastName}`.trim() }
          : null,
      },
      leaving: ended
        ? {
            endedAt: current.endedAt,
            reason: current.endReason,
            note: current.endNote,
            by: endedBy ? `${endedBy.firstName ?? ''} ${endedBy.lastName ?? ''}`.trim() || null : null,
            undoUntil: undoUntil && undoUntil > new Date() ? undoUntil : null,
          }
        : null,
      attendance: term
        ? {
            term: { id: term.id, name: term.name, startDate: term.startDate },
            marked: marks.length,
            present,
            absent: marks.filter((m) => m.status === 'ABSENT').length,
            percent: marks.length ? Math.round((present * 1000) / marks.length) / 10 : null,
            recent: marks.slice(0, 20).map((m) => ({ date: m.date.toISOString().slice(0, 10), status: m.status, remarks: m.remarks })),
          }
        : null,
      reportCards: reports.map((r) => ({
        termId: r.term_id,
        termName: r.term_name,
        session: r.session,
        classArmId: r.arm_id,
        average: r.average,
        position: r.position,
        classSize: r.class_size,
        attendance: r.marked ? { present: r.present ?? 0, marked: r.marked } : null,
      })),
      fees,
      // One line per class and year: a new term gives the student a fresh enrollment in the same class
      history: enrollments
        .map((e) => ({
          enrollmentId: e.id,
          academicYear: e.academicYear,
          className: e.classArm ? `${e.classArm.classLevel.name} ${e.classArm.name}`.trim() : e.classLevel,
          active: e.isActive,
          since: e.createdAt,
          endedAt: e.endedAt,
          endReason: e.endReason,
        }))
        .filter((h, i, all) => all.findIndex((x) => x.className === h.className && x.academicYear === h.academicYear) === i),
      transfers: transfers.map((t) => ({
        id: t.id,
        direction: t.fromSchoolId === schoolId ? 'OUT' : 'IN',
        otherSchool: t.fromSchoolId === schoolId ? t.toSchool?.name ?? null : t.fromSchool?.name ?? null,
        status: t.status,
        createdAt: t.createdAt,
        completedAt: t.completedAt,
      })),
      removable,
    };
  }

  /**
   * The student leaves this school: their place closes (out of class lists, registers and new
   * fee bills) and everything they did here stays on record.
   */
  async withdraw(schoolId: string, studentId: string, user: UserWithContext, body: { reason?: string; date?: string; note?: string }) {
    const reason = String(body?.reason ?? '').toUpperCase() as LeavingReason;
    if (!MANUAL_REASONS.includes(reason)) {
      throw new BadRequestException('Pick why the student is leaving. Transfers and graduation are recorded by their own steps.');
    }
    const date = body?.date ? new Date(`${body.date}T12:00:00Z`) : new Date();
    if (Number.isNaN(date.getTime())) throw new BadRequestException('That date is not valid.');
    if (date.getTime() > Date.now() + 86_400_000) throw new BadRequestException('Record a leaving date of today or earlier.');
    const note = typeof body?.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 500) : null;

    const closed = await this.prisma.enrollment.updateMany({
      where: { schoolId, studentId, isActive: true },
      data: { isActive: false, endedAt: date, endReason: reason, endNote: note, endedById: user.id },
    });
    if (!closed.count) throw new BadRequestException('This student is not enrolled here now.');
    this.events.emit(DASHBOARD_CACHE_INVALIDATE, { schoolId });
    return { withdrawn: closed.count, undoDays: UNDO_DAYS };
  }

  /** Bring a withdrawn student back within a few days of the withdrawal, e.g. when it was a mistake. */
  async undoWithdraw(schoolId: string, studentId: string) {
    const last = await this.prisma.enrollment.findFirst({
      where: { schoolId, studentId, isActive: false, endedAt: { not: null } },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, endReason: true, endedById: true, updatedAt: true },
    });
    if (!last || !last.endedById || !MANUAL_REASONS.includes(last.endReason as LeavingReason)) {
      throw new BadRequestException('There is no withdrawal to undo for this student.');
    }
    if (Date.now() - last.updatedAt.getTime() > UNDO_DAYS * 86_400_000) {
      throw new BadRequestException(`A withdrawal can only be undone within ${UNDO_DAYS} days. Admit the student again instead.`);
    }
    const elsewhere = await this.prisma.enrollment.findFirst({ where: { studentId, isActive: true }, select: { school: { select: { name: true } } } });
    if (elsewhere) throw new BadRequestException(`This student is now enrolled at ${elsewhere.school.name}.`);
    await this.prisma.enrollment.update({
      where: { id: last.id },
      data: { isActive: true, endedAt: null, endReason: null, endNote: null, endedById: null },
    });
    this.events.emit(DASHBOARD_CACHE_INVALIDATE, { schoolId });
    return { restored: true };
  }

  /**
   * Delete a student entered by mistake. Only the principal or owner, and only when nothing is
   * attached here (no scores, registers, report cards, bills or payments) and they have no
   * record at another school. Their sign-in goes with them.
   */
  async remove(schoolId: string, studentId: string, user: UserWithContext) {
    if (!(await this.isPrincipal(schoolId, user))) throw new ForbiddenException('Only the principal or owner can delete a student.');
    const check = await this.whatIsAttached(schoolId, studentId);
    if (!check.canDelete) {
      throw new BadRequestException(`This student can't be deleted: ${check.blockers.join(', ')}. Withdraw them instead; their history stays.`);
    }
    const student = await this.prisma.student.findUnique({ where: { id: studentId }, select: { userId: true } });
    if (!student) throw new NotFoundException('Student not found');
    await this.prisma.$transaction(async (tx) => {
      await tx.studentGuardian.deleteMany({ where: { studentId } });
      await tx.enrollment.deleteMany({ where: { studentId, schoolId } });
      await tx.student.delete({ where: { id: studentId } });
      // The sign-in belonged only to this student record
      await tx.user.deleteMany({ where: { id: student.userId, role: 'STUDENT' } });
    });
    this.events.emit(DASHBOARD_CACHE_INVALIDATE, { schoolId });
    return { deleted: true };
  }

  /** What stops a hard delete: anything recorded against the student. */
  private async whatIsAttached(schoolId: string, studentId: string) {
    const [grades, attendance, reports, invoices, payments, submissions, elsewhere, transfers] = await Promise.all([
      this.prisma.grade.count({ where: { enrollment: { studentId } } }),
      this.prisma.attendance.count({ where: { enrollment: { studentId } } }),
      this.prisma.studentTermReport.count({ where: { enrollment: { studentId } } }),
      this.prisma.invoice.count({ where: { studentId } }),
      this.prisma.payment.count({ where: { studentId } }),
      this.prisma.assessmentSubmission.count({ where: { studentId } }),
      this.prisma.enrollment.count({ where: { studentId, schoolId: { not: schoolId } } }),
      this.prisma.transfer.count({ where: { studentId } }),
    ]);
    const blockers: string[] = [];
    if (grades) blockers.push('they have scores');
    if (attendance) blockers.push('they are on registers');
    if (reports) blockers.push('they have report cards');
    if (invoices || payments) blockers.push('they have fee bills or payments');
    if (submissions) blockers.push('they have submitted work');
    if (elsewhere || transfers) blockers.push('they have a record at another school');
    return { canDelete: blockers.length === 0, blockers };
  }

  private async feesFor(schoolId: string, studentId: string) {
    const [row] = await this.prisma.$queryRaw<{ billed: number | null; paid: number | null; owing: number | null; invoices: bigint }[]>`
      SELECT sum(i."totalAmount" + i."adjustmentsTotal")::float AS billed, sum(i."amountPaid")::float AS paid,
             sum(i.balance) FILTER (WHERE i.status IN ('ISSUED', 'PARTIALLY_PAID'))::float AS owing, count(*) AS invoices
      FROM "Invoice" i
      WHERE i."schoolId" = ${schoolId} AND i."studentId" = ${studentId} AND i.status <> 'VOID'`;
    return { billed: row?.billed ?? 0, paid: row?.paid ?? 0, owing: row?.owing ?? 0, invoices: Number(row?.invoices ?? 0) };
  }

  private async adminPerms(schoolId: string, user: UserWithContext) {
    if (user.role === 'SUPER_ADMIN') return { principal: true, held: [] as string[] };
    if (user.role !== 'SCHOOL_ADMIN') return null;
    const admin = await this.prisma.schoolAdmin.findFirst({ where: { userId: user.id, schoolId }, select: { id: true, accessTier: true } });
    if (!admin) return null;
    if (hasPrincipalAccess(admin)) return { principal: true, held: [] as string[] };
    const held = await authCache.get(`perms:${admin.id}`, async () => {
      const rows = await this.prisma.staffPermission.findMany({ where: { adminId: admin.id }, select: { permission: { select: { resource: true, type: true } } } });
      return rows.map((r) => `${r.permission.resource}:${r.permission.type}`);
    });
    return { principal: false, held };
  }

  private async canSeeFees(schoolId: string, user: UserWithContext) {
    const p = await this.adminPerms(schoolId, user);
    return !!p && (p.principal || p.held.some((h) => h.startsWith(`${PermissionResource.BURSARY}:`)));
  }

  private async isPrincipal(schoolId: string, user: UserWithContext) {
    return !!(await this.adminPerms(schoolId, user))?.principal;
  }
}

export type StudentHub = Awaited<ReturnType<StudentHubService['hub']>>;
