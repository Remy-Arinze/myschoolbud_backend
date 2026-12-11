import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { BursaryLedgerService } from './bursary-ledger.service';
import { D, money } from './bursary.util';

export interface FinancialClearanceStatus {
  cleared: boolean;
  clearanceRelevantBalance: number;
  accountBalance: number;
  openInvoices: number;
  lastReceiptNumber: string | null;
  asOf: string;
}

/**
 * The single place that answers "does this student owe this school anything that blocks clearance?".
 * Transfers, promotion, result release and graduation clearance all call this (ADR-025).
 */
@Injectable()
export class FinancialClearanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: BursaryLedgerService,
  ) {}

  async getStatus(studentId: string, schoolId: string): Promise<FinancialClearanceStatus> {
    const [invoices, accountBalance, lastReceipt] = await Promise.all([
      this.prisma.invoice.findMany({
        where: { schoolId, studentId, status: { in: ['ISSUED', 'PARTIALLY_PAID'] } },
        select: {
          status: true,
          balance: true,
          lines: { select: { accepted: true, clearanceRelevant: true, amount: true, amountPaid: true } },
        },
      }),
      this.ledger.balance(schoolId, studentId),
      this.prisma.receipt.findFirst({
        where: { schoolId, studentId, voidedAt: null },
        orderBy: { issuedAt: 'desc' },
        select: { number: true },
      }),
    ]);

    const relevant = invoices.reduce(
      (acc, inv) => acc.plus(this.ledger.clearanceRelevantOutstanding(inv)),
      new D(0),
    );

    return {
      cleared: relevant.lessThanOrEqualTo(0),
      clearanceRelevantBalance: money(relevant),
      accountBalance: money(accountBalance),
      openInvoices: invoices.length,
      lastReceiptNumber: lastReceipt?.number ?? null,
      asOf: new Date().toISOString(),
    };
  }
}
