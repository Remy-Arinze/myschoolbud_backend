import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, TermStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

/** Per-person exceptions as stored: credits for the period, or null for "no limit". */
export type PersonalLimits = Record<string, number | null>;

export interface LimitPolicy {
  aiCreditLimitPerTeacher: number | null;
  aiCreditLimitPerStudent: number | null;
  aiCreditStudentSharePercent: number | null;
  aiCreditPersonalLimits: PersonalLimits;
}

export interface UsageRow {
  userId: string;
  name: string;
  role: 'TEACHER' | 'STUDENT' | 'ADMIN';
  used: number;
  /** null = no limit */
  limit: number | null;
  /** Where the limit comes from, so the page can say "own limit" vs "teacher limit". */
  limitSource: 'personal' | 'role' | 'none';
}

const ROLE_OF: Partial<Record<UserRole, UsageRow['role']>> = {
  [UserRole.TEACHER]: 'TEACHER',
  [UserRole.STUDENT]: 'STUDENT',
  [UserRole.SCHOOL_ADMIN]: 'ADMIN',
};

/** Stored exceptions, keeping only well-formed entries (whole credits ≥ 0, or null). */
export function readPersonalLimits(raw: unknown): PersonalLimits {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: PersonalLimits = {};
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === null) out[id] = null;
    else if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out[id] = v;
  }
  return out;
}

/** The limit that applies to one person: their own exception first, then their role's. Admins have no role limit. */
export function limitFor(policy: LimitPolicy, userId: string, role: UsageRow['role'] | undefined): { limit: number | null; source: UsageRow['limitSource'] } {
  if (Object.prototype.hasOwnProperty.call(policy.aiCreditPersonalLimits, userId)) {
    return { limit: policy.aiCreditPersonalLimits[userId], source: 'personal' };
  }
  const roleLimit =
    role === 'TEACHER' ? policy.aiCreditLimitPerTeacher : role === 'STUDENT' ? policy.aiCreditLimitPerStudent : null;
  return roleLimit == null ? { limit: null, source: 'none' } : { limit: roleLimit, source: 'role' };
}

export function hasAnyLimit(policy: LimitPolicy): boolean {
  return (
    policy.aiCreditLimitPerTeacher != null ||
    policy.aiCreditLimitPerStudent != null ||
    policy.aiCreditStudentSharePercent != null ||
    Object.keys(policy.aiCreditPersonalLimits).length > 0
  );
}

/**
 * How much of the school's AI credit pool each person may use in a credit period.
 *
 * The pool belongs to the school; limits only decide who may draw on it. A period starts at the
 * later of the school's last credit reset and the start of the current term, so "this term" in
 * the settings matches what teachers see. Usage is the sum of the person's AI usage log since
 * then (refunds are negative entries, so they give credits back).
 *
 * Chat is charged after the reply (its cost is only known then), so a person can end slightly
 * over their limit; the next request is refused. Fixed-cost actions are checked up front.
 */
@Injectable()
export class AiCreditLimitsService {
  constructor(private readonly prisma: PrismaService) {}

  async policy(schoolId: string): Promise<LimitPolicy> {
    const p = await this.prisma.curriculumPolicy.findUnique({
      where: { schoolId },
      select: {
        aiCreditLimitPerTeacher: true,
        aiCreditLimitPerStudent: true,
        aiCreditStudentSharePercent: true,
        aiCreditPersonalLimits: true,
      },
    });
    return {
      aiCreditLimitPerTeacher: p?.aiCreditLimitPerTeacher ?? null,
      aiCreditLimitPerStudent: p?.aiCreditLimitPerStudent ?? null,
      aiCreditStudentSharePercent: p?.aiCreditStudentSharePercent ?? null,
      aiCreditPersonalLimits: readPersonalLimits(p?.aiCreditPersonalLimits),
    };
  }

  /** Start of the current credit period: the later of the last credit reset and this term's start. */
  async periodStart(schoolId: string, now = new Date()): Promise<Date> {
    const [sub, active, latest] = await Promise.all([
      this.prisma.subscription.findUnique({ where: { schoolId }, select: { lastCreditReset: true, startDate: true } }),
      // Sections can start a term on different days; the period starts with the first of them
      this.prisma.term.findFirst({
        where: { academicSession: { schoolId }, status: TermStatus.ACTIVE, startDate: { lte: now } },
        orderBy: { startDate: 'asc' },
        select: { startDate: true },
      }),
      this.prisma.term.findFirst({
        where: { academicSession: { schoolId }, startDate: { lte: now } },
        orderBy: { startDate: 'desc' },
        select: { startDate: true },
      }),
    ]);
    const reset = sub?.lastCreditReset ?? sub?.startDate ?? null;
    const term = active?.startDate ?? latest?.startDate ?? null;
    // A date in the future (a reset stamped ahead, bad data) would hide all usage and lift every limit
    const candidates = [reset, term].filter((d): d is Date => !!d && d.getTime() <= now.getTime());
    if (!candidates.length) return new Date(now.getTime() - 120 * 86_400_000);
    return new Date(Math.max(...candidates.map((d) => d.getTime())));
  }

  private async usedBy(schoolId: string, since: Date, where: Prisma.AiUsageLogWhereInput): Promise<number> {
    const r = await this.prisma.aiUsageLog.aggregate({
      where: { schoolId, createdAt: { gte: since }, ...where },
      _sum: { creditsUsed: true },
    });
    return Math.max(0, r._sum.creditsUsed ?? 0);
  }

  /**
   * Refuses the request when this person (or students as a group) has reached their limit.
   * `creditsNeeded` is the known cost of a fixed-price action; leave it at 1 for chat-style calls.
   */
  async assertCanUse(schoolId: string, userId: string, userRole: UserRole | string, creditsNeeded = 1): Promise<void> {
    const policy = await this.policy(schoolId);
    if (!hasAnyLimit(policy)) return;
    const role = ROLE_OF[userRole as UserRole];
    const { limit } = limitFor(policy, userId, role);
    const shareCap = role === 'STUDENT' && limit !== 0 ? policy.aiCreditStudentSharePercent : null;
    if (limit == null && shareCap == null) return;

    if (limit === 0) {
      throw new ForbiddenException(
        role === 'STUDENT' ? 'AI isn’t turned on for students at your school.' : 'Your school hasn’t given you AI credits. Ask your principal if you need them.',
      );
    }

    const since = await this.periodStart(schoolId);
    const [used, studentsUsed, pool] = await Promise.all([
      limit != null ? this.usedBy(schoolId, since, { userId }) : Promise.resolve(0),
      shareCap != null ? this.usedBy(schoolId, since, { user: { role: UserRole.STUDENT } }) : Promise.resolve(0),
      shareCap != null
        ? this.prisma.subscription.findUnique({ where: { schoolId }, select: { aiCredits: true } })
        : Promise.resolve(null),
    ]);

    if (limit != null && used + creditsNeeded > limit) {
      const left = Math.max(0, limit - used);
      throw new ForbiddenException(
        left > 0 && creditsNeeded > 1
          ? `This needs ${creditsNeeded} AI credits, but you have ${left} of your ${limit} left this term. Ask your principal if you need more.`
          : `You’ve used your ${limit} AI credits for this term. ${role === 'STUDENT' ? 'They refresh next term.' : 'Ask your principal if you need more.'}`,
      );
    }
    if (shareCap != null && pool && pool.aiCredits > 0) {
      const share = Math.floor((pool.aiCredits * shareCap) / 100);
      if (studentsUsed + creditsNeeded > share) {
        throw new ForbiddenException('Students have used this term’s share of your school’s AI credits. It refreshes next term.');
      }
    }
  }

  /** Who has used what this period, for the settings page. Largest users first. */
  async usage(schoolId: string, opts: { search?: string; take?: number } = {}) {
    const take = Math.min(Math.max(opts.take ?? 50, 1), 200);
    const [since, policy] = await Promise.all([this.periodStart(schoolId), this.policy(schoolId)]);
    const search = opts.search?.trim();

    const [sub, teachers, students, grouped, byRole] = await Promise.all([
      this.prisma.subscription.findUnique({ where: { schoolId }, select: { aiCredits: true, aiCreditsUsed: true, tier: true } }),
      this.prisma.teacher.count({ where: { schoolId, billingSuspended: false } }),
      this.prisma.student.count({ where: { enrollments: { some: { schoolId, isActive: true, billingLocked: false } } } }),
      this.prisma.aiUsageLog.groupBy({
        by: ['userId'],
        where: {
          schoolId,
          createdAt: { gte: since },
          ...(search
            ? {
                user: {
                  OR: [
                    { firstName: { contains: search, mode: 'insensitive' } },
                    { lastName: { contains: search, mode: 'insensitive' } },
                    { email: { contains: search, mode: 'insensitive' } },
                  ],
                },
              }
            : {}),
        },
        _sum: { creditsUsed: true },
        orderBy: { _sum: { creditsUsed: 'desc' } },
        take,
      }),
      this.prisma.$queryRaw<Array<{ role: UserRole; used: bigint | number | null }>>`
        SELECT u."role" AS role, SUM(l."creditsUsed") AS used
        FROM "AiUsageLog" l JOIN "User" u ON u."id" = l."userId"
        WHERE l."schoolId" = ${schoolId} AND l."createdAt" >= ${since}
        GROUP BY u."role"`,
    ]);

    // People with their own limit are listed even before they use any credits
    const exceptionIds = Object.keys(policy.aiCreditPersonalLimits);
    const ids = [...new Set([...grouped.map((g) => g.userId), ...exceptionIds])];
    const [users, exceptionUsage] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true, email: true, role: true } }),
      exceptionIds.length
        ? this.prisma.aiUsageLog.groupBy({
            by: ['userId'],
            where: { schoolId, createdAt: { gte: since }, userId: { in: exceptionIds } },
            _sum: { creditsUsed: true },
          })
        : Promise.resolve([]),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const usedById = new Map<string, number>();
    for (const g of [...grouped, ...exceptionUsage]) usedById.set(g.userId, Math.max(0, g._sum.creditsUsed ?? 0));

    const toRow = (userId: string): UsageRow | null => {
      const u = userById.get(userId);
      if (!u) return null;
      const role = ROLE_OF[u.role] ?? 'ADMIN';
      const { limit, source } = limitFor(policy, userId, role);
      const name = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email || 'Unnamed';
      return { userId, name, role, used: usedById.get(userId) ?? 0, limit, limitSource: source };
    };

    const roleUsed = (r: UserRole) => Math.max(0, Number(byRole.find((x) => x.role === r)?.used ?? 0));
    return {
      periodStart: since.toISOString(),
      pool: {
        total: sub?.aiCredits ?? 0,
        used: sub?.aiCreditsUsed ?? 0,
        unlimited: sub?.aiCredits === -1,
        tier: sub?.tier ?? 'FREE',
      },
      people: { teachers, students },
      usedByRole: {
        teachers: roleUsed(UserRole.TEACHER),
        students: roleUsed(UserRole.STUDENT),
        admins: roleUsed(UserRole.SCHOOL_ADMIN),
      },
      rows: grouped.map((g) => toRow(g.userId)).filter((r): r is UsageRow => !!r),
      exceptions: exceptionIds
        .map(toRow)
        .filter((r): r is UsageRow => !!r)
        .filter((r) => !search || r.name.toLowerCase().includes(search.toLowerCase())),
    };
  }
}
