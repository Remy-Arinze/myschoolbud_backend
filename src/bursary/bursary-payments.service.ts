import { BursaryNotifierService } from './bursary-notifier.service';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PaymentChannel, PaymentStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { CloudinaryService } from '../storage/cloudinary/cloudinary.service';
import { BursaryLedgerService } from './bursary-ledger.service';
import { FinanceAuditService } from './finance-audit.service';
import { InvoicesService } from './invoices.service';
import { ListPaymentsQueryDto, RecordPaymentDto, SubmitProofDto } from './dto/bursary.dto';
import { D, Dec, dec, maskName, minDec, money, nextNumber, verifyCode } from './bursary.util';

const PAYMENT_STATUSES: PaymentStatus[] = ['PENDING', 'CONFIRMED', 'SETTLED', 'REJECTED', 'REVERSED', 'DISPUTED'];
const CHANNELS: PaymentChannel[] = ['PAYSTACK', 'BANK_TRANSFER', 'REMITA', 'CASH', 'POS', 'OTHER'];
const PROOF_MIME = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

export const CHANNEL_LABEL: Record<PaymentChannel, string> = {
  PAYSTACK: 'Online (Paystack)',
  BANK_TRANSFER: 'Bank transfer',
  REMITA: 'Remita',
  CASH: 'Cash',
  POS: 'POS',
  OTHER: 'Other',
};

@Injectable()
export class BursaryPaymentsService {
  private readonly logger = new Logger(BursaryPaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: BursaryLedgerService,
    private readonly audit: FinanceAuditService,
    private readonly invoices: InvoicesService,
    private readonly storage: CloudinaryService,
    private readonly notifier: BursaryNotifierService,
  ) {}

  // ------------------------------------------------------------------ queries

  async list(schoolId: string, q: ListPaymentsQueryDto) {
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 25;
    // Online checkouts still in flight (or never finished) aren't payments yet: keep them out.
    const where: Prisma.PaymentWhereInput = { schoolId, NOT: { collectedBy: 'SCHOOLBUD', status: { in: ['PENDING', 'REJECTED'] } } };
    if (q.status && PAYMENT_STATUSES.includes(q.status as PaymentStatus)) where.status = q.status as PaymentStatus;
    if (q.channel && CHANNELS.includes(q.channel as PaymentChannel)) where.channel = q.channel as PaymentChannel;
    if (q.from || q.to) {
      where.paidAt = {
        ...(q.from ? { gte: new Date(q.from) } : {}),
        ...(q.to ? { lte: new Date(q.to) } : {}),
      };
    }
    if (q.q?.trim()) {
      const t = q.q.trim();
      where.OR = [
        { providerRef: { contains: t, mode: 'insensitive' } },
        { payerName: { contains: t, mode: 'insensitive' } },
        { receipt: { number: { contains: t, mode: 'insensitive' } } },
        { student: { firstName: { contains: t, mode: 'insensitive' } } },
        { student: { lastName: { contains: t, mode: 'insensitive' } } },
        { student: { publicId: { contains: t, mode: 'insensitive' } } },
      ];
    }

    const [total, rows, sum, pendingCount] = await Promise.all([
      this.prisma.payment.count({ where }),
      this.prisma.payment.findMany({
        where,
        orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          student: { select: { id: true, firstName: true, lastName: true, publicId: true, profileImage: true } },
          receipt: { select: { id: true, number: true, voidedAt: true } },
        },
      }),
      this.prisma.payment.aggregate({
        where: { ...where, status: where.status ?? { in: ['CONFIRMED', 'SETTLED'] } },
        _sum: { amount: true },
      }),
      this.prisma.payment.count({ where: { schoolId, status: 'PENDING', collectedBy: 'EXTERNAL' } }),
    ]);

    const classes = await this.invoices.classNames(schoolId, rows.map((r) => r.studentId));
    return {
      items: rows.map((p) => this.serialize(p, classes.get(p.studentId) ?? null)),
      total,
      page,
      pageSize,
      sum: money(sum._sum.amount),
      pendingCount,
    };
  }

  async get(schoolId: string, id: string) {
    const p = await this.prisma.payment.findFirst({
      where: { id, schoolId },
      include: {
        student: { select: { id: true, firstName: true, lastName: true, publicId: true, profileImage: true } },
        receipt: { select: { id: true, number: true, voidedAt: true } },
        allocations: { include: { invoice: { select: { id: true, number: true, title: true } }, invoiceLine: { select: { description: true } } } },
      },
    });
    if (!p) throw new NotFoundException('Payment not found');
    const classes = await this.invoices.classNames(schoolId, [p.studentId]);
    const openInvoices = await this.prisma.invoice.findMany({
      where: { schoolId, studentId: p.studentId, status: { in: ['ISSUED', 'PARTIALLY_PAID'] } },
      orderBy: { dueDate: 'asc' },
      select: { id: true, number: true, title: true, balance: true, dueDate: true },
    });
    return {
      ...this.serialize(p, classes.get(p.studentId) ?? null),
      allocations: p.allocations.map((a) => ({
        id: a.id,
        amount: money(a.amount),
        invoiceId: a.invoice.id,
        invoiceNumber: a.invoice.number,
        description: a.invoiceLine.description,
      })),
      openInvoices: openInvoices.map((i) => ({ ...i, balance: money(i.balance) })),
      accountBalance: money(await this.ledger.balance(schoolId, p.studentId)),
    };
  }

  // ------------------------------------------------------------------ bursar actions

  /** A bursar records money already received (cash, transfer, teller, Remita). Confirmed immediately. */
  async recordOffline(schoolId: string, userId: string, dto: RecordPaymentDto) {
    await this.assertStudentInSchool(schoolId, dto.studentId);
    if (new Date(dto.paidAt).getTime() > Date.now() + 5 * 60_000) {
      throw new BadRequestException('Payment date cannot be in the future.');
    }
    try {
      const payment = await this.prisma.$transaction(async (tx) => {
        const created = await tx.payment.create({
          data: {
            schoolId,
            studentId: dto.studentId,
            amount: new D(dto.amount),
            channel: dto.channel,
            status: 'PENDING',
            collectedBy: 'EXTERNAL',
            providerRef: dto.reference?.trim() || null,
            payerName: dto.payerName?.trim() || null,
            narration: dto.narration?.trim() || null,
            paidAt: new Date(dto.paidAt),
            recordedById: userId,
            recordedByRole: 'SCHOOL_ADMIN',
          },
        });
        await this.confirmInTx(tx, schoolId, userId, created.id, dto.invoiceId);
        return created;
      });
      await this.audit.log({
        schoolId,
        actorUserId: userId,
        action: 'PAYMENT_RECORDED',
        entityType: 'Payment',
        entityId: payment.id,
        after: { amount: dto.amount, channel: dto.channel, reference: dto.reference },
      });
      void this.notifier.paymentConfirmed(schoolId, payment.id);
      return this.get(schoolId, payment.id);
    } catch (err) {
      if ((err as Prisma.PrismaClientKnownRequestError)?.code === 'P2002') {
        throw new ConflictException('A payment with this reference is already recorded.');
      }
      throw err;
    }
  }

  async confirm(schoolId: string, userId: string, paymentId: string, invoiceId?: string) {
    const p = await this.prisma.payment.findFirst({ where: { id: paymentId, schoolId } });
    if (!p) throw new NotFoundException('Payment not found');
    if (p.status !== 'PENDING') throw new ConflictException('Only pending payments can be confirmed.');
    if (p.collectedBy === 'SCHOOLBUD') throw new ConflictException('Online payments confirm themselves when Paystack reports them paid.');
    await this.prisma.$transaction((tx) => this.confirmInTx(tx, schoolId, userId, paymentId, invoiceId));
    await this.audit.log({ schoolId, actorUserId: userId, action: 'PAYMENT_CONFIRMED', entityType: 'Payment', entityId: paymentId });
    void this.notifier.paymentConfirmed(schoolId, paymentId);
    return this.get(schoolId, paymentId);
  }

  /**
   * Confirm an online (Paystack) payment once the provider has verified it. Returns false when
   * another caller got there first (webhook and the return page race), so it runs exactly once.
   */
  async confirmOnline(schoolId: string, paymentId: string, settled: { paidAt: Date; providerFee: number; schoolNet: number }) {
    return this.prisma.$transaction(async (tx) => {
      // Claim it: only the caller that flips PENDING wins.
      const claimed = await tx.payment.updateMany({
        where: { id: paymentId, schoolId, status: 'PENDING', collectedBy: 'SCHOOLBUD' },
        data: { paidAt: settled.paidAt, providerFee: new D(settled.providerFee), schoolNet: new D(settled.schoolNet) },
      });
      if (!claimed.count) return false;
      await this.confirmInTx(tx, schoolId, 'system', paymentId);
      return true;
    });
  }

  async reject(schoolId: string, userId: string, paymentId: string, reason: string) {
    const p = await this.prisma.payment.findFirst({ where: { id: paymentId, schoolId } });
    if (!p) throw new NotFoundException('Payment not found');
    if (p.status !== 'PENDING') throw new ConflictException('Only pending payments can be rejected.');
    await this.prisma.payment.update({
      where: { id: paymentId },
      data: { status: 'REJECTED', rejectionReason: reason, confirmedById: userId, confirmedAt: new Date() },
    });
    await this.audit.log({
      schoolId,
      actorUserId: userId,
      action: 'PAYMENT_REJECTED',
      entityType: 'Payment',
      entityId: paymentId,
      after: { reason },
    });
    void this.notifier.proofRejected(schoolId, paymentId, reason);
    return this.get(schoolId, paymentId);
  }

  /** Undo a confirmed payment (wrong student, bounced transfer…). Voids its receipt; history is kept. */
  async reverse(schoolId: string, userId: string, paymentId: string, reason: string) {
    const p = await this.prisma.payment.findFirst({
      where: { id: paymentId, schoolId },
      include: { allocations: { select: { invoiceId: true } }, receipt: true },
    });
    if (!p) throw new NotFoundException('Payment not found');
    if (p.status !== 'CONFIRMED') throw new ConflictException('Only confirmed offline payments can be reversed here.');
    if (p.collectedBy === 'SCHOOLBUD') throw new ConflictException('Online payments are refunded through Paystack, not reversed.');

    await this.prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: paymentId },
        data: { status: 'REVERSED', reversedAt: new Date(), reversalReason: reason },
      });
      if (p.receipt && !p.receipt.voidedAt) {
        await tx.receipt.update({ where: { id: p.receipt.id }, data: { voidedAt: new Date(), voidReason: reason } });
      }
      await this.ledger.write(tx, {
        schoolId,
        studentId: p.studentId,
        entryType: 'PAYMENT_REVERSAL',
        refId: p.id,
        description: `Payment reversed${p.receipt ? ` (${p.receipt.number})` : ''}: ${reason}`,
        debit: p.amount,
      });
      for (const invoiceId of new Set(p.allocations.map((a) => a.invoiceId))) {
        await this.ledger.recomputeInvoice(tx, invoiceId);
      }
      await this.audit.log(
        { schoolId, actorUserId: userId, action: 'PAYMENT_REVERSED', entityType: 'Payment', entityId: p.id, after: { reason } },
        tx,
      );
    });
    void this.notifier.paymentReversed(schoolId, paymentId, reason);
    return this.get(schoolId, paymentId);
  }

  // ------------------------------------------------------------------ student actions

  async submitProof(
    schoolId: string,
    userId: string,
    studentId: string,
    dto: SubmitProofDto,
    file?: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('Attach a photo or PDF of your receipt or transfer.');
    if (!PROOF_MIME.includes(file.mimetype)) throw new BadRequestException('Upload a JPG, PNG, WEBP or PDF file.');
    if (new Date(dto.paidAt).getTime() > Date.now() + 5 * 60_000) {
      throw new BadRequestException('Payment date cannot be in the future.');
    }
    if (dto.invoiceId) {
      const inv = await this.prisma.invoice.count({ where: { id: dto.invoiceId, schoolId, studentId } });
      if (!inv) throw new BadRequestException('Invoice not found.');
    }

    const folder = `bursary/proofs/${schoolId}`;
    const uploaded =
      file.mimetype === 'application/pdf'
        ? await this.storage.uploadRawFile(file, folder)
        : await this.storage.uploadImage(file, folder);

    try {
      const payment = await this.prisma.payment.create({
        data: {
          schoolId,
          studentId,
          amount: new D(dto.amount),
          channel: dto.channel,
          status: 'PENDING',
          collectedBy: 'EXTERNAL',
          providerRef: dto.reference?.trim() || null,
          narration: [dto.narration?.trim(), dto.invoiceId ? `invoice:${dto.invoiceId}` : null].filter(Boolean).join(' · ') || null,
          proofUrl: uploaded.url,
          paidAt: new Date(dto.paidAt),
          recordedById: userId,
          recordedByRole: 'STUDENT',
        },
      });
      await this.audit.log({
        schoolId,
        actorUserId: userId,
        action: 'PROOF_SUBMITTED',
        entityType: 'Payment',
        entityId: payment.id,
        after: { amount: dto.amount, channel: dto.channel },
      });
      void this.notifier.proofSubmitted(schoolId, payment.id);
      return { id: payment.id, status: payment.status };
    } catch (err) {
      if ((err as Prisma.PrismaClientKnownRequestError)?.code === 'P2002') {
        throw new ConflictException('This reference has already been submitted.');
      }
      throw err;
    }
  }

  // ------------------------------------------------------------------ receipts

  async receipt(schoolId: string, receiptId: string, studentId?: string) {
    const r = await this.prisma.receipt.findFirst({
      where: { id: receiptId, schoolId, ...(studentId ? { studentId } : {}) },
      include: {
        school: {
          select: {
            name: true,
            logo: true,
            address: true,
            city: true,
            state: true,
            phone: true,
            email: true,
            financePolicy: { select: { receiptFooter: true } },
          },
        },
        payment: {
          include: {
            student: { select: { id: true, firstName: true, lastName: true, middleName: true, publicId: true } },
            allocations: {
              include: { invoice: { select: { number: true, title: true } }, invoiceLine: { select: { description: true } } },
            },
          },
        },
      },
    });
    if (!r) throw new NotFoundException('Receipt not found');
    const classes = await this.invoices.classNames(schoolId, [r.studentId]);
    const allocated = r.payment.allocations.reduce<Dec>((acc, a) => acc.plus(dec(a.amount)), new D(0));
    const s = r.payment.student;
    return {
      id: r.id,
      number: r.number,
      verifyCode: r.verifyCode,
      issuedAt: r.issuedAt,
      voided: !!r.voidedAt,
      voidReason: r.voidReason,
      amount: money(r.amount),
      unallocated: money(dec(r.amount).minus(allocated)),
      school: {
        name: r.school.name,
        logo: r.school.logo,
        address: [r.school.address, r.school.city, r.school.state].filter(Boolean).join(', '),
        phone: r.school.phone,
        email: r.school.email,
        footer: r.school.financePolicy?.receiptFooter ?? null,
      },
      student: {
        id: s.id,
        name: [s.firstName, s.middleName, s.lastName].filter(Boolean).join(' '),
        publicId: s.publicId,
        className: classes.get(s.id) ?? null,
      },
      payment: {
        channel: r.payment.channel,
        channelLabel: CHANNEL_LABEL[r.payment.channel],
        reference: r.payment.providerRef,
        payerName: r.payment.payerName,
        paidAt: r.payment.paidAt,
        platformFee: money(r.payment.platformFee),
      },
      lines: r.payment.allocations.map((a) => ({
        description: a.invoiceLine.description,
        invoiceNumber: a.invoice.number,
        invoiceTitle: a.invoice.title,
        amount: money(a.amount),
      })),
      balanceAfter: money(await this.ledger.balance(schoolId, r.studentId)),
    };
  }

  /** Public QR check. Shows only what proves authenticity — never the full name or balances. */
  async verifyReceipt(code: string) {
    const clean = (code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{6,20}$/.test(clean)) return { valid: false as const };
    const r = await this.prisma.receipt.findUnique({
      where: { verifyCode: clean },
      include: {
        school: { select: { name: true, logo: true } },
        payment: { select: { paidAt: true, channel: true, student: { select: { firstName: true, lastName: true } } } },
      },
    });
    if (!r) return { valid: false as const };
    return {
      valid: true as const,
      voided: !!r.voidedAt,
      number: r.number,
      amount: money(r.amount),
      issuedAt: r.issuedAt,
      paidAt: r.payment.paidAt,
      channel: CHANNEL_LABEL[r.payment.channel],
      school: r.school,
      studentName: maskName(r.payment.student.firstName, r.payment.student.lastName),
    };
  }

  // ------------------------------------------------------------------ internals

  /**
   * Confirm + allocate + ledger + receipt, atomically. Allocation fills the preferred invoice first,
   * then open invoices oldest due date first, line by line. Anything left becomes account credit.
   */
  private async confirmInTx(
    tx: Prisma.TransactionClient,
    schoolId: string,
    userId: string,
    paymentId: string,
    preferredInvoiceId?: string,
  ) {
    const payment = await tx.payment.update({
      where: { id: paymentId },
      data: { status: 'CONFIRMED', confirmedById: userId, confirmedAt: new Date() },
    });

    // Student proofs may carry the invoice they meant in the narration.
    const hinted = preferredInvoiceId ?? payment.narration?.match(/invoice:([a-z0-9]+)/i)?.[1];

    const open = await tx.invoice.findMany({
      where: { schoolId, studentId: payment.studentId, status: { in: ['ISSUED', 'PARTIALLY_PAID'] } },
      orderBy: [{ dueDate: 'asc' }, { issuedAt: 'asc' }],
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    });
    open.sort((a, b) => (a.id === hinted ? -1 : b.id === hinted ? 1 : 0));

    let remaining = dec(payment.amount);
    for (const inv of open) {
      if (remaining.lessThanOrEqualTo(0)) break;
      let invoiceRoom = dec(inv.balance);
      for (const line of inv.lines) {
        if (remaining.lessThanOrEqualTo(0) || invoiceRoom.lessThanOrEqualTo(0)) break;
        if (!line.accepted) continue;
        const lineRoom = dec(line.amount).minus(dec(line.amountPaid));
        if (lineRoom.lessThanOrEqualTo(0)) continue;
        const take = minDec(minDec(remaining, lineRoom), invoiceRoom);
        await tx.paymentAllocation.create({
          data: { paymentId, invoiceId: inv.id, invoiceLineId: line.id, amount: take },
        });
        remaining = remaining.minus(take);
        invoiceRoom = invoiceRoom.minus(take);
      }
      await this.ledger.recomputeInvoice(tx, inv.id);
    }

    const number = await nextNumber(tx, schoolId, 'RECEIPT');
    await tx.receipt.create({
      data: {
        schoolId,
        paymentId,
        studentId: payment.studentId,
        number,
        verifyCode: verifyCode(),
        amount: payment.amount,
      },
    });
    await this.ledger.write(tx, {
      schoolId,
      studentId: payment.studentId,
      entryType: 'PAYMENT',
      refId: payment.id,
      description: `Payment received · ${number} · ${CHANNEL_LABEL[payment.channel]}${payment.providerRef ? ` ${payment.providerRef}` : ''}`,
      credit: payment.amount,
    });
  }

  private async assertStudentInSchool(schoolId: string, studentId: string) {
    const ok = await this.prisma.enrollment.count({ where: { schoolId, studentId } });
    if (!ok) throw new NotFoundException('Student not found in this school');
  }

  private serialize(
    p: Prisma.PaymentGetPayload<{
      include: {
        student: { select: { id: true; firstName: true; lastName: true; publicId: true; profileImage: true } };
        receipt: { select: { id: true; number: true; voidedAt: true } };
      };
    }>,
    className: string | null,
  ) {
    return {
      id: p.id,
      amount: money(p.amount),
      channel: p.channel,
      channelLabel: CHANNEL_LABEL[p.channel],
      status: p.status,
      collectedBy: p.collectedBy,
      reference: p.providerRef,
      payerName: p.payerName,
      narration: p.narration?.replace(/\s*·?\s*invoice:[a-z0-9]+/i, '') || null,
      proofUrl: p.proofUrl,
      paidAt: p.paidAt,
      recordedByRole: p.recordedByRole,
      rejectionReason: p.rejectionReason,
      reversalReason: p.reversalReason,
      createdAt: p.createdAt,
      student: {
        id: p.student.id,
        name: `${p.student.firstName} ${p.student.lastName}`.trim(),
        publicId: p.student.publicId,
        profileImage: p.student.profileImage,
        className,
      },
      receipt: p.receipt ? { id: p.receipt.id, number: p.receipt.number, voided: !!p.receipt.voidedAt } : null,
    };
  }
}
