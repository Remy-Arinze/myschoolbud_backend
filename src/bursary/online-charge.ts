/**
 * What a family pays to put `amount` toward fees online.
 *
 * The payer covers everything, so the school receives the full amount: one "processing fee"
 * made of Schoolbud's flat fee plus Paystack's own charge. Paystack works its charge out on
 * the TOTAL it collects, so the total is grossed up until
 *   total − paystack(total) − platform = amount.
 *
 * Paystack Nigeria (local cards, transfer, USSD): 1.5% + ₦100, the ₦100 waived below ₦2,500,
 * capped at ₦2,000. All four numbers come from config so a rate change needs no deploy.
 * The frontend mirrors this in `src/components/bursary/onlineCharge.ts`; keep them in step.
 */
export interface PaystackRate {
  /** Percent, e.g. 1.5 */
  percent: number;
  /** Naira added per transaction at or above `flatWaivedBelow`. */
  flat: number;
  flatWaivedBelow: number;
  /** Naira ceiling on Paystack's charge. */
  cap: number;
}

export const DEFAULT_PAYSTACK_RATE: PaystackRate = { percent: 1.5, flat: 100, flatWaivedBelow: 2500, cap: 2000 };

/** Paystack's charge, in kobo, on a total collected (kobo). */
export function paystackChargeKobo(totalKobo: number, r: PaystackRate): number {
  const flat = totalKobo >= r.flatWaivedBelow * 100 ? r.flat * 100 : 0;
  return Math.min(Math.ceil((totalKobo * r.percent) / 100 + flat), r.cap * 100);
}

export function onlineCharge(amountKobo: number, platformKobo: number, r: PaystackRate) {
  const base = amountKobo + platformKobo;
  const keep = 1 - r.percent / 100;
  // Below the waiver line there is no flat part; above it there is; past the cap it's fixed.
  let total = Math.ceil(base / keep);
  if (total >= r.flatWaivedBelow * 100) total = Math.ceil((base + r.flat * 100) / keep);
  if (total - base > r.cap * 100) total = base + r.cap * 100;
  // Rounding can leave us a kobo short; nudge until the school is whole.
  while (total - paystackChargeKobo(total, r) - platformKobo < amountKobo) total += 1;
  const paystackKobo = paystackChargeKobo(total, r);
  return { amountKobo, platformKobo, paystackKobo, feeKobo: total - amountKobo, totalKobo: total };
}
