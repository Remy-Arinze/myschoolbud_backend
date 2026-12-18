import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service';
import { countryCode } from '../subscriptions/pricing/country';

const CACHE_MS = 2 * 60_000;

/**
 * Schoolbud's flat processing fee on online fee payments (ADR-025, payer pays; ₦100 in Nigeria
 * from the per-student pricing, 12/2026).
 * Resolution: per-school override → latest PlatformFeeSetting for the school's country →
 * env PLATFORM_FEE_FLAT_NGN (Nigeria only) → 100. Each country keeps its own dated history.
 * Callers must lock the resolved value on the Payment at checkout.
 */
@Injectable()
export class PlatformFeeService {
  private readonly logger = new Logger(PlatformFeeService.name);
  private cache = new Map<string, { kobo: number; at: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  envDefaultKobo(): number {
    const raw = Number(this.config.get<string>('PLATFORM_FEE_FLAT_NGN') ?? '100');
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw * 100) : 10000;
  }

  async platformDefaultKobo(country = 'NG'): Promise<number> {
    const hit = this.cache.get(country);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.kobo;
    const latest = await this.prisma.platformFeeSetting.findFirst({
      where: { country, effectiveFrom: { lte: new Date() } },
      orderBy: { effectiveFrom: 'desc' },
    });
    // The env default is in naira, so it only stands in for Nigeria.
    const kobo = latest?.amountKobo ?? (country === 'NG' ? this.envDefaultKobo() : 0);
    this.cache.set(country, { kobo, at: Date.now() });
    return kobo;
  }

  async resolveFeeKobo(schoolId: string): Promise<number> {
    const [account, school] = await Promise.all([
      this.prisma.schoolPaymentAccount.findUnique({ where: { schoolId }, select: { platformFeeOverrideKobo: true } }),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { country: true } }),
    ]);
    if (account?.platformFeeOverrideKobo != null) return account.platformFeeOverrideKobo;
    return this.platformDefaultKobo(countryCode(school?.country));
  }

  async current(country = 'NG') {
    const history = await this.prisma.platformFeeSetting.findMany({ where: { country }, orderBy: { effectiveFrom: 'desc' }, take: 20 });
    const userIds = [...new Set(history.map((h) => h.changedById).filter(Boolean) as string[])];
    const users = userIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, firstName: true, lastName: true, email: true } })
      : [];
    const kobo = await this.platformDefaultKobo(country);
    const overrides = await this.prisma.schoolPaymentAccount.count({ where: { platformFeeOverrideKobo: { not: null } } });
    return {
      country,
      amountNaira: kobo / 100,
      source: history.length ? 'SETTING' : 'ENV',
      envDefaultNaira: this.envDefaultKobo() / 100,
      schoolOverrides: overrides,
      history: history.map((h) => {
        const u = users.find((x) => x.id === h.changedById);
        return {
          id: h.id,
          amountNaira: h.amountKobo / 100,
          effectiveFrom: h.effectiveFrom,
          reason: h.reason,
          changedBy: u ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || u.email : null,
        };
      }),
    };
  }

  async update(userId: string, amountNaira: number, reason: string, country = 'NG') {
    await this.prisma.platformFeeSetting.create({
      data: { country, amountKobo: Math.round(amountNaira * 100), changedById: userId, reason: reason.trim() },
    });
    this.cache.delete(country);
    this.logger.log(`Platform processing fee set to ₦${amountNaira} by ${userId}`);
    return this.current(country);
  }
}
