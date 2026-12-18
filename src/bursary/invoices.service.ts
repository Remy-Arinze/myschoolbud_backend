import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InvoiceStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { BursaryLedgerService, adjustmentSign } from './bursary-ledger.service';
import { FinanceAuditService } from './finance-audit.service';
import { FinancialClearanceService } from './financial-clearance.service';
import { CreateAdjustmentDto, ListInvoicesQueryDto } from './dto/bursary.dto';
import { D, dec, money } from './bursary.util';

const INVOICE_STATUSES: InvoiceStatus[] = ['ISSUED', 'PARTIALLY_PAID', 'PAID', 'WAIVED', 'VOID'];

@Injectable()
export class InvoicesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: BursaryLedgerService,
    private readonly audit: FinanceAuditService,
    private readonly clearance: FinancialClearanceService,
  ) {}

  async list(schoolId: string, q: ListInvoicesQueryDto) {
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 25;
    const where: Prisma.InvoiceWhereInput = { schoolId };

    if (q.status && INVOICE_STATUSES.includes(q.status as InvoiceStatus)) where.status = q.status as InvoiceStatus;
    else if (q.status === 'OPEN') where.status = { in: ['ISSUED', 'PARTIALLY_PAID'] };
    if (q.overdue === 'true') {
      where.status = { in: ['ISSUED', 'PARTIALLY_PAID'] };
      where.dueDate = { lt: new Date() };
    }
    if (q.structureId) where.structureId = q.structureId;
    if (q.classLevelId) {
      where.student = { enrollments: { some: { schoolId, isActive: true, classArm: { classLevelId: q.classLevelId } } } };
    }
    if (q.q?.trim()) {
      const term = q.q.trim();
      where.OR = [
        { number: { contains: term, mode: 'insensitive' } },
        { student: { firstName: { contains: term, mode: 'insensitive' } } },
        { student: { lastName: { contains: term, mode: 'insensitive' } } },
        { student: { publicId: { contains: term, mode: 'insensitive' } } },
      ];
    }

    const [total, rows, sums] = await Promise.all([
      this.prisma.invoice.count({ where }),
      this.prisma.invoice.findMany({
        where,
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          student: { select: { id: true, firstName: true, lastName: true, publicId: true, profileImage: true } },
        },
      }),
      this.prisma.invoice.aggregate({
        where: { ...where, status: where.status ?? { not: 'VOID' } },
        _sum: { totalAmount: true, adjustmentsTotal: true, amountPaid: true, balance: true },
      }),
    ]);

    const classByStudent = await this.classNames(schoolId, rows.map((r) => r.studentId));
    const now = Date.now();
    return {
      items: rows.map((r) => ({
        id: r.id,
        number: r.number,
        title: r.title,
        status: r.status,
        overdue: (r.status === 'ISSUED' || r.status === 'PARTIALLY_PAID') && r.dueDate.getTime() < now,
        total: money(dec(r.totalAmount).plus(dec(r.adjustmentsTotal))),
        amountPaid: money(r.amountPaid),
        balance: money(r.balance),
        dueDate: r.dueDate,
        issuedAt: r.issuedAt,
        student: {
          id: r.student.id,
          name: `${r.student.firstName} ${r.student.lastName}`.trim(),
          publicId: r.student.publicId,
          profileImage: r.student.profileImage,
          className: classByStudent.get(r.studentId) ?? null,
        },
      })),
      total,
      page,
      pageSize,
      totals: {
        billed: money(dec(sums._sum.totalAmount).plus(dec(sums._sum.adjustmentsTotal))),
        paid: money(sums._sum.amountPaid),
        outstanding: money(sums._sum.balance),
      },
    };
  }

  async get(schoolId: string, id: string) {
    const inv = await this.prisma.invoice.findFirst({
      where: { id, schoolId },
      include: {
        lines: { orderBy: { sortOrder: 'asc' } },
        adjustments: { orderBy: { createdAt: 'desc' } },
        allocations: {
          include: { payment: { select: { id: true, status: true, channel: true, paidAt: true, receipt: { select: { id: true, number: true } } } } },
        },
        student: { select: { id: true, firstName: true, lastName: true, publicId: true, profileImage: true } },
      },
    });
    if (!inv) throw new NotFoundException('Invoice not found');
    return this.serializeDetail(inv);
  }

  /** Full statement for one student at this school — the bursar's "student account" view. */
  async studentAccount(schoolId: string, studentId: string) {
    const student = await this.prisma.student.findFirst({
      where: { id: studentId, enrollments: { some: { schoolId } } },
      select: { id: true, firstName: true, lastName: true, publicId: true, profileImage: true },
    });
    if (!student) throw new NotFoundException('Student not found in this school');

    const [invoices, payments, ledger, clearance, classNames] = await Promise.all([
      this.prisma.invoice.findMany({
        where: { schoolId, studentId },
        orderBy: { dueDate: 'desc' },
        include: { lines: { orderBy: { sortOrder: 'asc' } }, adjustments: true },
      }),
      this.prisma.payment.findMany({
        where: { schoolId, studentId },
        orderBy: { paidAt: 'desc' },
        include: { receipt: { select: { id: true, number: true, voidedAt: true } } },
      }),
      this.prisma.studentAccountLedger.findMany({ where: { schoolId, studentId }, orderBy: { createdAt: 'asc' } }),
      this.clearance.getStatus(studentId, schoolId),
      this.classNames(schoolId, [studentId]),
    ]);

    let running = new D(0);
    const statement = ledger.map((e) => {
      running = running.plus(dec(e.debit)).minus(dec(e.credit));
      return {
        id: e.id,
        date: e.createdAt,
        type: e.entryType,
        description: e.description,
        debit: money(e.debit),
        credit: money(e.credit),
        balance: money(running),
      };
    });

    return {
      student: {
        ...student,
        name: `${student.firstName} ${student.lastName}`.trim(),
        className: classNames.get(studentId) ?? null,
      },
      balance: money(running),
      clearance,
      invoices: invoices.map((i) => ({
        id: i.id,
        number: i.number,
        title: i.title,
        status: i.status,
        total: money(dec(i.totalAmount).plus(dec(i.adjustmentsTotal))),
        amountPaid: money(i.amountPaid),
        balance: money(i.balance),
        dueDate: i.dueDate,
        overdue: (i.status === 'ISSUED' || i.status === 'PARTIALLY_PAID') && i.dueDate.getTime() < Date.now(),
        lines: i.lines.map((l) => ({
          id: l.id,
          description: l.description,
          amount: money(l.amount),
          amountPaid: money(l.amountPaid),
          isOptional: l.isOptional,
          accepted: l.accepted,
        })),
        pendingAdjustments: i.adjustments.filter((a) => a.status === 'PENDING').length,
      })),
      payments: payments.map((p) => ({
        id: p.id,
        amount: money(p.amount),
        channel: p.channel,
        status: p.status,
        paidAt: p.paidAt,
        reference: p.providerRef,
        receipt: p.receipt && !p.receipt.voidedAt ? { id: p.receipt.id, number: p.receipt.number } : null,
      })),
      statement: statement.reverse(),
    };
  }

  // ------------------------------------------------------------------ adjustments

  async requestAdjustment(schoolId: string, userId: string, invoiceId: string, dto: CreateAdjustmentDto) {
    const inv = await this.prisma.invoice.findFirst({ where: { id: invoiceId, schoolId } });
    if (!inv) throw new NotFoundException('Invoice not found');
    if (inv.status === 'VOID') throw new ConflictException('This invoice is void.');
    if (adjustmentSign(dto.type) < 0 && new D(dto.amount).greaterThan(dec(inv.balance))) {
      throw new BadRequestException('A reduction cannot be larger than the outstanding balance.');
    }
    const adj = await this.prisma.invoiceAdjustment.create({
      data: {
        schoolId,
        invoiceId,
        type: dto.type,
        amount: new D(dto.amount),
        reason: dto.reason.trim(),
        requestedById: userId,
      },
    });
    await this.audit.log({
      schoolId,
      actorUserId: userId,
      action: 'ADJUSTMENT_REQUESTED',
      entityType: 'InvoiceAdjustment',
      entityId: adj.id,
      after: { type: dto.type, amount: dto.amount, invoice: inv.number },
    });
    return { ...adj, amount: money(adj.amount) };
  }

  async listAdjustments(schoolId: string, status?: string) {
    const rows = await this.prisma.invoiceAdjustment.findMany({
      where: { schoolId, ...(status ? { status: status as 'PENDING' | 'APPROVED' | 'REJECTED' } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        invoice: {
          select: { id: true, number: true, title: true, balance: true, student: { select: { id: true, firstName: true, lastName: true } } },
        },
      },
    });
    const userIds = [...new Set(rows.flatMap((r) => [r.requestedById, r.decidedById].filter(Boolean) as string[]))];
    const users = userIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, firstName: true, lastName: true } })
      : [];
    const nameOf = (id?: string | null) => {
      const u = users.find((x) => x.id === id);
      return u ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || null : null;
    };
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      amount: money(r.amount),
      reason: r.reason,
      status: r.status,
      createdAt: r.createdAt,
      decidedAt: r.decidedAt,
      requestedBy: nameOf(r.requestedById),
      decidedBy: nameOf(r.decidedById),
      requestedById: r.requestedById,
      invoice: {
        id: r.invoice.id,
        number: r.invoice.number,
        title: r.invoice.title,
        balance: money(r.invoice.balance),
        studentId: r.invoice.student.id,
        studentName: `${r.invoice.student.firstName} ${r.invoice.student.lastName}`.trim(),
      },
    }));
  }

  /** Maker-checker: the person who requested an adjustment cannot approve it, unless they are a principal. */
  async decideAdjustment(
    schoolId: string,
    userId: string,
    isPrincipal: boolean,
    adjustmentId: string,
    approve: boolean,
  ) {
    const adj = await this.prisma.invoiceAdjustment.findFirst({
      where: { id: adjustmentId, schoolId },
      include: { invoice: true },
    });
    if (!adj) throw new NotFoundException('Adjustment not found');
    if (adj.status !== 'PENDING') throw new ConflictException('This adjustment was already decided.');
    if (adj.requestedById === userId && !isPrincipal) {
      throw new ForbiddenException('Someone else must approve an adjustment you requested.');
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.invoiceAdjustment.update({
        where: { id: adjustmentId },
        data: { status: approve ? 'APPROVED' : 'REJECTED', decidedById: userId, decidedAt: new Date() },
      });
      if (approve) {
        const sign = adjustmentSign(adj.type);
        await this.ledger.write(tx, {
          schoolId,
          studentId: adj.invoice.studentId,
          entryType: 'ADJUSTMENT',
          refId: adj.id,
          description: `${this.adjustmentLabel(adj.type)} on ${adj.invoice.number}: ${adj.reason}`,
          debit: sign > 0 ? adj.amount : 0,
          credit: sign < 0 ? adj.amount : 0,
        });
        await this.ledger.recomputeInvoice(tx, adj.invoiceId);
      }
      await this.audit.log(
        {
          schoolId,
          actorUserId: userId,
          action: approve ? 'ADJUSTMENT_APPROVED' : 'ADJUSTMENT_REJECTED',
          entityType: 'InvoiceAdjustment',
          entityId: adj.id,
          after: { type: adj.type, amount: money(adj.amount), invoice: adj.invoice.number },
        },
        tx,
      );
      return { ...updated, amount: money(updated.amount) };
    });
  }

  async voidInvoice(schoolId: string, userId: string, invoiceId: string, reason: string) {
    const inv = await this.prisma.invoice.findFirst({ where: { id: invoiceId, schoolId } });
    if (!inv) throw new NotFoundException('Invoice not found');
    if (inv.status === 'VOID') throw new ConflictException('Already void.');
    if (dec(inv.amountPaid).greaterThan(0)) {
      throw new ConflictException('This invoice has payments. Reverse them first, or waive the balance instead.');
    }
    return this.prisma.$transaction(async (tx) => {
      const owed = dec(inv.totalAmount).plus(dec(inv.adjustmentsTotal));
      await tx.invoice.update({
        where: { id: invoiceId },
        data: { status: 'VOID', voidedAt: new Date(), voidReason: reason, balance: 0 },
      });
      // A voided bill gives its Schoolbud line back, so a new bill this term can carry it.
      const sbLines = await tx.invoiceLine.findMany({ where: { invoiceId, isSchoolbudLine: true }, select: { id: true } });
      if (sbLines.length) await tx.schoolbudLineCharge.deleteMany({ where: { invoiceLineId: { in: sbLines.map((l) => l.id) } } });
      const budLines = await tx.invoiceLine.findMany({ where: { invoiceId, isBudLine: true }, select: { id: true } });
      if (budLines.length) await tx.budLineCharge.deleteMany({ where: { invoiceLineId: { in: budLines.map((l) => l.id) }, paidAt: null } });
      if (owed.greaterThan(0)) {
        await this.ledger.write(tx, {
          schoolId,
          studentId: inv.studentId,
          entryType: 'INVOICE_VOID',
          refId: inv.id,
          description: `${inv.number} voided: ${reason}`,
          credit: owed,
        });
      }
      await this.audit.log(
        { schoolId, actorUserId: userId, action: 'INVOICE_VOIDED', entityType: 'Invoice', entityId: inv.id, after: { reason } },
        tx,
      );
      return { id: invoiceId, status: 'VOID' };
    });
  }

  /** Opt an optional line in or out (bus, excursion…). Only while nothing has been paid against it. */
  async setLineAccepted(schoolId: string, userId: string | null, invoiceId: string, lineId: string, accepted: boolean, studentId?: string) {
    const line = await this.prisma.invoiceLine.findFirst({
      where: { id: lineId, invoiceId, invoice: { schoolId, ...(studentId ? { studentId } : {}) } },
      include: { invoice: true },
    });
    if (!line) throw new NotFoundException('Line not found');
    if (!line.isOptional) throw new BadRequestException('Only optional items can be accepted or declined.');
    if (line.invoice.status === 'VOID') throw new ConflictException('This invoice is void.');
    if (dec(line.amountPaid).greaterThan(0)) throw new ConflictException('This item already has payments.');
    if (line.accepted === accepted) return this.get(schoolId, invoiceId);

    await this.prisma.$transaction(async (tx) => {
      await tx.invoiceLine.update({ where: { id: lineId }, data: { accepted } });
      await this.ledger.write(tx, {
        schoolId,
        studentId: line.invoice.studentId,
        entryType: 'INVOICE',
        refId: line.invoice.id,
        description: `${line.description} ${accepted ? 'added to' : 'removed from'} ${line.invoice.number}`,
        debit: accepted ? line.amount : 0,
        credit: accepted ? 0 : line.amount,
      });
      await this.ledger.recomputeInvoice(tx, invoiceId);
      await this.audit.log(
        {
          schoolId,
          actorUserId: userId,
          action: accepted ? 'OPTIONAL_ITEM_ACCEPTED' : 'OPTIONAL_ITEM_DECLINED',
          entityType: 'InvoiceLine',
          entityId: lineId,
        },
        tx,
      );
    });
    return this.get(schoolId, invoiceId);
  }

  // ------------------------------------------------------------------ helpers

  adjustmentLabel(type: string) {
    return (
      {
        DISCOUNT: 'Discount',
        WAIVER: 'Waiver',
        SCHOLARSHIP: 'Scholarship',
        PENALTY: 'Late penalty',
        WRITE_OFF: 'Write-off',
        OPENING_BALANCE: 'Opening balance',
      } as Record<string, string>
    )[type] ?? type;
  }

  async classNames(schoolId: string, studentIds: string[]) {
    const map = new Map<string, string>();
    if (studentIds.length === 0) return map;
    const enrollments = await this.prisma.enrollment.findMany({
      where: { schoolId, isActive: true, studentId: { in: [...new Set(studentIds)] } },
      orderBy: { createdAt: 'desc' },
      select: { studentId: true, classLevel: true, classArm: { select: { name: true, classLevel: { select: { name: true } } } } },
    });
    for (const e of enrollments) {
      if (map.has(e.studentId)) continue;
      map.set(e.studentId, e.classArm ? `${e.classArm.classLevel.name} ${e.classArm.name}` : e.classLevel);
    }
    return map;
  }

  /** Class level only (JSS 1, 300L dept…) — for grouping, without the arm. */
  async levelNames(schoolId: string, studentIds: string[]) {
    const map = new Map<string, string>();
    if (studentIds.length === 0) return map;
    const enrollments = await this.prisma.enrollment.findMany({
      where: { schoolId, isActive: true, studentId: { in: [...new Set(studentIds)] } },
      orderBy: { createdAt: 'desc' },
      select: { studentId: true, classLevel: true, classArm: { select: { classLevel: { select: { name: true } } } } },
    });
    for (const e of enrollments) {
      if (!map.has(e.studentId)) map.set(e.studentId, e.classArm?.classLevel.name ?? e.classLevel);
    }
    return map;
  }

  private serializeDetail(
    inv: Prisma.InvoiceGetPayload<{
      include: {
        lines: true;
        adjustments: true;
        allocations: { include: { payment: { select: { id: true; status: true; channel: true; paidAt: true; receipt: { select: { id: true; number: true } } } } } };
        student: { select: { id: true; firstName: true; lastName: true; publicId: true; profileImage: true } };
      };
    }>,
  ) {
    const payments = new Map<string, { id: string; status: string; channel: string; paidAt: Date; receipt: { id: string; number: string } | null; amount: Prisma.Decimal }>();
    for (const a of inv.allocations) {
      const p = payments.get(a.payment.id);
      if (p) p.amount = p.amount.plus(dec(a.amount));
      else payments.set(a.payment.id, { ...a.payment, amount: dec(a.amount) });
    }
    return {
      id: inv.id,
      number: inv.number,
      title: inv.title,
      status: inv.status,
      dueDate: inv.dueDate,
      issuedAt: inv.issuedAt,
      voidReason: inv.voidReason,
      overdue: (inv.status === 'ISSUED' || inv.status === 'PARTIALLY_PAID') && inv.dueDate.getTime() < Date.now(),
      subtotal: money(inv.totalAmount),
      adjustmentsTotal: money(inv.adjustmentsTotal),
      total: money(dec(inv.totalAmount).plus(dec(inv.adjustmentsTotal))),
      amountPaid: money(inv.amountPaid),
      balance: money(inv.balance),
      student: { ...inv.student, name: `${inv.student.firstName} ${inv.student.lastName}`.trim() },
      lines: inv.lines.map((l) => ({
        id: l.id,
        description: l.description,
        amount: money(l.amount),
        amountPaid: money(l.amountPaid),
        dueDate: l.dueDate,
        isOptional: l.isOptional,
        accepted: l.accepted,
        clearanceRelevant: l.clearanceRelevant,
        isSchoolbudLine: l.isSchoolbudLine,
        isBudLine: l.isBudLine,
      })),
      adjustments: inv.adjustments.map((a) => ({
        id: a.id,
        type: a.type,
        label: this.adjustmentLabel(a.type),
        amount: money(a.amount),
        signedAmount: money(dec(a.amount).times(adjustmentSign(a.type))),
        reason: a.reason,
        status: a.status,
        createdAt: a.createdAt,
      })),
      payments: [...payments.values()].map((p) => ({ ...p, amount: money(p.amount) })),
    };
  }
}
