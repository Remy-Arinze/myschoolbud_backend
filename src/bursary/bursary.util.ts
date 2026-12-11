import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';

export const D = Prisma.Decimal;
export type Dec = Prisma.Decimal;

/** Coerce anything numeric (number, string, Decimal, null) into a Decimal. */
export function dec(value: Prisma.Decimal.Value | null | undefined): Dec {
  if (value === null || value === undefined || value === '') return new D(0);
  return new D(value as Prisma.Decimal.Value);
}

/** Decimal → plain number for JSON responses (2dp). */
export function money(value: Prisma.Decimal.Value | null | undefined): number {
  return Number(dec(value).toDecimalPlaces(2).toString());
}

export function sumDec(values: Array<Prisma.Decimal.Value | null | undefined>): Dec {
  return values.reduce<Dec>((acc, v) => acc.plus(dec(v)), new D(0));
}

export function maxDec(a: Dec, b: Dec): Dec {
  return a.greaterThan(b) ? a : b;
}

export function minDec(a: Dec, b: Dec): Dec {
  return a.lessThan(b) ? a : b;
}

type ReqLike = {
  user?: { id?: string; currentSchoolId?: string | null; schoolId?: string | null };
  schoolId?: string;
};

export function schoolIdFrom(req: ReqLike): string {
  const schoolId = req.user?.currentSchoolId || req.schoolId || req.user?.schoolId;
  if (!schoolId) throw new BadRequestException('School context is required.');
  return schoolId;
}

export function userIdFrom(req: ReqLike): string {
  const id = req.user?.id;
  if (!id) throw new BadRequestException('User context is required.');
  return id;
}

/** Short, unambiguous public code for receipt QR verification (no 0/O/1/I). */
export function verifyCode(length = 10): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

/** Gap-free per-school sequence, e.g. INV-2026-000042. Must run inside a transaction. */
export async function nextNumber(
  tx: Prisma.TransactionClient,
  schoolId: string,
  kind: 'INVOICE' | 'RECEIPT',
): Promise<string> {
  const year = new Date().getFullYear();
  const counter = await tx.bursaryCounter.upsert({
    where: { schoolId_kind_year: { schoolId, kind, year } },
    create: { schoolId, kind, year, value: 1 },
    update: { value: { increment: 1 } },
  });
  const prefix = kind === 'INVOICE' ? 'INV' : 'RCT';
  return `${prefix}-${year}-${String(counter.value).padStart(6, '0')}`;
}

export function maskName(first?: string | null, last?: string | null): string {
  const f = (first ?? '').trim();
  const l = (last ?? '').trim();
  const maskedLast = l ? `${l[0]}${'*'.repeat(Math.max(2, Math.min(l.length - 1, 5)))}` : '';
  return [f, maskedLast].filter(Boolean).join(' ');
}


/**
 * Sections (class-level types) a school runs, from its PRIMARY/SECONDARY/TERTIARY switches.
 * Null when none is set (older schools): then every section with classes counts.
 */
export function sectionsRun(school: { hasPrimary: boolean; hasSecondary: boolean; hasTertiary: boolean } | null): Set<string> | null {
  if (!school || !(school.hasPrimary || school.hasSecondary || school.hasTertiary)) return null;
  const s = new Set<string>();
  if (school.hasPrimary) s.add('PRIMARY');
  if (school.hasSecondary) s.add('SECONDARY');
  if (school.hasTertiary) s.add('TERTIARY');
  return s;
}
