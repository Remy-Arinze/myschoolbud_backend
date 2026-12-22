import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { authCache } from '../../auth/auth-cache';
import { UserWithContext } from '../../auth/types/user-with-context.type';
import { PermissionResource, hasPrincipalAccess } from '../dto/permission.dto';
import { AttendanceService } from '../../attendance/attendance.service';

/**
 * The class page's Overview: how one class is doing this term, from one read. Students,
 * attendance, results, timetable and (for people allowed into Bursary) fees.
 * Who teaches what comes from the class's teaching endpoint, which the page already loads.
 */
type SheetCount = { status: string; _count: { _all: number } };

@Injectable()
export class ClassHubService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly attendance: AttendanceService,
  ) {}

  async forArm(schoolId: string, armId: string, user: UserWithContext) {
    // Three rounds: the class and what needs only its id; then its section's term and
    // attendance; then the term's results, timetable and fees (alongside attendance)
    const [arm, genders, lastReleased, canSeeFees] = await Promise.all([
      this.prisma.classArm.findFirst({
        where: { id: armId, classLevel: { schoolId } },
        select: {
          id: true,
          name: true,
          academicYear: true,
          classLevel: { select: { id: true, name: true, type: true } },
          classTeacher: { select: { id: true, firstName: true, lastName: true } },
        },
      }),
      this.prisma.$queryRaw<{ gender: string | null; n: bigint }[]>`
        SELECT upper(s.gender) AS gender, count(*) AS n
        FROM "Enrollment" e JOIN "Student" s ON s.id = e."studentId"
        WHERE e."schoolId" = ${schoolId} AND e."classArmId" = ${armId} AND e."isActive"
        GROUP BY 1`,
      this.prisma.$queryRaw<{ term_id: string; term_name: string; average: number | null; students: bigint }[]>`
        SELECT t.id AS term_id, t.name AS term_name, avg((r.snapshot->>'average')::numeric)::float AS average, count(*) AS students
        FROM "StudentTermReport" r JOIN "Term" t ON t.id = r."termId"
        WHERE r."schoolId" = ${schoolId} AND r."classArmId" = ${armId} AND r."releasedAt" IS NOT NULL AND r.snapshot IS NOT NULL
        GROUP BY t.id, t.name, t."startDate"
        ORDER BY t."startDate" DESC
        LIMIT 1`,
      this.canSeeFees(schoolId, user),
    ]);
    if (!arm) throw new NotFoundException('Class not found');
    const section = arm.classLevel.type;

    const termWork = this.prisma.term
      .findFirst({
        where: { status: 'ACTIVE', academicSession: { schoolId, schoolType: section } },
        orderBy: { startDate: 'desc' },
        select: { id: true, name: true, startDate: true },
      })
      .then(async (term) => {
        if (!term) return { term: null, sheets: [] as SheetCount[], classResult: null, lessons: [] as { subjectId: string | null; teacherId: string | null }[], fees: null };
        const [sheets, classResult, lessons, fees] = await Promise.all([
          this.prisma.resultSheet.groupBy({ by: ['status'], where: { termId: term.id, classArmId: armId }, _count: { _all: true } }),
          this.prisma.classResult.findUnique({ where: { termId_classArmId: { termId: term.id, classArmId: armId } }, select: { status: true, releasedAt: true } }),
          this.prisma.timetablePeriod.findMany({ where: { termId: term.id, classArmId: armId }, select: { subjectId: true, teacherId: true } }),
          canSeeFees ? this.feesFor(schoolId, armId, term.id) : Promise.resolve(null),
        ]);
        return { term, sheets, classResult, lessons, fees };
      });
    const [{ term, sheets, classResult, lessons, fees }, attendance] = await Promise.all([
      termWork,
      section === 'TERTIARY' ? Promise.resolve(null) : this.attendance.classTerm(schoolId, armId, section),
    ]);

    let boys = 0;
    let girls = 0;
    let students = 0;
    for (const g of genders) {
      const n = Number(g.n);
      students += n;
      if (g.gender === 'MALE' || g.gender === 'M') boys += n;
      else if (g.gender === 'FEMALE' || g.gender === 'F') girls += n;
    }
    const sheetCount = (s: string) => sheets.find((x) => x.status === s)?._count._all ?? 0;

    return {
      arm: {
        id: arm.id,
        name: `${arm.classLevel.name} ${arm.name}`.trim(),
        levelId: arm.classLevel.id,
        section,
        academicYear: arm.academicYear,
        formTeacher: arm.classTeacher ? { id: arm.classTeacher.id, name: `${arm.classTeacher.firstName} ${arm.classTeacher.lastName}`.trim() } : null,
      },
      term: term ? { id: term.id, name: term.name, startDate: term.startDate } : null,
      students: { total: students, boys, girls },
      attendance,
      results: term
        ? {
            status: classResult?.status ?? 'OPEN',
            releasedAt: classResult?.releasedAt ?? null,
            submitted: sheetCount('SUBMITTED'),
            returned: sheetCount('RETURNED'),
            started: (sheets as SheetCount[]).reduce((n: number, x) => n + x._count._all, 0),
          }
        : null,
      lastReleased: lastReleased[0]
        ? { termId: lastReleased[0].term_id, termName: lastReleased[0].term_name, average: lastReleased[0].average, students: Number(lastReleased[0].students) }
        : null,
      timetable: term
        ? {
            lessonsPerWeek: lessons.length,
            subjects: new Set(lessons.map((l) => l.subjectId).filter(Boolean)).size,
            withoutTeacher: lessons.filter((l) => !l.teacherId).length,
          }
        : null,
      fees,
    };
  }

  /** Invoices for this term's fee plans of the students in the class, VOID ones left out. */
  private async feesFor(schoolId: string, armId: string, termId: string) {
    const [row] = await this.prisma.$queryRaw<{ billed: number | null; paid: number | null; owing: number | null; owing_students: bigint; invoices: bigint }[]>`
      SELECT sum(i."totalAmount" + i."adjustmentsTotal")::float AS billed, sum(i."amountPaid")::float AS paid,
             sum(i.balance) FILTER (WHERE i.status IN ('ISSUED', 'PARTIALLY_PAID'))::float AS owing,
             count(DISTINCT i."studentId") FILTER (WHERE i.status IN ('ISSUED', 'PARTIALLY_PAID') AND i.balance > 0) AS owing_students,
             count(*) AS invoices
      FROM "Invoice" i
      JOIN "Enrollment" e ON e.id = i."enrollmentId"
      JOIN "FeeStructure" fs ON fs.id = i."structureId"
      WHERE i."schoolId" = ${schoolId} AND e."classArmId" = ${armId} AND e."isActive"
        AND fs."termId" = ${termId} AND i.status <> 'VOID'`;
    if (!row || !Number(row.invoices)) return { billed: 0, paid: 0, owing: 0, studentsOwing: 0, invoices: 0 };
    return {
      billed: row.billed ?? 0,
      paid: row.paid ?? 0,
      owing: row.owing ?? 0,
      studentsOwing: Number(row.owing_students),
      invoices: Number(row.invoices),
    };
  }

  /** Fees show to the principal and owner, and admins given Bursary access. */
  private async canSeeFees(schoolId: string, user: UserWithContext): Promise<boolean> {
    if (user.role === 'SUPER_ADMIN') return true;
    if (user.role !== 'SCHOOL_ADMIN') return false;
    const admin = await this.prisma.schoolAdmin.findFirst({ where: { userId: user.id, schoolId }, select: { id: true, accessTier: true } });
    if (!admin) return false;
    if (hasPrincipalAccess(admin)) return true;
    const held = await authCache.get(`perms:${admin.id}`, async () => {
      const rows = await this.prisma.staffPermission.findMany({
        where: { adminId: admin.id },
        select: { permission: { select: { resource: true, type: true } } },
      });
      return rows.map((r) => `${r.permission.resource}:${r.permission.type}`);
    });
    return held.some((h) => h.startsWith(`${PermissionResource.BURSARY}:`));
  }
}

export type ClassHub = Awaited<ReturnType<ClassHubService['forArm']>>;
