import { Injectable } from '@nestjs/common';
import { InvoiceStatus, LedgerEntryType, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { D, Dec, dec, maxDec, sumDec } from './bursary.util';

/** Payment statuses whose money counts towards an invoice. */
export const COUNTED_PAYMENT_STATUSES = ['CONFIRMED', 'SETTLED'] as const;

/** Signed effect of an approved adjustment on what the student owes. */
export function adjustmentSign(type: string): 1 | -1 {
  return type === 'PENALTY' || type === 'OPENING_BALANCE' ? 1 : -1;
}

/**
 * The ledger and invoice arithmetic. Everything that changes what a student owes goes through here,
 * so balances are always derived the same way.
 */
@Injectable()
export class BursaryLedgerService {
  constructor(private readonly prisma: PrismaService) {}

  async write(
    tx: Prisma.TransactionClient,
    entry: {
      schoolId: string;
      studentId: string;
      entryType: LedgerEntryType;
      refId: string;
      description: string;
      debit?: Prisma.Decimal.Value;
      credit?: Prisma.Decimal.Value;
    },
  ) {
    return tx.studentAccountLedger.create({
      data: {
        schoolId: entry.schoolId,
        studentId: entry.studentId,
        entryType: entry.entryType,
        refId: entry.refId,
        description: entry.description,
        debit: dec(entry.debit),
        credit: dec(entry.credit),
      },
    });
  }

  /** Account balance at one school: positive = owes, negative = in credit. */
  async balance(schoolId: string, studentId: string, tx?: Prisma.TransactionClient): Promise<Dec> {
    const db = tx ?? this.prisma;
    const agg = await db.studentAccountLedger.aggregate({
      where: { schoolId, studentId },
      _sum: { debit: true, credit: true },
    });
    return dec(agg._sum.debit).minus(dec(agg._sum.credit));
  }

  /**
   * Recompute an invoice's paid / balance / status from its lines, approved adjustments
   * and counted payment allocations. Idempotent.
   */
  async recomputeInvoice(tx: Prisma.TransactionClient, invoiceId: string) {
    const invoice = await tx.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: {
        lines: true,
        adjustments: { where: { status: 'APPROVED' } },
        allocations: { where: { payment: { status: { in: [...COUNTED_PAYMENT_STATUSES] } } } },
      },
    });

    // Per-line paid amounts
    for (const line of invoice.lines) {
      const paid = sumDec(invoice.allocations.filter((a) => a.invoiceLineId === line.id).map((a) => a.amount));
      if (!dec(line.amountPaid).equals(paid)) {
        await tx.invoiceLine.update({ where: { id: line.id }, data: { amountPaid: paid } });
      }
    }

    const total = sumDec(invoice.lines.filter((l) => l.accepted).map((l) => l.amount));
    const adjustments = invoice.adjustments.reduce<Dec>(
      (acc, a) => acc.plus(dec(a.amount).times(adjustmentSign(a.type))),
      new D(0),
    );
    const paid = sumDec(invoice.allocations.map((a) => a.amount));
    const owed = maxDec(total.plus(adjustments), new D(0));
    const balance = maxDec(owed.minus(paid), new D(0));

    let status: InvoiceStatus = invoice.status;
    if (invoice.status !== 'VOID') {
      if (balance.lessThanOrEqualTo(0)) status = paid.greaterThan(0) ? 'PAID' : 'WAIVED';
      else if (paid.greaterThan(0)) status = 'PARTIALLY_PAID';
      else status = 'ISSUED';
    }

    return tx.invoice.update({
      where: { id: invoiceId },
      data: { totalAmount: total, adjustmentsTotal: adjustments, amountPaid: paid, balance, status },
    });
  }

  /**
   * What still blocks clearance on one invoice: the unpaid part of clearance-relevant lines,
   * capped by the invoice balance (so discounts and waivers are respected).
   */
  clearanceRelevantOutstanding(invoice: {
    status: string;
    balance: Prisma.Decimal.Value;
    lines: Array<{ accepted: boolean; clearanceRelevant: boolean; amount: Prisma.Decimal.Value; amountPaid: Prisma.Decimal.Value }>;
  }): Dec {
    if (invoice.status === 'VOID' || invoice.status === 'WAIVED') return new D(0);
    const relevantUnpaid = sumDec(
      invoice.lines
        .filter((l) => l.accepted && l.clearanceRelevant)
        .map((l) => maxDec(dec(l.amount).minus(dec(l.amountPaid)), new D(0))),
    );
    const bal = dec(invoice.balance);
    return relevantUnpaid.lessThan(bal) ? relevantUnpaid : bal;
  }
}
