import { PRIVATE_FILE_PREFIX } from '../storage/storage.interface';
import { BudBundleService } from '../bud/bud-bundle.service';
import { isPaidSchool } from './bursary-access.service';
import { BursaryNotifierService } from './bursary-notifier.service';
import { planAllocation, toKobo } from './schoolbud-line/allocation-plan';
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
    private readonly budBundle: BudBundleService,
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

    const [classes, dupes, checks] = await Promise.all([
      this.invoices.classNames(schoolId, rows.map((r) => r.studentId)),
      this.possibleDuplicates(schoolId, rows),
      this.checkState(schoolId, rows),
    ]);
    return {
      items: rows.map((p) => ({
        ...this.serialize(p, classes.get(p.studentId) ?? null),
        possibleDuplicate: dupes.get(p.id) ?? null,
        ...checks.get(p.id)!,
      })),
      total,
      page,
      pageSize,
      sum: money(sum._sum.amount),
      pendingCount,
    };
  }

  /** The bytes of a private proof, for staff who can read the bursary */
  async proofFile(schoolId: string, id: string) {
    const p = await this.prisma.payment.findFirst({ where: { id, schoolId }, select: { proofUrl: true } });
    if (!p?.proofUrl?.startsWith(PRIVATE_FILE_PREFIX)) throw new NotFoundException('No proof file for this payment');
    return this.storage.fetchPrivateFile(p.proofUrl);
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
    const [classes, openInvoices, dupes] = await Promise.all([
      this.invoices.classNames(schoolId, [p.studentId]),
      this.prisma.invoice.findMany({
        where: { schoolId, studentId: p.studentId, status: { in: ['ISSUED', 'PARTIALLY_PAID'] } },
        orderBy: { dueDate: 'asc' },
        select: { id: true, number: true, title: true, balance: true, dueDate: true },
      }),
      this.possibleDuplicates(schoolId, [p]),
    ]);
    const checks = await this.checkState(schoolId, [p]);
    return {
      ...this.serialize(p, classes.get(p.studentId) ?? null),
      possibleDuplicate: dupes.get(p.id) ?? null,
      ...checks.get(p.id)!,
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

    // Optional two-person check: the first confirmation is a check; a different person confirms
    if (await this.needsTwoChecks(schoolId, p.amount)) {
      if (!p.firstCheckedById) {
        const claimed = await this.prisma.payment.updateMany({
          where: { id: paymentId, schoolId, status: 'PENDING', firstCheckedById: null },
          data: { firstCheckedById: userId, firstCheckedAt: new Date() },
        });
        if (claimed.count) {
          await this.audit.log({ schoolId, actorUserId: userId, action: 'PAYMENT_FIRST_CHECK', entityType: 'Payment', entityId: paymentId });
          void this.notifier.proofNeedsSecondCheck(schoolId, paymentId, userId);
          return this.get(schoolId, paymentId);
        }
        // Someone else did the first check a moment ago: carry on as the second person
        const now = await this.prisma.payment.findFirst({ where: { id: paymentId, schoolId }, select: { firstCheckedById: true } });
        if (now?.firstCheckedById === userId) return this.get(schoolId, paymentId);
      } else if (p.firstCheckedById === userId) {
        throw new ConflictException('You did the first check on this payment. Someone else has to confirm it.');
      }
    }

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
    const p = await this.prisma.payment.findFirst({ where: { id: paymentId, schoolId }, select: { status: true, collectedBy: true } });
    if (!p) throw new NotFoundException('Payment not found');
    if (p.status !== 'CONFIRMED') throw new ConflictException('Only confirmed offline payments can be reversed here.');
    if (p.collectedBy === 'SCHOOLBUD') throw new ConflictException('Online payments are refunded through Paystack, not reversed.');
    await this.prisma.$transaction((tx) => this.reverseInTx(tx, schoolId, userId, paymentId, reason));
    void this.notifier.paymentReversed(schoolId, paymentId, reason);
    return this.get(schoolId, paymentId);
  }

  /**
   * An online payment Paystack refunded in full: undone like a reversal, and what it sent
   * Schoolbud through the split (the Schoolbud line credit, the Bud line) is taken back.
   * Returns false when there is nothing to undo (not confirmed, or already reversed).
   */
  async reverseRefunded(schoolId: string, paymentId: string, reason: string): Promise<boolean> {
    const done = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.payment.count({ where: { id: paymentId, schoolId, collectedBy: 'SCHOOLBUD', status: { in: ['CONFIRMED', 'SETTLED'] } } });
      if (!claimed) return false;
      await this.reverseInTx(tx, schoolId, null, paymentId, reason);
      return true;
    });
    if (done) void this.notifier.paymentReversed(schoolId, paymentId, reason);
    return done;
  }

  private async reverseInTx(tx: Prisma.TransactionClient, schoolId: string, userId: string | null, paymentId: string, reason: string) {
    const p = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      include: { allocations: { select: { invoiceId: true } }, receipt: true },
    });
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
    const invoiceIds = [...new Set(p.allocations.map((a) => a.invoiceId))];
    for (const invoiceId of invoiceIds) await this.ledger.recomputeInvoice(tx, invoiceId);
    // What the payment sent Schoolbud online no longer comes off the school's term bill.
    await tx.schoolbudLineCredit.updateMany({ where: { paymentId, reversedAt: null }, data: { reversedAt: new Date() } });
    // A Bud line no longer fully paid switches Bud off (unless the school already paid us for it).
    await this.budBundle.onReversed(tx, schoolId, p.studentId, invoiceIds, toKobo(p.budShare));
    await this.audit.log(
      { schoolId, actorUserId: userId, action: 'PAYMENT_REVERSED', entityType: 'Payment', entityId: p.id, after: { reason } },
      tx,
    );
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

    // By the bytes, not the name or the browser's word for it
    const { fileTypeFromBuffer } = await (eval('import("file-type")') as Promise<any>);
    const detected = await fileTypeFromBuffer(file.buffer);
    if (!detected || !PROOF_MIME.includes(detected.mime)) {
      throw new BadRequestException('That file isn’t a real photo or PDF. Upload a JPG, PNG, WEBP or PDF.');
    }
    file.mimetype = detected.mime;
    // Bank slips carry names, amounts and account numbers: stored with no public link
    const { key } = await this.storage.uploadPrivateFile(file, `bursary/proofs/${schoolId}`);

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
          proofUrl: key,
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

    // Same plan checkout used to price the Schoolbud split: the Schoolbud line first in each bill.
    const plan = planAllocation(
      open.map((inv) => ({
        id: inv.id,
        balanceKobo: toKobo(inv.balance),
        lines: inv.lines.map((l) => ({
          id: l.id,
          amountKobo: toKobo(l.amount),
          paidKobo: toKobo(l.amountPaid),
          accepted: l.accepted,
          isSchoolbudLine: l.isSchoolbudLine,
          isBudLine: l.isBudLine,
        })),
      })),
      toKobo(payment.amount),
    );
    if (plan.allocations.length) {
      await tx.paymentAllocation.createMany({
        data: plan.allocations.map((a) => ({ paymentId, invoiceId: a.invoiceId, invoiceLineId: a.lineId, amount: new D(a.kobo / 100) })),
      });
    }
    for (const invoiceId of plan.touchedInvoiceIds) await this.ledger.recomputeInvoice(tx, invoiceId);
    // Bud lines: what came online in the split, and Bud switched on for a line now fully paid.
    await this.budBundle.onAllocated(tx, schoolId, payment.studentId, plan.budTakes, toKobo(payment.budShare));

    // Online: Schoolbud's share of the line went to Schoolbud in the split; the term bill subtracts it.
    if (dec(payment.schoolbudShare).greaterThan(0)) {
      const late = dec(payment.schoolbudLateShare);
      await tx.schoolbudLineCredit.create({
        data: { schoolId, paymentId, studentId: payment.studentId, amount: dec(payment.schoolbudShare).minus(late), lateAmount: late },
      });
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

  /**
   * For payments waiting for review: another payment that looks like the same money.
   * Exact references are already refused by the database, so this catches what slips past it:
   * the same reference typed differently ("TRF-0012" vs "trf 0012"), or the same student,
   * amount and day with no reference to compare. Advisory only; the bursar decides.
   */
  async possibleDuplicates(schoolId: string, payments: { id: string; studentId: string; amount: Prisma.Decimal; paidAt: Date; providerRef: string | null; status: string }[]) {
    const out = new Map<string, DuplicateHint>();
    const pending = payments.filter((p) => p.status === 'PENDING');
    if (!pending.length) return out;
    const norm = (r: string | null) => (r ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const refs = [...new Set(pending.map((p) => norm(p.providerRef)).filter((r) => r.length >= 4))];
    const ids = pending.map((p) => p.id);
    const dayWindow = (d: Date) => ({ gte: new Date(d.getTime() - 86_400_000), lte: new Date(d.getTime() + 86_400_000) });
    const select = { id: true, studentId: true, amount: true, paidAt: true, providerRef: true, status: true, receipt: { select: { number: true } } } as const;

    const [byRef, byAmount] = await Promise.all([
      refs.length
        ? this.prisma.$queryRaw<{ id: string }[]>`
            SELECT "id" FROM "Payment"
            WHERE "schoolId" = ${schoolId}
              AND "status" IN ('PENDING', 'CONFIRMED', 'SETTLED')
              AND NOT ("id" = ANY(${ids}))
              AND lower(regexp_replace(coalesce("providerRef", ''), '[^a-zA-Z0-9]', '', 'g')) = ANY(${refs})
            LIMIT 200`.then((rows) =>
            rows.length ? this.prisma.payment.findMany({ where: { id: { in: rows.map((r) => r.id) } }, select }) : [],
          )
        : Promise.resolve([]),
      this.prisma.payment.findMany({
        where: {
          schoolId,
          id: { notIn: ids },
          status: { in: ['PENDING', 'CONFIRMED', 'SETTLED'] },
          OR: pending.map((p) => ({ studentId: p.studentId, amount: p.amount, paidAt: dayWindow(p.paidAt) })),
        },
        select,
        take: 200,
      }),
    ]);

    const hint = (m: (typeof byAmount)[number], reason: DuplicateHint['reason']): DuplicateHint => ({
      id: m.id,
      reason,
      amount: money(m.amount),
      paidAt: m.paidAt,
      status: m.status,
      reference: m.providerRef,
      receiptNumber: m.receipt?.number ?? null,
    });
    for (const p of pending) {
      const ref = norm(p.providerRef);
      const sameRef = ref.length >= 4 ? byRef.find((m) => norm(m.providerRef) === ref) : undefined;
      if (sameRef) {
        out.set(p.id, hint(sameRef, 'SAME_REFERENCE'));
        continue;
      }
      const sameMoney = byAmount.find(
        (m) => m.studentId === p.studentId && dec(m.amount).equals(dec(p.amount)) && Math.abs(m.paidAt.getTime() - p.paidAt.getTime()) <= 86_400_000,
      );
      if (sameMoney) out.set(p.id, hint(sameMoney, 'SAME_AMOUNT_AND_DAY'));
    }
    return out;
  }

  /** Does this amount need a second person under the school's setting? */
  private async needsTwoChecks(schoolId: string, amount: Prisma.Decimal) {
    const [policy, paid] = await Promise.all([
      this.prisma.financePolicy.findUnique({ where: { schoolId }, select: { proofTwoPersonCheck: true, proofTwoPersonMinAmount: true } }),
      isPaidSchool(this.prisma, schoolId),
    ]);
    // The two-person check is a paid extra: on Free it's off, whatever was saved.
    if (!policy?.proofTwoPersonCheck || !paid) return false;
    return !policy.proofTwoPersonMinAmount || dec(amount).greaterThanOrEqualTo(policy.proofTwoPersonMinAmount);
  }

  /** For proofs waiting for review: whether two people must confirm, and who did the first check. */
  private async checkState(
    schoolId: string,
    payments: { id: string; amount: Prisma.Decimal; status: string; collectedBy: string; firstCheckedById: string | null; firstCheckedAt: Date | null }[],
  ) {
    const out = new Map<string, { twoPersonCheck: boolean; firstCheck: { userId: string; name: string; at: Date } | null }>();
    const pending = payments.filter((p) => p.status === 'PENDING' && p.collectedBy !== 'SCHOOLBUD');
    const checkerIds = [...new Set(pending.map((p) => p.firstCheckedById).filter((x): x is string => !!x))];
    const [policyRow, checkers, paid] = await Promise.all([
      pending.length
        ? this.prisma.financePolicy.findUnique({ where: { schoolId }, select: { proofTwoPersonCheck: true, proofTwoPersonMinAmount: true } })
        : null,
      checkerIds.length
        ? this.prisma.user.findMany({ where: { id: { in: checkerIds } }, select: { id: true, firstName: true, lastName: true } })
        : [],
      pending.length ? isPaidSchool(this.prisma, schoolId) : false,
    ]);
    const policy = paid ? policyRow : null;
    const names = new Map<string, string>(
      (checkers as Array<{ id: string; firstName: string | null; lastName: string | null }>).map((u) => [u.id, `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || 'A colleague']),
    );
    for (const p of payments) {
      const isPending = pending.includes(p);
      const twoPersonCheck =
        isPending && !!policy?.proofTwoPersonCheck && (!policy.proofTwoPersonMinAmount || dec(p.amount).greaterThanOrEqualTo(policy.proofTwoPersonMinAmount));
      out.set(p.id, {
        twoPersonCheck,
        firstCheck:
          isPending && p.firstCheckedById && p.firstCheckedAt
            ? { userId: p.firstCheckedById, name: names.get(p.firstCheckedById) ?? 'A colleague', at: p.firstCheckedAt }
            : null,
      });
    }
    return out;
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
      // Private proofs load through GET payments/:id/proof; older ones kept their public link
      proofUrl: p.proofUrl?.startsWith(PRIVATE_FILE_PREFIX) ? null : p.proofUrl,
      proof: p.proofUrl ? { private: p.proofUrl.startsWith(PRIVATE_FILE_PREFIX), pdf: /(:raw:|\.pdf$|\/raw\/)/i.test(p.proofUrl) } : null,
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

/** Another payment that looks like the same money (shown on proofs waiting for review). */
export interface DuplicateHint {
  id: string;
  reason: 'SAME_REFERENCE' | 'SAME_AMOUNT_AND_DAY';
  amount: number;
  paidAt: Date;
  status: string;
  reference: string | null;
  receiptNumber: string | null;
}
