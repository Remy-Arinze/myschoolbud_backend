import { getSubscriptionPeriodMs, isFastSubscriptionMode } from '../../subscriptions/subscription-dev.config';

const DAY = 86_400_000;

/**
 * Term billing timings. Production: count 21 days into the term, due 14 days after the bill,
 * paid-through runs 120 days past the term's end when no next term starts (the safety net).
 * DEV_FAST_SUBSCRIPTION shrinks them so a whole cycle runs in an afternoon: count on the
 * term's first day, due after one fast period, safety net of two periods.
 */
export function countDelayMs(): number {
  return isFastSubscriptionMode() ? 0 : 21 * DAY;
}

export function dueAfterMs(): number {
  return isFastSubscriptionMode() ? Math.max(60_000, getSubscriptionPeriodMs()) : 14 * DAY;
}

export function safetyNetMs(): number {
  return isFastSubscriptionMode() ? Math.max(120_000, 2 * getSubscriptionPeriodMs()) : 120 * DAY;
}

/** "We'll charge your card" / "your bill is due" reminder, before the due date. */
export function dueReminderLeadMs(): number {
  return isFastSubscriptionMode() ? Math.max(60_000, getSubscriptionPeriodMs() / 4) : 3 * DAY;
}

/** Gap between saved-card attempts on an unpaid bill. */
export function chargeRetryGapMs(): number {
  return isFastSubscriptionMode() ? 60_000 : DAY;
}

export const MAX_CHARGE_ATTEMPTS = 4;
/** Whole-year payment: 15% off; a true-up only when the count grows by more than 10%. */
export const YEAR_DISCOUNT = 0.15;
export const TRUE_UP_THRESHOLD = 0.1;
/** Super admin alert: count fell by more than this share in the week before count day. */
export const COUNT_DROP_ALERT = 0.2;
