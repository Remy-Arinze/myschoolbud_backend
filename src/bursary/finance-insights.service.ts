import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { FinanceAuditService } from './finance-audit.service';
import { dec, money } from './bursary.util';

const DAY = 86_400_000;
const OWNER_TITLES = ['school_owner', 'proprietor', 'proprietress', 'owner'];
const lagosMonth = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit' }).format(d); // 2026-12

type TermRow = { id: string; name: string; number: number; startDate: Date; endDate: Date; status: string; sessionId: string; sessionName: string };

/**
 * Revenue insights for the school owner (ADR-025, 2026-12-04): what was billed and collected,
 * term on term, where the money comes from and who still owes.
 *
 * Access is owner-first: the owner always sees it, others only when the owner grants it.
 * Principals are NOT let in by their tier — that is the point of this screen.
 */
@Injectable()
export class FinanceInsightsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: FinanceAuditService,
  ) {}

  // ------------------------------------------------------------------ access

  async access(schoolId: string, userId: string) {
    const me = await this.adminFor(schoolId, userId);
    const owner = await this.ownerOf(schoolId);
    const isOwner = !!me && owner?.id === me.id;
    const granted = me ? !!(await this.prisma.financeInsightsGrant.findUnique({ where: { adminId: me.id } })) : false;
    const base = {
      canView: isOwner || granted,
      isOwner,
      owner: owner ? { name: `${owner.firstName} ${owner.lastName}`.trim() } : null,
    };
    if (!isOwner) return { ...base, people: null };

    const admins = await this.prisma.schoolAdmin.findMany({
      where: { schoolId, id: { not: me!.id } },
      orderBy: [{ accessTier: 'asc' }, { firstName: 'asc' }],
      select: { id: true, firstName: true, lastName: true, role: true, profileImage: true, insightsGrant: { select: { createdAt: true } } },
    });
    return {
      ...base,
      people: admins.map((a) => ({
        adminId: a.id,
        name: `${a.firstName} ${a.lastName}`.trim(),
        title: prettyTitle(a.role),
        profileImage: a.profileImage,
        canView: !!a.insightsGrant,
        since: a.insightsGrant?.createdAt ?? null,
      })),
    };
  }

  async setAccess(schoolId: string, userId: string, adminId: string, allow: boolean) {
    const me = await this.adminFor(schoolId, userId);
    const owner = await this.ownerOf(schoolId);
    if (!me || owner?.id !== me.id) throw new ForbiddenException('Only the school owner can decide who sees revenue insights.');
    if (adminId === me.id) throw new BadRequestException('You always have access as the owner.');
    const target = await this.prisma.schoolAdmin.findFirst({ where: { id: adminId, schoolId }, select: { id: true } });
    if (!target) throw new NotFoundException('Staff member not found');
    if (allow) {
      await this.prisma.financeInsightsGrant.upsert({ where: { adminId }, create: { schoolId, adminId, grantedById: me.id }, update: {} });
    } else {
      await this.prisma.financeInsightsGrant.deleteMany({ where: { adminId, schoolId } });
    }
    await this.audit.log({
      schoolId,
      actorUserId: userId,
      action: allow ? 'INSIGHTS_ACCESS_GRANTED' : 'INSIGHTS_ACCESS_REVOKED',
      entityType: 'SchoolAdmin',
      entityId: adminId,
    });
    return this.access(schoolId, userId);
  }

  async assertCanView(schoolId: string, userId: string) {
    const a = await this.access(schoolId, userId);
    if (!a.canView) throw new ForbiddenException('Revenue insights are private to the school owner. Ask them for access.');
  }

  /** The school's owner; picked and saved on first use for schools created after the backfill. */
  private async ownerOf(schoolId: string) {
    const sel = { id: true, firstName: true, lastName: true } as const;
    // A proprietor Schoolbud confirmed is the owner; their admin seat, if they have one, sees revenue
    const confirmed = await this.prisma.schoolOwnership.findFirst({ where: { schoolId, status: 'ACTIVE' }, select: { userId: true } });
    if (confirmed) {
      return confirmed.userId ? this.prisma.schoolAdmin.findFirst({ where: { schoolId, userId: confirmed.userId }, select: sel }) : null;
    }
    const owner = await this.prisma.schoolAdmin.findFirst({ where: { schoolId, isOwner: true }, select: sel });
    if (owner) return owner;
    // Someone else registered and named a proprietor who isn't confirmed yet: don't guess the owner from titles
    const claimed = await this.prisma.schoolOwnership.findFirst({ where: { schoolId, status: { in: ['INVITED', 'IN_REVIEW'] } }, select: { userId: true } });
    if (claimed && !claimed.userId) return null;
    const candidates = await this.prisma.schoolAdmin.findMany({
      where: { schoolId, OR: [{ role: { in: OWNER_TITLES, mode: 'insensitive' } }, { accessTier: 'PRINCIPAL' }] },
      orderBy: { createdAt: 'asc' },
      select: { ...sel, role: true },
    });
    const pick = candidates.find((c) => OWNER_TITLES.includes(c.role.toLowerCase())) ?? candidates[0];
    if (!pick) return null;
    await this.prisma.schoolAdmin.update({ where: { id: pick.id }, data: { isOwner: true } });
    return { id: pick.id, firstName: pick.firstName, lastName: pick.lastName };
  }

  private adminFor(schoolId: string, userId: string) {
    return this.prisma.schoolAdmin.findFirst({ where: { schoolId, userId }, select: { id: true } });
  }

  // ------------------------------------------------------------------ numbers

  async insights(schoolId: string, userId: string) {
    await this.assertCanView(schoolId, userId);
    return this.figures(schoolId);
  }

  /**
   * The school's latest six terms (sections' Term rows merged into one period) and the current one.
   * Cheap: one query. The proprietor view uses it for term dates without the money figures.
   */
  async periods(schoolId: string, now = new Date()) {

    // ---- terms (latest 6) and the bills that belong to each. A school with Primary and
    // Secondary sections runs a session per section, so "1st Term 2026/2027" can be several
    // Term rows: the owner sees them as one period.
    const termsRaw = await this.prisma.term.findMany({
      where: { academicSession: { schoolId }, startDate: { lte: new Date(now.getTime() + 30 * DAY) } },
      orderBy: { startDate: 'desc' },
      take: 40,
      select: { id: true, name: true, number: true, startDate: true, endDate: true, status: true, academicSession: { select: { id: true, name: true } } },
    });
    const periodMap = new Map<string, TermRow & { termIds: string[]; sessionIds: string[] }>();
    for (const t of termsRaw) {
      const key = `${t.academicSession.name}|${t.number}`;
      const row = periodMap.get(key);
      if (row) {
        row.termIds.push(t.id);
        if (!row.sessionIds.includes(t.academicSession.id)) row.sessionIds.push(t.academicSession.id);
        if (t.startDate < row.startDate) row.startDate = t.startDate;
        if (t.status === 'ACTIVE') row.status = 'ACTIVE';
      } else {
        periodMap.set(key, {
          id: key,
          name: t.name,
          number: t.number,
          startDate: t.startDate,
          endDate: t.endDate,
          status: t.status,
          sessionId: t.academicSession.id,
          sessionName: t.academicSession.name,
          termIds: [t.id],
          sessionIds: [t.academicSession.id],
        });
      }
    }
    const terms = [...periodMap.values()].sort((a, b) => a.startDate.getTime() - b.startDate.getTime()).slice(-6);
    const current = [...terms].reverse().find((t) => t.status === 'ACTIVE') ?? [...terms].reverse().find((t) => t.startDate <= now) ?? null;
    return { terms, current };
  }

  /** The numbers themselves, with no access check: callers check first (the owner's screen, the proprietor view). */
  async figures(schoolId: string) {
    const now = new Date();
    const { terms, current } = await this.periods(schoolId, now);

    const periodOfTerm = new Map<string, string>();
    for (const t of terms) for (const id of t.termIds) periodOfTerm.set(id, t.id);
    // Session-wide fees count toward the earliest term of their session shown here.
    const firstTermOfSession = new Map<string, string>();
    for (const t of terms) for (const sid of t.sessionIds) if (!firstTermOfSession.has(sid)) firstTermOfSession.set(sid, t.id);

    const invoices = terms.length
      ? await this.prisma.invoice.findMany({
          where: {
            schoolId,
            status: { not: 'VOID' },
            structure: {
              OR: [{ termId: { in: [...periodOfTerm.keys()] } }, { termId: null, academicSessionId: { in: [...firstTermOfSession.keys()] } }],
            },
          },
          select: {
            id: true,
            studentId: true,
            enrollmentId: true,
            totalAmount: true,
            adjustmentsTotal: true,
            amountPaid: true,
            balance: true,
            dueDate: true,
            structure: { select: { termId: true, academicSessionId: true, name: true, pocket: { select: { id: true, name: true } } } },
          },
        })
      : [];
    const termOf = (i: (typeof invoices)[number]) =>
      i.structure?.termId ? periodOfTerm.get(i.structure.termId) : i.structure?.academicSessionId ? firstTermOfSession.get(i.structure.academicSessionId) : undefined;

    const termStats = terms.map((t) => {
      const list = invoices.filter((i) => termOf(i) === t.id);
      const billed = sum(list.map((i) => money(dec(i.totalAmount).plus(dec(i.adjustmentsTotal)))));
      const collected = sum(list.map((i) => money(i.amountPaid)));
      return {
        id: t.id,
        label: `${t.name} ${t.sessionName}`,
        short: `${shortTerm(t.number)} ${t.sessionName.replace(/^\d{2}(\d{2})\s*\/\s*\d{2}(\d{2})$/, '$1/$2')}`,
        number: t.number,
        sessionName: t.sessionName,
        startDate: t.startDate,
        endDate: t.endDate,
        termIds: t.termIds,
        isCurrent: t.id === current?.id,
        billed,
        collected,
        outstanding: Math.max(0, billed - collected),
        students: new Set(list.map((i) => i.studentId)).size,
        rate: billed ? collected / billed : 0,
        upcoming: t.startDate > now,
      };
    })
      // A term that hasn't started and has billed nothing would read as a revenue crash.
      .filter((t) => !t.upcoming || t.billed > 0)
      .map(({ upcoming: _u, ...t }) => t);
    const cur = termStats.find((t) => t.isCurrent) ?? termStats[termStats.length - 1] ?? null;
    const curIdx = cur ? termStats.indexOf(cur) : -1;
    const prev = curIdx > 0 ? termStats[curIdx - 1] : null;
    const lastYear = cur ? termStats.find((t) => t.number === cur.number && t.sessionName !== cur.sessionName) ?? null : null;

    // ---- current term breakdowns
    const curInvoices = cur ? invoices.filter((i) => termOf(i) === cur.id) : [];
    const enrollments = await this.prisma.enrollment.findMany({
      where: { id: { in: curInvoices.map((i) => i.enrollmentId).filter((x): x is string => !!x) } },
      select: { id: true, classLevel: true, classArm: { select: { classLevel: { select: { id: true, name: true, level: true, type: true } } } } },
    });
    const enr = new Map(enrollments.map((e) => [e.id, e]));
    const classMap = new Map<string, { name: string; order: string; billed: number; collected: number; students: number }>();
    const feeMap = new Map<string, { name: string; billed: number; collected: number }>();
    for (const i of curInvoices) {
      const e = i.enrollmentId ? enr.get(i.enrollmentId) : undefined;
      const lvl = e?.classArm?.classLevel;
      const key = lvl?.id ?? e?.classLevel ?? 'none';
      const billed = money(dec(i.totalAmount).plus(dec(i.adjustmentsTotal)));
      const c = classMap.get(key) ?? { name: lvl?.name ?? e?.classLevel ?? 'Unassigned', order: lvl ? `${lvl.type}-${String(lvl.level).padStart(3, '0')}` : 'zzz', billed: 0, collected: 0, students: 0 };
      c.billed += billed;
      c.collected += money(i.amountPaid);
      c.students += 1;
      classMap.set(key, c);
      const fk = i.structure?.pocket?.id ?? i.structure?.name ?? 'Other';
      const f = feeMap.get(fk) ?? { name: i.structure?.pocket?.name ?? i.structure?.name ?? 'Other', billed: 0, collected: 0 };
      f.billed += billed;
      f.collected += money(i.amountPaid);
      feeMap.set(fk, f);
    }

    // ---- cash in: confirmed payments by month (12 months) and by channel (this term)
    const since = new Date(now.getFullYear(), now.getMonth() - 11, 1);
    const payments = await this.prisma.payment.findMany({
      where: { schoolId, status: { in: ['CONFIRMED', 'SETTLED'] }, paidAt: { gte: since } },
      select: { amount: true, paidAt: true, channel: true },
    });
    const months: Array<{ month: string; label: string; amount: number }> = [];
    for (let k = 11; k >= 0; k--) {
      const d = new Date(now.getFullYear(), now.getMonth() - k, 15);
      months.push({ month: lagosMonth(d), label: new Intl.DateTimeFormat('en-NG', { month: 'short' }).format(d), amount: 0 });
    }
    const monthIdx = new Map(months.map((m, i) => [m.month, i]));
    const channels = new Map<string, number>();
    for (const p of payments) {
      const idx = monthIdx.get(lagosMonth(p.paidAt));
      if (idx !== undefined) months[idx].amount += Number(p.amount);
      if (current && p.paidAt >= current.startDate) channels.set(p.channel, (channels.get(p.channel) ?? 0) + Number(p.amount));
    }

    // ---- who owes: ageing of every open bill, and the biggest balances
    const open = await this.prisma.invoice.findMany({
      where: { schoolId, status: { in: ['ISSUED', 'PARTIALLY_PAID'] }, balance: { gt: 0 } },
      select: { studentId: true, balance: true, dueDate: true },
    });
    const aging = [
      { key: 'notDue', label: 'Not due yet', amount: 0, count: 0 },
      { key: 'd30', label: '1–30 days late', amount: 0, count: 0 },
      { key: 'd60', label: '31–60 days', amount: 0, count: 0 },
      { key: 'd90', label: '61–90 days', amount: 0, count: 0 },
      { key: 'd90p', label: 'Over 90 days', amount: 0, count: 0 },
    ];
    const owedBy = new Map<string, { balance: number; oldest: Date }>();
    for (const i of open) {
      const late = Math.floor((now.getTime() - i.dueDate.getTime()) / DAY);
      const b = late <= 0 ? 0 : late <= 30 ? 1 : late <= 60 ? 2 : late <= 90 ? 3 : 4;
      aging[b].amount += Number(i.balance);
      aging[b].count += 1;
      const o = owedBy.get(i.studentId) ?? { balance: 0, oldest: i.dueDate };
      o.balance += Number(i.balance);
      if (i.dueDate < o.oldest) o.oldest = i.dueDate;
      owedBy.set(i.studentId, o);
    }
    const topIds = [...owedBy.entries()].sort((a, b) => b[1].balance - a[1].balance).slice(0, 8);
    const topStudents = await this.prisma.student.findMany({
      where: { id: { in: topIds.map(([id]) => id) } },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        profileImage: true,
        enrollments: {
          where: { schoolId, isActive: true },
          take: 1,
          select: { classLevel: true, classArm: { select: { name: true, classLevel: { select: { name: true } } } } },
        },
      },
    });
    const sById = new Map(topStudents.map((s) => [s.id, s]));

    return {
      generatedAt: now,
      current: cur
        ? {
            ...cur,
            vsPrevious: prev ? { label: prev.label, billed: change(cur.billed, prev.billed), collected: change(cur.collected, prev.collected), students: change(cur.students, prev.students) } : null,
            vsLastYear: lastYear
              ? { label: lastYear.label, billed: change(cur.billed, lastYear.billed), collected: change(cur.collected, lastYear.collected), students: change(cur.students, lastYear.students) }
              : null,
            perStudent: cur.students ? cur.billed / cur.students : 0,
          }
        : null,
      terms: termStats,
      months,
      channels: [...channels.entries()].map(([channel, amount]) => ({ channel, amount })).sort((a, b) => b.amount - a.amount),
      classes: [...classMap.values()].sort((a, b) => a.order.localeCompare(b.order)).map(({ order: _o, ...c }) => ({ ...c, rate: c.billed ? c.collected / c.billed : 0 })),
      fees: [...feeMap.values()].sort((a, b) => b.billed - a.billed).map((f) => ({ ...f, rate: f.billed ? f.collected / f.billed : 0 })),
      owed: {
        total: sum(open.map((i) => Number(i.balance))),
        students: owedBy.size,
        aging,
        top: topIds.map(([id, o]) => {
          const s = sById.get(id);
          const e = s?.enrollments[0];
          return {
            studentId: id,
            name: s ? `${s.firstName} ${s.lastName}`.trim() : 'Unknown',
            profileImage: s?.profileImage ?? null,
            className: e?.classArm ? `${e.classArm.classLevel.name} ${e.classArm.name}`.trim() : (e?.classLevel ?? ''),
            balance: o.balance,
            daysLate: Math.max(0, Math.floor((now.getTime() - o.oldest.getTime()) / DAY)),
          };
        }),
      },
    };
  }
}

function sum(xs: number[]) {
  return xs.reduce((a, b) => a + b, 0);
}

/** Relative change, or null when there's nothing to compare against. */
function change(now: number, before: number) {
  return before > 0 ? (now - before) / before : null;
}

function shortTerm(n: number) {
  return n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`;
}

function prettyTitle(role: string) {
  return role.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}
