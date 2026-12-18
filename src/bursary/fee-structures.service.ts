import { BursaryNotifierService, IssuedBill } from './bursary-notifier.service';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { FeeTargetScope, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { BursaryLedgerService } from './bursary-ledger.service';
import { LineForRun, SchoolbudLineService } from './schoolbud-line/schoolbud-line.service';
import { FinanceAuditService } from './finance-audit.service';
import { BudBundleService, BudLineForRun } from '../bud/bud-bundle.service';
import { DraftAudienceDto, UpsertFeeStructureDto } from './dto/bursary.dto';
import { D, dec, money, nextNumber, sectionsRun, sumDec } from './bursary.util';

const STRUCTURE_INCLUDE = {
  lines: { include: { category: true }, orderBy: { sortOrder: 'asc' as const } },
  targets: true,
  academicSession: { select: { id: true, name: true } },
  term: { select: { id: true, name: true, number: true } },
  _count: { select: { invoices: true } },
} satisfies Prisma.FeeStructureInclude;

type StructureWithRelations = Prisma.FeeStructureGetPayload<{ include: typeof STRUCTURE_INCLUDE }>;

/**
 * Per-class pricing: a structure line may apply to only some class levels.
 * null = everyone the structure targets; {levelIds} = only those; {exceptLevelIds} = everyone else.
 */
export type LineAudience = { levelIds?: string[]; exceptLevelIds?: string[] } | null;

export function lineApplies(appliesTo: unknown, classLevelId: string | null): boolean {
  if (!appliesTo || typeof appliesTo !== 'object') return true;
  const a = appliesTo as { levelIds?: string[]; exceptLevelIds?: string[] };
  if (Array.isArray(a.levelIds)) return !!classLevelId && a.levelIds.includes(classLevelId);
  if (Array.isArray(a.exceptLevelIds)) return !classLevelId || !a.exceptLevelIds.includes(classLevelId);
  return true;
}

/** Lowest and highest mandatory total a student can be billed, across price bands. */
function perStudentRange(lines: Array<{ amount: Prisma.Decimal; isOptional: boolean; appliesTo: unknown }>) {
  const levels = new Set<string>();
  for (const l of lines) {
    const a = l.appliesTo as { levelIds?: string[]; exceptLevelIds?: string[] } | null;
    for (const id of a?.levelIds ?? []) levels.add(id);
    for (const id of a?.exceptLevelIds ?? []) levels.add(id);
  }
  const candidates: Array<string | null> = [...levels, null];
  const totals = candidates.map((lvl) =>
    sumDec(lines.filter((l) => !l.isOptional && lineApplies(l.appliesTo, lvl)).map((l) => l.amount)),
  );
  // A student in an unlisted class only counts if some line still reaches them.
  const reachable = totals.filter((t, i) => candidates[i] !== null || lines.some((l) => lineApplies(l.appliesTo, null)));
  const pool = reachable.length ? reachable : totals;
  const nums = pool.map((t) => money(t));
  return { min: Math.min(...nums), max: Math.max(...nums) };
}

interface TargetStudent {
  studentId: string;
  enrollmentId: string;
  firstName: string;
  lastName: string;
  classLevelId: string | null;
  classLevelName: string;
}

@Injectable()
export class FeeStructuresService {
  private readonly logger = new Logger(FeeStructuresService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: BursaryLedgerService,
    private readonly audit: FinanceAuditService,
    private readonly notifier: BursaryNotifierService,
    private readonly schoolbudLine: SchoolbudLineService,
    private readonly budBundle: BudBundleService,
  ) {}

  // ------------------------------------------------------------------ queries

  async list(schoolId: string) {
    const structures = await this.prisma.feeStructure.findMany({
      where: { schoolId },
      include: STRUCTURE_INCLUDE,
      orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
    });

    const ids = structures.map((s) => s.id);
    const stats = ids.length
      ? await this.prisma.invoice.groupBy({
          by: ['structureId'],
          where: { structureId: { in: ids }, status: { not: 'VOID' } },
          _sum: { totalAmount: true, adjustmentsTotal: true, amountPaid: true, balance: true },
          _count: { _all: true },
        })
      : [];
    const byId = new Map(stats.map((s) => [s.structureId, s]));

    return Promise.all(
      structures.map(async (s) => {
        const st = byId.get(s.id);
        const billed = dec(st?._sum.totalAmount).plus(dec(st?._sum.adjustmentsTotal));
        return {
          ...(await this.serialize(s)),
          stats: {
            invoices: st?._count._all ?? 0,
            billed: money(billed),
            collected: money(st?._sum.amountPaid),
            outstanding: money(st?._sum.balance),
          },
        };
      }),
    );
  }

  async get(schoolId: string, id: string) {
    const s = await this.findOrThrow(schoolId, id);
    const st = await this.prisma.invoice.aggregate({
      where: { structureId: id, status: { not: 'VOID' } },
      _sum: { totalAmount: true, adjustmentsTotal: true, amountPaid: true, balance: true },
      _count: { _all: true },
    });
    return {
      ...(await this.serialize(s)),
      stats: {
        invoices: st._count._all,
        billed: money(dec(st._sum.totalAmount).plus(dec(st._sum.adjustmentsTotal))),
        collected: money(st._sum.amountPaid),
        outstanding: money(st._sum.balance),
      },
    };
  }

  /** Who will be billed and how much — shown before publishing. */
  async preview(schoolId: string, id: string) {
    const s = await this.findOrThrow(schoolId, id);
    const students = await this.resolveTargetStudents(schoolId, s);
    const already = await this.prisma.invoice.findMany({
      where: { structureId: s.id },
      select: { studentId: true },
    });
    const alreadySet = new Set(already.map((a) => a.studentId));
    const range = perStudentRange(s.lines);
    const optionalTotal = sumDec(s.lines.filter((l) => l.isOptional).map((l) => l.amount));
    const mandatoryFor = (lvl: string | null) =>
      sumDec(s.lines.filter((l) => !l.isOptional && lineApplies(l.appliesTo, lvl)).map((l) => l.amount));

    const groups = new Map<string, { classLevelId: string | null; name: string; students: number }>();
    for (const st of students) {
      const key = st.classLevelId ?? 'none';
      const g = groups.get(key) ?? { classLevelId: st.classLevelId, name: st.classLevelName, students: 0 };
      g.students += 1;
      groups.set(key, g);
    }

    const toBill = students.filter((st) => !alreadySet.has(st.studentId));
    return {
      studentCount: students.length,
      newStudentCount: toBill.length,
      alreadyInvoiced: students.length - toBill.length,
      perStudentMandatory: range.max,
      perStudentMin: range.min,
      perStudentOptional: money(optionalTotal),
      expectedTotal: money(sumDec(students.map((st) => mandatoryFor(st.classLevelId)))),
      byClass: [...groups.values()].sort((a, b) => a.name.localeCompare(b.name)),
      sample: toBill.slice(0, 8).map((st) => ({
        studentId: st.studentId,
        name: `${st.firstName} ${st.lastName}`.trim(),
        className: st.classLevelName,
      })),
    };
  }

  /** Live audience while setting up a fee: how many students the chosen period + targets reach. Saves nothing. */
  async audience(schoolId: string, dto: DraftAudienceDto) {
    const targets = this.normalizeTargets(dto.targets ?? []);
    const students = await this.resolveTargetStudents(schoolId, {
      termId: dto.termId || null,
      academicSessionId: dto.academicSessionId || null,
      targets,
    });
    const groups = new Map<string, { classLevelId: string | null; name: string; students: number }>();
    for (const st of students) {
      const key = st.classLevelId ?? 'none';
      const g = groups.get(key) ?? { classLevelId: st.classLevelId, name: st.classLevelName, students: 0 };
      g.students += 1;
      groups.set(key, g);
    }
    return {
      studentCount: students.length,
      byClass: [...groups.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  /**
   * What the setup flow pre-fills: the last amount charged per fee item (keyed by lower-case name)
   * and the most recent structures, for one-tap "repeat last term".
   */
  async setupHints(schoolId: string) {
    const lines = await this.prisma.feeStructureLine.findMany({
      where: { structure: { schoolId } },
      orderBy: { structure: { updatedAt: 'desc' } },
      select: { amount: true, category: { select: { name: true } } },
      take: 300,
    });
    const lastAmounts: Record<string, number> = {};
    for (const l of lines) {
      const key = l.category.name.trim().toLowerCase();
      if (!(key in lastAmounts)) lastAmounts[key] = money(l.amount);
    }
    return { lastAmounts };
  }

  // ------------------------------------------------------------------ mutations

  async create(schoolId: string, userId: string, dto: UpsertFeeStructureDto) {
    await this.resolveLineItems(schoolId, dto);
    await this.validateRefs(schoolId, dto);
    const created = await this.prisma.feeStructure.create({
      data: {
        schoolId,
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        academicSessionId: dto.academicSessionId || null,
        termId: dto.termId || null,
        createdById: userId,
        lines: {
          create: dto.lines.map((l, i) => ({
            categoryId: l.categoryId!,
            amount: new D(l.amount),
            dueDate: new Date(l.dueDate),
            isOptional: !!l.isOptional,
            sortOrder: i,
          })),
        },
        targets: { create: this.normalizeTargets(dto.targets) },
      },
      include: STRUCTURE_INCLUDE,
    });
    await this.audit.log({
      schoolId,
      actorUserId: userId,
      action: 'STRUCTURE_CREATED',
      entityType: 'FeeStructure',
      entityId: created.id,
      after: { name: created.name },
    });
    return this.serialize(created);
  }

  async update(schoolId: string, userId: string, id: string, dto: UpsertFeeStructureDto) {
    const existing = await this.findOrThrow(schoolId, id);
    if (existing.status !== 'DRAFT') {
      throw new ConflictException('Published fee structures are locked. Clone it to make a new version.');
    }
    await this.resolveLineItems(schoolId, dto);
    await this.validateRefs(schoolId, dto);
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.feeStructureLine.deleteMany({ where: { structureId: id } });
      await tx.feeStructureTarget.deleteMany({ where: { structureId: id } });
      return tx.feeStructure.update({
        where: { id },
        data: {
          name: dto.name.trim(),
          description: dto.description?.trim() || null,
          academicSessionId: dto.academicSessionId || null,
          termId: dto.termId || null,
          lines: {
            create: dto.lines.map((l, i) => ({
              categoryId: l.categoryId!,
              amount: new D(l.amount),
              dueDate: new Date(l.dueDate),
              isOptional: !!l.isOptional,
              sortOrder: i,
            })),
          },
          targets: { create: this.normalizeTargets(dto.targets) },
        },
        include: STRUCTURE_INCLUDE,
      });
    });
    await this.audit.log({
      schoolId,
      actorUserId: userId,
      action: 'STRUCTURE_UPDATED',
      entityType: 'FeeStructure',
      entityId: id,
    });
    return this.serialize(updated);
  }

  async remove(schoolId: string, userId: string, id: string) {
    const existing = await this.findOrThrow(schoolId, id);
    if (existing.status !== 'DRAFT') {
      throw new ConflictException('Only drafts can be deleted. Archive a published structure instead.');
    }
    await this.prisma.feeStructure.delete({ where: { id } });
    await this.audit.log({ schoolId, actorUserId: userId, action: 'STRUCTURE_DELETED', entityType: 'FeeStructure', entityId: id });
    return { id };
  }

  async clone(schoolId: string, userId: string, id: string) {
    const s = await this.findOrThrow(schoolId, id);
    const copy = await this.prisma.feeStructure.create({
      data: {
        schoolId,
        name: `${s.name} (copy)`,
        description: s.description,
        academicSessionId: s.academicSessionId,
        termId: s.termId,
        createdById: userId,
        lines: {
          create: s.lines.map((l, i) => ({
            categoryId: l.categoryId,
            amount: l.amount,
            dueDate: l.dueDate,
            isOptional: l.isOptional,
            sortOrder: i,
            appliesTo: l.appliesTo === null ? Prisma.DbNull : (l.appliesTo as Prisma.InputJsonValue),
          })),
        },
        targets: { create: s.targets.map((t) => ({ scope: t.scope, scopeId: t.scopeId })) },
      },
      include: STRUCTURE_INCLUDE,
    });
    return this.serialize(copy);
  }

  async archive(schoolId: string, userId: string, id: string) {
    const s = await this.findOrThrow(schoolId, id);
    if (s.status !== 'PUBLISHED') throw new ConflictException('Only published structures can be archived.');
    const updated = await this.prisma.feeStructure.update({
      where: { id },
      data: { status: 'ARCHIVED' },
      include: STRUCTURE_INCLUDE,
    });
    await this.audit.log({ schoolId, actorUserId: userId, action: 'STRUCTURE_ARCHIVED', entityType: 'FeeStructure', entityId: id });
    return this.serialize(updated);
  }

  /**
   * Publish a draft: lock it and invoice every matching student. Re-running (or `syncInvoices` on a
   * published structure) only bills students who do not have an invoice yet — idempotent.
   */
  async publish(schoolId: string, userId: string, id: string) {
    const s = await this.findOrThrow(schoolId, id);
    if (s.status === 'ARCHIVED') throw new ConflictException('This structure is archived.');
    if (s.lines.length === 0) throw new BadRequestException('Add at least one fee line before publishing.');

    if (s.status === 'DRAFT') {
      await this.prisma.feeStructure.update({
        where: { id },
        data: { status: 'PUBLISHED', publishedAt: new Date(), publishedById: userId },
      });
      await this.audit.log({
        schoolId,
        actorUserId: userId,
        action: 'STRUCTURE_PUBLISHED',
        entityType: 'FeeStructure',
        entityId: id,
        after: { name: s.name, lines: s.lines.length },
      });
    }
    const result = await this.issueInvoices(schoolId, s);
    return { ...(await this.get(schoolId, id)), issued: result };
  }

  async syncInvoices(schoolId: string, userId: string, id: string) {
    const s = await this.findOrThrow(schoolId, id);
    if (s.status !== 'PUBLISHED') throw new ConflictException('Publish the structure first.');
    const result = await this.issueInvoices(schoolId, s);
    if (result.created > 0) {
      await this.audit.log({
        schoolId,
        actorUserId: userId,
        action: 'STRUCTURE_SYNCED',
        entityType: 'FeeStructure',
        entityId: id,
        after: result,
      });
    }
    return result;
  }

  /**
   * Who this bill should reach but doesn't yet: students who joined after it went out, or were
   * missed. Read-only; "Catch up" (or the daily auto-bill) bills them. Classes the plan leaves
   * unpriced are counted separately: that's a choice, not a gap.
   */
  async unbilled(schoolId: string, id: string) {
    const s = await this.findOrThrow(schoolId, id);
    const [students, existing] = await Promise.all([
      this.resolveTargetStudents(schoolId, s),
      this.prisma.invoice.findMany({ where: { structureId: s.id }, select: { studentId: true } }),
    ]);
    const have = new Set(existing.map((e) => e.studentId));
    const missing = students.filter((st) => !have.has(st.studentId));
    const priced = missing.filter((st) => s.lines.some((l) => lineApplies(l.appliesTo, st.classLevelId)));
    const byClass = new Map<string, number>();
    for (const st of priced) byClass.set(st.classLevelName, (byClass.get(st.classLevelName) ?? 0) + 1);
    return {
      count: priced.length,
      notPriced: missing.length - priced.length,
      classes: [...byClass.entries()].map(([name, n]) => ({ name, count: n })),
      sample: priced.slice(0, 3).map((st) => `${st.firstName} ${st.lastName}`.trim()),
    };
  }

  // ------------------------------------------------------------------ internals

  private async issueInvoices(schoolId: string, s: StructureWithRelations) {
    const students = await this.resolveTargetStudents(schoolId, s);
    const existing = await this.prisma.invoice.findMany({ where: { structureId: s.id }, select: { studentId: true } });
    const have = new Set(existing.map((e) => e.studentId));
    const toBill = students.filter((st) => !have.has(st.studentId));

    const dueDate = s.lines.reduce((min, l) => (l.dueDate < min ? l.dueDate : min), s.lines[0].dueDate);
    const title = [s.name, s.term?.name, s.academicSession?.name].filter(Boolean).join(' · ');
    let created = 0;
    let failed = 0;

    let notPriced = 0;
    const issued: IssuedBill[] = [];

    // Price every student first, then write bills in batches: one transaction per batch rather
    // than one per student (each per-student transaction cost ~7 database round trips).
    type Bill = { st: TargetStudent; lines: typeof s.lines; mandatory: Prisma.Decimal; sb: boolean; bud: boolean };
    const bills: Bill[] = [];
    // The Schoolbud line, when this run is the term run of the plan that carries it (once per student per term).
    const sbLine = await this.schoolbudLine.lineForRun(schoolId, s, toBill.map((st) => st.studentId));
    // The Bud line, when the school has families pay for Bud through this plan (once per student per term).
    const budPeriod = s.pocketId && s.termId ? await this.schoolbudLine.periodForTerm(schoolId, s.termId) : null;
    const budLine = await this.budBundle.lineForRun(schoolId, s.pocketId, budPeriod, toBill.map((st) => st.studentId));
    for (const st of toBill) {
      // Per-class pricing: only the lines that reach this student's class.
      const lines = s.lines.filter((l) => lineApplies(l.appliesTo, st.classLevelId));
      if (!lines.length) {
        notPriced += 1;
        continue;
      }
      const sb = !!sbLine && !sbLine.alreadyHave.has(st.studentId);
      const bud = !!budLine && !budLine.alreadyHave.has(st.studentId);
      let mandatory = sumDec(lines.filter((l) => !l.isOptional).map((l) => l.amount));
      if (sb) mandatory = mandatory.plus(sbLine!.amount);
      if (bud) mandatory = mandatory.plus(budLine!.amount);
      bills.push({ st, lines, mandatory, sb, bud });
    }

    const lineRows = (invoiceId: string, lines: typeof s.lines, sb = false, bud = false): Prisma.InvoiceLineCreateManyInput[] => [
      ...(sb && sbLine ? [schoolbudRow(invoiceId, sbLine, lines[0]?.dueDate ?? dueDate)] : []),
      ...(bud && budLine ? [budRow(invoiceId, budLine, lines[0]?.dueDate ?? dueDate)] : []),
      ...lines.map((l, i) => ({
        invoiceId,
        categoryId: l.categoryId,
        description: l.category.name,
        amount: l.amount,
        dueDate: l.dueDate,
        isOptional: l.isOptional,
        // Optional items start declined; the student or bursar opts in.
        accepted: !l.isOptional,
        clearanceRelevant: l.category.clearanceRelevant && !l.isOptional,
        sortOrder: i,
      })),
    ];

    const BATCH = 200;
    for (let at = 0; at < bills.length; at += BATCH) {
      const batch = bills.slice(at, at + BATCH);
      try {
        const made = await this.prisma.$transaction(
          async (tx) => {
            // Reserve a block of invoice numbers in one step.
            const year = new Date().getFullYear();
            const counter = await tx.bursaryCounter.upsert({
              where: { schoolId_kind_year: { schoolId, kind: 'INVOICE', year } },
              create: { schoolId, kind: 'INVOICE', year, value: batch.length },
              update: { value: { increment: batch.length } },
            });
            const first = counter.value - batch.length + 1;
            const numbered = batch.map((b, i) => ({ ...b, number: `INV-${year}-${String(first + i).padStart(6, '0')}` }));

            const invoices = await tx.invoice.createManyAndReturn({
              data: numbered.map((b) => ({
                schoolId,
                studentId: b.st.studentId,
                enrollmentId: b.st.enrollmentId,
                structureId: s.id,
                number: b.number,
                title,
                totalAmount: b.mandatory,
                balance: b.mandatory,
                dueDate,
              })),
              select: { id: true, studentId: true, number: true },
            });
            if (invoices.length !== numbered.length) throw new Error('BATCH_CONFLICT'); // someone billed in parallel: redo one by one
            const byStudent = new Map(numbered.map((b) => [b.st.studentId, b]));
            const made = await tx.invoiceLine.createManyAndReturn({
              data: invoices.flatMap((inv) => {
                const b = byStudent.get(inv.studentId)!;
                return lineRows(inv.id, b.lines, b.sb, b.bud);
              }),
              select: { id: true, invoiceId: true, isSchoolbudLine: true, isBudLine: true },
            });
            if (sbLine) await recordSchoolbudLines(tx, schoolId, sbLine, made, invoices);
            if (budLine) await recordBudLines(tx, schoolId, budLine, made, invoices);
            await tx.studentAccountLedger.createMany({
              data: invoices.map((inv) => ({
                schoolId,
                studentId: inv.studentId,
                entryType: 'INVOICE' as const,
                refId: inv.id,
                description: `${inv.number} · ${title}`,
                debit: byStudent.get(inv.studentId)!.mandatory,
                credit: new Prisma.Decimal(0),
              })),
            });
            return numbered;
          },
          { timeout: 60_000 },
        );
        created += made.length;
        for (const b of made) issued.push({ studentId: b.st.studentId, amount: Number(b.mandatory), dueDate });
      } catch (err) {
        // A batch failed as a whole (nothing was written): bill its students one at a time so a
        // single bad row, or a parallel publish, can't block everyone else.
        if ((err as Error).message !== 'BATCH_CONFLICT') {
          this.logger.warn(`Batch billing on structure ${s.id} fell back to one-by-one: ${(err as Error).message}`);
        }
        for (const b of batch) {
          const r = await this.issueOne(schoolId, s.id, title, dueDate, b.st, b.lines, b.mandatory, lineRows, b.sb ? sbLine : null, b.bud ? budLine : null);
          if (r === 'created') {
            created += 1;
            issued.push({ studentId: b.st.studentId, amount: Number(b.mandatory), dueDate });
          } else if (r === 'failed') failed += 1;
        }
      }
    }
    // Tell the students without making the bursar wait for thousands of inbox rows.
    void this.notifier.billsIssued(schoolId, title, issued);
    return { matched: students.length, created, skipped: students.length - toBill.length, failed, notPriced };
  }

  /** The careful path: one student's bill in its own transaction. */
  private async issueOne(
    schoolId: string,
    structureId: string,
    title: string,
    dueDate: Date,
    st: TargetStudent,
    lines: StructureWithRelations['lines'],
    mandatory: Prisma.Decimal,
    lineRows: (invoiceId: string, lines: StructureWithRelations['lines'], sb?: boolean, bud?: boolean) => Prisma.InvoiceLineCreateManyInput[],
    sbLine: LineForRun | null = null,
    budLine: BudLineForRun | null = null,
  ): Promise<'created' | 'exists' | 'failed'> {
    try {
      await this.prisma.$transaction(async (tx) => {
        // Another plan's bill may have taken this term's Schoolbud line since the run was priced.
        if (sbLine && (await tx.schoolbudLineCharge.findUnique({ where: { schoolId_studentId_periodKey: { schoolId, studentId: st.studentId, periodKey: sbLine.periodKey } } }))) {
          mandatory = mandatory.minus(sbLine.amount);
          sbLine = null;
        }
        if (budLine && (await tx.budLineCharge.findUnique({ where: { schoolId_studentId_periodKey: { schoolId, studentId: st.studentId, periodKey: budLine.periodKey } } }))) {
          mandatory = mandatory.minus(budLine.amount);
          budLine = null;
        }
        const number = await nextNumber(tx, schoolId, 'INVOICE');
        const invoice = await tx.invoice.create({
          data: { schoolId, studentId: st.studentId, enrollmentId: st.enrollmentId, structureId, number, title, totalAmount: mandatory, balance: mandatory, dueDate },
        });
        const made = await tx.invoiceLine.createManyAndReturn({
          data: lineRows(invoice.id, lines, !!sbLine, !!budLine),
          select: { id: true, invoiceId: true, isSchoolbudLine: true, isBudLine: true },
        });
        if (sbLine) await recordSchoolbudLines(tx, schoolId, sbLine, made, [{ id: invoice.id, studentId: st.studentId }]);
        if (budLine) await recordBudLines(tx, schoolId, budLine, made, [{ id: invoice.id, studentId: st.studentId }]);
        await this.ledger.write(tx, { schoolId, studentId: st.studentId, entryType: 'INVOICE', refId: invoice.id, description: `${number} · ${title}`, debit: mandatory });
      });
      return 'created';
    } catch (err) {
      // Unique (structureId, studentId) means a concurrent publish already billed this student.
      if ((err as Prisma.PrismaClientKnownRequestError)?.code === 'P2002') return 'exists';
      this.logger.error(`Invoice for student ${st.studentId} on structure ${structureId} failed: ${(err as Error).message}`);
      return 'failed';
    }
  }

  /** Active students matching the structure's period and targets (one row per student). */
  private async resolveTargetStudents(
    schoolId: string,
    s: { termId: string | null; academicSessionId: string | null; schoolType?: string | null; targets: Array<{ scope: FeeTargetScope; scopeId: string | null }> },
  ): Promise<TargetStudent[]> {
    // A section's own bill run (fee plans bill each section on its own calendar): students enrolled
    // in exactly that section's term or session.
    // Older runs (schoolType null) covered every section by term name: a PRIMARY and a SECONDARY
    // "2026/2027" each with a "1st Term" count as one period. Kept so catch-up on those stays right.
    let periodWhere: Prisma.EnrollmentWhereInput = {};
    if (s.schoolType) {
      periodWhere = s.termId
        ? { termId: s.termId }
        : s.academicSessionId
          ? { OR: [{ academicSessionId: s.academicSessionId }, { term: { academicSessionId: s.academicSessionId } }] }
          : {};
    } else if (s.termId) {
      const same = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT t2."id" FROM "Term" t1
        JOIN "AcademicSession" s1 ON s1."id" = t1."academicSessionId"
        JOIN "AcademicSession" s2 ON s2."schoolId" = s1."schoolId" AND s2."name" = s1."name"
        JOIN "Term" t2 ON t2."academicSessionId" = s2."id" AND t2."name" = t1."name"
        WHERE t1."id" = ${s.termId} AND s1."schoolId" = ${schoolId}`;
      periodWhere = { termId: { in: same.length ? same.map((r) => r.id) : [s.termId] } };
    } else if (s.academicSessionId) {
      const same = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT s2."id" FROM "AcademicSession" s1
        JOIN "AcademicSession" s2 ON s2."schoolId" = s1."schoolId" AND s2."name" = s1."name"
        WHERE s1."id" = ${s.academicSessionId} AND s1."schoolId" = ${schoolId}`;
      const ids = same.length ? same.map((r) => r.id) : [s.academicSessionId];
      periodWhere = { OR: [{ academicSessionId: { in: ids } }, { term: { academicSessionId: { in: ids } } }] };
    }

    const scopeOr: Prisma.EnrollmentWhereInput[] = [];
    let wholeSchool = false;
    for (const t of s.targets) {
      if (t.scope === 'SCHOOL') wholeSchool = true;
      else if (t.scope === 'CLASS_LEVEL' && t.scopeId) scopeOr.push({ classArm: { classLevelId: t.scopeId } });
      else if (t.scope === 'CLASS_ARM' && t.scopeId) scopeOr.push({ classArmId: t.scopeId });
      else if (t.scope === 'FACULTY' && t.scopeId) scopeOr.push({ classArm: { classLevel: { facultyId: t.scopeId } } });
    }
    if (!wholeSchool && scopeOr.length === 0) return [];

    const enrollments = await this.prisma.enrollment.findMany({
      where: {
        schoolId,
        isActive: true,
        ...periodWhere,
        ...(wholeSchool ? {} : { AND: [{ OR: scopeOr }] }),
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        studentId: true,
        classLevel: true,
        student: { select: { firstName: true, lastName: true } },
        classArm: { select: { classLevel: { select: { id: true, name: true } } } },
      },
    });

    const seen = new Map<string, TargetStudent>();
    for (const e of enrollments) {
      if (seen.has(e.studentId)) continue;
      seen.set(e.studentId, {
        studentId: e.studentId,
        enrollmentId: e.id,
        firstName: e.student.firstName,
        lastName: e.student.lastName,
        classLevelId: e.classArm?.classLevel?.id ?? null,
        classLevelName: e.classArm?.classLevel?.name ?? e.classLevel ?? 'Unassigned',
      });
    }
    return [...seen.values()];
  }

  /** Lines from templates carry `itemName`: match the catalogue case-insensitively, create what is missing. */
  async resolveLineItems(schoolId: string, dto: { lines: Array<{ categoryId?: string; itemName?: string; isOptional?: boolean }> }) {
    if (dto.lines.some((l) => !l.categoryId && !l.itemName?.trim())) {
      throw new BadRequestException('Every fee line needs an item.');
    }
    const named = dto.lines.filter((l) => !l.categoryId && l.itemName);
    if (!named.length) return;
    const existing = await this.prisma.feeCategory.findMany({ where: { schoolId, systemKey: null }, select: { id: true, name: true } });
    const byName = new Map(existing.map((c) => [c.name.trim().toLowerCase(), c.id]));
    for (const line of named) {
      const name = line.itemName!.trim();
      const key = name.toLowerCase();
      let id = byName.get(key);
      if (!id) {
        const created = await this.prisma.feeCategory.create({
          data: { schoolId, name, kind: line.isOptional ? 'OPTIONAL' : 'MANDATORY', clearanceRelevant: !line.isOptional },
          select: { id: true },
        });
        id = created.id;
        byName.set(key, id);
      }
      line.categoryId = id;
    }
  }

  normalizeTargets(targets: UpsertFeeStructureDto['targets']) {
    if (targets.some((t) => t.scope === FeeTargetScope.SCHOOL)) return [{ scope: FeeTargetScope.SCHOOL, scopeId: null }];
    const seen = new Set<string>();
    return targets
      .filter((t) => t.scopeId)
      .filter((t) => {
        const key = `${t.scope}:${t.scopeId}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((t) => ({ scope: t.scope, scopeId: t.scopeId ?? null }));
  }

  private async validateRefs(schoolId: string, dto: UpsertFeeStructureDto) {
    const categoryIds = [...new Set(dto.lines.map((l) => l.categoryId!))];
    const found = await this.prisma.feeCategory.count({ where: { schoolId, id: { in: categoryIds } } });
    if (found !== categoryIds.length) throw new BadRequestException('One or more fee items do not belong to this school.');
    // The Schoolbud line is added by billing (once per student per term), never typed into a plan.
    if (await this.prisma.feeCategory.count({ where: { schoolId, id: { in: categoryIds }, systemKey: { not: null } } })) {
      throw new BadRequestException('The Schoolbud line is added for you. Switch it on in Bursary settings instead of adding it to a plan.');
    }

    if (dto.termId) {
      const term = await this.prisma.term.findFirst({
        where: { id: dto.termId, academicSession: { schoolId } },
        select: { academicSessionId: true },
      });
      if (!term) throw new BadRequestException('Term not found for this school.');
      if (dto.academicSessionId && dto.academicSessionId !== term.academicSessionId) {
        throw new BadRequestException('The term does not belong to the selected session.');
      }
      dto.academicSessionId = term.academicSessionId;
    } else if (dto.academicSessionId) {
      const session = await this.prisma.academicSession.count({ where: { id: dto.academicSessionId, schoolId } });
      if (!session) throw new BadRequestException('Session not found for this school.');
    }

    await this.validateTargets(schoolId, dto.targets);
  }

  /** Targets must exist at this school; returns them normalised (SCHOOL wins, duplicates dropped). */
  async validateTargets(schoolId: string, raw: UpsertFeeStructureDto['targets']) {
    const targets = this.normalizeTargets(raw);
    if (targets.length === 0) throw new BadRequestException('Choose who this fee applies to.');
    const ids = (scope: string) => [...new Set(targets.filter((t) => t.scope === scope && t.scopeId).map((t) => t.scopeId!))];
    const [levelIds, armIds, facultyIds] = [ids('CLASS_LEVEL'), ids('CLASS_ARM'), ids('FACULTY')];
    // One parallel round instead of a query per target. Classes must be active and in a section
    // the school runs, so a plan can't be pointed at a section that doesn't exist.
    const [school, levels, arms, faculties] = await Promise.all([
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { hasPrimary: true, hasSecondary: true, hasTertiary: true } }),
      levelIds.length
        ? this.prisma.classLevel.findMany({ where: { id: { in: levelIds }, schoolId, isActive: true }, select: { type: true } })
        : Promise.resolve([]),
      armIds.length
        ? this.prisma.classArm.findMany({ where: { id: { in: armIds }, isActive: true, classLevel: { schoolId, isActive: true } }, select: { classLevel: { select: { type: true } } } })
        : Promise.resolve([]),
      facultyIds.length ? this.prisma.faculty.count({ where: { id: { in: facultyIds }, schoolId } }) : Promise.resolve(0),
    ]);
    if (levels.length !== levelIds.length) throw new BadRequestException('One of the chosen classes no longer exists or is switched off.');
    if (arms.length !== armIds.length) throw new BadRequestException('One of the chosen class arms no longer exists or is switched off.');
    if (faculties !== facultyIds.length) throw new BadRequestException('Faculty not found for this school.');
    const runs = sectionsRun(school);
    const off = runs && [...levels.map((l) => l.type), ...arms.map((a) => a.classLevel.type)].find((t) => !runs.has(t));
    if (off) throw new BadRequestException(`This school doesn't run a ${off.toLowerCase()} section, so it can't be billed.`);
    return targets;
  }

  private async findOrThrow(schoolId: string, id: string): Promise<StructureWithRelations> {
    const s = await this.prisma.feeStructure.findFirst({ where: { id, schoolId }, include: STRUCTURE_INCLUDE });
    if (!s) throw new NotFoundException('Fee structure not found');
    return s;
  }

  private async serialize(s: StructureWithRelations) {
    // Resolve target labels for display
    const levelIds = s.targets.filter((t) => t.scope === 'CLASS_LEVEL' && t.scopeId).map((t) => t.scopeId!);
    const armIds = s.targets.filter((t) => t.scope === 'CLASS_ARM' && t.scopeId).map((t) => t.scopeId!);
    const facultyIds = s.targets.filter((t) => t.scope === 'FACULTY' && t.scopeId).map((t) => t.scopeId!);
    type Named = { id: string; name: string };
    const [levels, arms, faculties] = await Promise.all([
      levelIds.length
        ? this.prisma.classLevel.findMany({ where: { id: { in: levelIds } }, select: { id: true, name: true } })
        : Promise.resolve<Named[]>([]),
      armIds.length
        ? this.prisma.classArm.findMany({
            where: { id: { in: armIds } },
            select: { id: true, name: true, classLevel: { select: { name: true } } },
          })
        : Promise.resolve<Array<Named & { classLevel: { name: string } }>>([]),
      facultyIds.length
        ? this.prisma.faculty.findMany({ where: { id: { in: facultyIds } }, select: { id: true, name: true } })
        : Promise.resolve<Named[]>([]),
    ]);
    const label = (scope: string, scopeId: string | null) => {
      if (scope === 'SCHOOL') return 'Whole school';
      if (scope === 'CLASS_LEVEL') return levels.find((l) => l.id === scopeId)?.name ?? 'Class';
      if (scope === 'CLASS_ARM') {
        const a = arms.find((x) => x.id === scopeId);
        return a ? `${a.classLevel.name} ${a.name}` : 'Arm';
      }
      return faculties.find((f) => f.id === scopeId)?.name ?? 'Faculty';
    };

    const range = perStudentRange(s.lines);
    const optional = sumDec(s.lines.filter((l) => l.isOptional).map((l) => l.amount));
    return {
      id: s.id,
      name: s.name,
      description: s.description,
      status: s.status,
      version: s.version,
      publishedAt: s.publishedAt,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      academicSession: s.academicSession,
      term: s.term,
      invoiceCount: s._count.invoices,
      pocketId: s.pocketId,
      perStudentMandatory: range.max,
      perStudentMin: range.min,
      perStudentOptional: money(optional),
      lines: s.lines.map((l) => ({
        id: l.id,
        categoryId: l.categoryId,
        name: l.category.name,
        kind: l.category.kind,
        amount: money(l.amount),
        dueDate: l.dueDate,
        isOptional: l.isOptional,
        appliesTo: (l.appliesTo as LineAudience) ?? null,
      })),
      targets: s.targets.map((t) => ({ id: t.id, scope: t.scope, scopeId: t.scopeId, label: label(t.scope, t.scopeId) })),
    };
  }
}

/** The Schoolbud line as a bill line: first on the bill, never blocks clearance. */
function schoolbudRow(invoiceId: string, line: LineForRun, dueDate: Date): Prisma.InvoiceLineCreateManyInput {
  return {
    invoiceId,
    categoryId: line.categoryId,
    description: line.label,
    amount: new Prisma.Decimal(line.amount),
    dueDate,
    isOptional: false,
    accepted: true,
    clearanceRelevant: false,
    sortOrder: -1,
    isSchoolbudLine: true,
  };
}

/** One SchoolbudLineCharge per line written; the unique (student, term) key stops a second one. */
async function recordSchoolbudLines(
  tx: Prisma.TransactionClient,
  schoolId: string,
  line: LineForRun,
  made: Array<{ id: string; invoiceId: string; isSchoolbudLine: boolean }>,
  invoices: Array<{ id: string; studentId: string }>,
) {
  const student = new Map(invoices.map((i) => [i.id, i.studentId]));
  const rows = made
    .filter((m) => m.isSchoolbudLine)
    .map((m) => ({
      schoolId,
      studentId: student.get(m.invoiceId)!,
      periodKey: line.periodKey,
      invoiceLineId: m.id,
      amount: new Prisma.Decimal(line.amount),
      share: new Prisma.Decimal(line.share),
    }));
  if (rows.length) await tx.schoolbudLineCharge.createMany({ data: rows });
}

/** The Bud line as a bill line: right after the Schoolbud line, never blocks clearance. */
function budRow(invoiceId: string, line: BudLineForRun, dueDate: Date): Prisma.InvoiceLineCreateManyInput {
  return {
    invoiceId,
    categoryId: line.categoryId,
    description: line.label,
    amount: new Prisma.Decimal(line.amount),
    dueDate,
    isOptional: false,
    accepted: true,
    clearanceRelevant: false,
    sortOrder: -1,
    isBudLine: true,
  };
}

/** One BudLineCharge per Bud line written; the unique (student, term) key stops a second one. */
async function recordBudLines(
  tx: Prisma.TransactionClient,
  schoolId: string,
  line: BudLineForRun,
  made: Array<{ id: string; invoiceId: string; isBudLine: boolean }>,
  invoices: Array<{ id: string; studentId: string }>,
) {
  const student = new Map(invoices.map((i) => [i.id, i.studentId]));
  const rows = made
    .filter((m) => m.isBudLine)
    .map((m) => ({ schoolId, studentId: student.get(m.invoiceId)!, periodKey: line.periodKey, invoiceLineId: m.id, amount: new Prisma.Decimal(line.amount) }));
  if (rows.length) await tx.budLineCharge.createMany({ data: rows });
}
