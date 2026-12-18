/**
 * How one payment spreads over a student's open bills. Shared by checkout (to work out how much
 * goes to Schoolbud in the Paystack split) and confirmation (to write the allocations), so the
 * two always agree.
 *
 * Order: bills as given (the bill the payer picked first, then oldest due date); inside each
 * bill the Schoolbud line first, then the Bud line, then the other lines in their order. Money is in kobo.
 */
export interface PlanLine {
  id: string;
  amountKobo: number;
  paidKobo: number;
  accepted: boolean;
  isSchoolbudLine: boolean;
  /** The Bud line: all of it is Schoolbud's */
  isBudLine?: boolean;
  /** Schoolbud lines: Schoolbud's part of the line. */
  shareKobo?: number;
  /** Schoolbud lines: the student joined after the school's count, so this isn't on its term bill */
  late?: boolean;
}

export interface PlanInvoice {
  id: string;
  balanceKobo: number;
  lines: PlanLine[];
}

export interface AllocationPlan {
  allocations: Array<{ invoiceId: string; lineId: string; kobo: number }>;
  /** What no bill took: becomes account credit */
  leftoverKobo: number;
  /** The part of the payment that settles Schoolbud's share of Schoolbud lines */
  schoolbudShareKobo: number;
  /** Of schoolbudShareKobo, the part on late joiners' lines */
  schoolbudLateShareKobo: number;
  /** The part of the payment that pays Bud lines */
  budShareKobo: number;
  budTakes: Array<{ lineId: string; kobo: number }>;
  touchedInvoiceIds: string[];
}

export function planAllocation(invoices: PlanInvoice[], amountKobo: number): AllocationPlan {
  const allocations: AllocationPlan['allocations'] = [];
  const touched: string[] = [];
  let remaining = Math.max(0, Math.round(amountKobo));
  let share = 0;
  let late = 0;
  const budTakes: AllocationPlan['budTakes'] = [];
  for (const inv of invoices) {
    if (remaining <= 0) break;
    touched.push(inv.id);
    let room = Math.max(0, inv.balanceKobo);
    const ordered = [
      ...inv.lines.filter((l) => l.isSchoolbudLine),
      ...inv.lines.filter((l) => !l.isSchoolbudLine && l.isBudLine),
      ...inv.lines.filter((l) => !l.isSchoolbudLine && !l.isBudLine),
    ];
    for (const line of ordered) {
      if (remaining <= 0 || room <= 0) break;
      if (!line.accepted) continue;
      const lineRoom = line.amountKobo - line.paidKobo;
      if (lineRoom <= 0) continue;
      const take = Math.min(remaining, lineRoom, room);
      allocations.push({ invoiceId: inv.id, lineId: line.id, kobo: take });
      if (line.isSchoolbudLine && line.shareKobo) {
        const s = line.shareKobo;
        const got = Math.max(0, Math.min(line.paidKobo + take, s) - Math.min(line.paidKobo, s));
        share += got;
        if (line.late) late += got;
      }
      if (line.isBudLine) budTakes.push({ lineId: line.id, kobo: take });
      remaining -= take;
      room -= take;
    }
  }
  return { allocations, leftoverKobo: remaining, schoolbudShareKobo: share, schoolbudLateShareKobo: late, budShareKobo: budTakes.reduce((t, b) => t + b.kobo, 0), budTakes, touchedInvoiceIds: touched };
}

export const toKobo = (n: number | { toString(): string } | null | undefined) => Math.round(Number(n ?? 0) * 100);
