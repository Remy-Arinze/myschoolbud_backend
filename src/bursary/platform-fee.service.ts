import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service';

const CACHE_MS = 2 * 60_000;

/**
 * Schoolbud's flat processing fee on online fee payments (ADR-025: ₦50, payer pays).
 * Resolution: per-school override → latest PlatformFeeSetting → env PLATFORM_FEE_FLAT_NGN → 50.
 * Callers must lock the resolved value on the Payment at checkout.
 */
@Injectable()
export class PlatformFeeService {
  private readonly logger = new Logger(PlatformFeeService.name);
  private cache: { kobo: number; at: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  envDefaultKobo(): number {
    const raw = Number(this.config.get<string>('PLATFORM_FEE_FLAT_NGN') ?? '50');
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw * 100) : 5000;
  }

  async platformDefaultKobo(): Promise<number> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.kobo;
    const latest = await this.prisma.platformFeeSetting.findFirst({
      where: { effectiveFrom: { lte: new Date() } },
      orderBy: { effectiveFrom: 'desc' },
    });
    const kobo = latest?.amountKobo ?? this.envDefaultKobo();
    this.cache = { kobo, at: Date.now() };
    return kobo;
  }

  async resolveFeeKobo(schoolId: string): Promise<number> {
    const account = await this.prisma.schoolPaymentAccount.findUnique({
      where: { schoolId },
      select: { platformFeeOverrideKobo: true },
    });
    if (account?.platformFeeOverrideKobo != null) return account.platformFeeOverrideKobo;
    return this.platformDefaultKobo();
  }

  async current() {
    const history = await this.prisma.platformFeeSetting.findMany({ orderBy: { effectiveFrom: 'desc' }, take: 20 });
    const userIds = [...new Set(history.map((h) => h.changedById).filter(Boolean) as string[])];
    const users = userIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, firstName: true, lastName: true, email: true } })
      : [];
    const kobo = await this.platformDefaultKobo();
    const overrides = await this.prisma.schoolPaymentAccount.count({ where: { platformFeeOverrideKobo: { not: null } } });
    return {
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

  async update(userId: string, amountNaira: number, reason: string) {
    await this.prisma.platformFeeSetting.create({
      data: { amountKobo: Math.round(amountNaira * 100), changedById: userId, reason: reason.trim() },
    });
    this.cache = null;
    this.logger.log(`Platform processing fee set to ₦${amountNaira} by ${userId}`);
    return this.current();
  }
}
