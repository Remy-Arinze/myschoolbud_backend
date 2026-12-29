import * as validator from 'validator';

/** Strip HTML tags (e.g. to prevent stored XSS) */
const STRIP_HTML_REGEX = /<[^>]*>/g;

/** Remove control characters (0x00-0x08, 0x0B-0x0C, 0x0E-0x1F, 0x7F) */
const CONTROL_CHARS_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

/**
 * Sanitize a plain-text string: strip HTML, control chars, trim, enforce max length.
 * Use for names, addresses, notes, etc. Safe to store and later render in HTML when escaped.
 */
export function sanitizeString(value: string | null | undefined, maxLength: number): string;
export function sanitizeString(
  value: string | null | undefined,
  maxLength: number,
  optional: true
): string | undefined;
export function sanitizeString(
  value: string | null | undefined,
  maxLength: number,
  optional?: boolean
): string | undefined {
  if (value == null) return optional ? undefined : '';
  if (typeof value !== 'string') return optional ? undefined : '';
  const trimmed = value.trim();
  if (optional && trimmed === '') return undefined;
  const noControl = trimmed.replace(CONTROL_CHARS_REGEX, '');
  const noHtml = noControl.replace(STRIP_HTML_REGEX, '');
  const out = validator.trim(noHtml).substring(0, maxLength);
  return optional && out === '' ? undefined : out;
}

/**
 * Sanitize email: trim, lowercase, strip control chars and HTML.
 */
export function sanitizeEmail(value: string | null | undefined): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const noControl = trimmed.replace(CONTROL_CHARS_REGEX, '');
  const noHtml = noControl.replace(STRIP_HTML_REGEX, '');
  return validator
    .trim(validator.normalizeEmail(noHtml, { gmail_remove_subaddress: false }) || noHtml)
    .toLowerCase()
    .substring(0, 255) || undefined;
}

/**
 * Sanitize phone: digits and leading + only (E.164-friendly).
 */
export function sanitizePhone(value: string | null | undefined): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string') return undefined;
  let cleaned = value.replace(/[^\d+]/g, '');
  if (cleaned === '') return undefined;
  // A Nigerian number written with its local trunk 0 after the country code (+234 0803…) loses the 0
  if (cleaned.startsWith('+2340')) cleaned = `+234${cleaned.slice(5)}`;
  return cleaned.substring(0, 20);
}

/**
 * Sanitize optional string (returns undefined when empty after sanitization).
 */
export function sanitizeOptionalString(
  value: string | null | undefined,
  maxLength: number
): string | undefined {
  return sanitizeString(value, maxLength, true);
}

/**
 * A phone number we can call: a Nigerian number with +234 has 10 digits after it for a mobile
 * (+234 803 123 4567) or 7 to 9 for a landline; any other country 7 to 15 digits; a local Nigerian
 * number starts with 0.
 */
export const PHONE_PATTERN = /^(\+234[789]\d{9}|\+234[1-6]\d{6,8}|\+(?!234)[1-9]\d{6,14}|0[1-9]\d{6,9})$/;
export const PHONE_MESSAGE = 'Check the phone number: a Nigerian mobile is +234 and 10 digits (803 123 4567), or 11 digits starting with 0.';

/**
 * One stored form for Nigerian numbers: +234 and 10 digits. A local 0803… becomes +234803…, so
 * the same guardian typed three ways is still one number. Other countries keep their +code.
 */
export function normalizePhoneNg(value: string | null | undefined): string | undefined {
  const cleaned = sanitizePhone(value);
  if (!cleaned) return undefined;
  if (/^0[1-9]\d{6,9}$/.test(cleaned)) return `+234${cleaned.slice(1)}`;
  if (/^234[1-9]\d{6,9}$/.test(cleaned)) return `+${cleaned}`;
  // A mobile whose leading 0 a spreadsheet dropped (803 555 0162 read as a number)
  if (/^[789][01]\d{8}$/.test(cleaned)) return `+234${cleaned}`;
  return cleaned;
}
