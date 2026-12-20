import { BudBundleService } from '../bud/bud-bundle.service';
import { BursaryNotifierService } from './bursary-notifier.service';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { FeePocket, FeePocketStatus, FeeRecurrence, FeeTargetScope, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { FeeStructuresService } from './fee-structures.service';
import { FinanceAuditService } from './finance-audit.service';
import { CreatePocketDto, PocketRosterQueryDto, RemindPocketDto, UpsertPocketDto } from './dto/bursary.dto';
import { D, dec, money, sectionsRun } from './bursary.util';

/** A fee plan's live definition, stored as JSON on FeePocket.setup. */
export interface PocketSetup {
  targets: Array<{ scope: string; scopeId: string | null }>;
  lines: Array<{ categoryId: string; amount: number; isOptional: boolean; rates?: Record<string, number> }>;
  dueDate?: string | null;
}

export interface Period {
  termId: string | null;
  academicSessionId: string;
  label: string;
  start: Date;
  /** The section whose calendar this is; null for a calendar shared by every section. */
  schoolType: string | null;
  termName: string | null;
  sessionName: string;
}

type SessionWithTerms = {
  id: string;
  name: string;
  status: string;
  schoolType: string | null;
  startDate: Date;
  terms: Array<{ id: string; name: string; status: string; startDate: Date; endDate: Date }>;
};
type LevelRef = { id: string; type: string; classArms: Array<{ id: string }> };
type CycleRef = { id: string; termId: string | null; academicSessionId: string | null; schoolType: string | null };

const SECTION_NAME: Record<string, string> = { PRIMARY: 'Primary', SECONDARY: 'Secondary', TERTIARY: 'Tertiary' };
export const sectionName = (t: string | null | undefined) => (t ? (SECTION_NAME[t] ?? t.charAt(0) + t.slice(1).toLowerCase()) : '');

type RosterStatus = 'PAID' | 'PARTIAL' | 'UNPAID';

const DAY = 86_400_000;

/**
 * Fee plans: standing fees ("School fees", "Bus") that bill every term or session, or once.
 *
 * The fee plan's `setup` is the live definition. Each billing period becomes a cycle: a locked
 * FeeStructure snapshot published through FeeStructuresService, so invoices, receipts and the ledger
 * work exactly as for any structure, and editing a fee plan never rewrites a bill already issued.
 * Per-class pricing is expanded into structure lines with `appliesTo`.
 */
@Injectable()
export class FeePocketsService {
  private readonly logger = new Logger(FeePocketsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly structures: FeeStructuresService,
    private readonly audit: FinanceAuditService,
    private readonly notifier: BursaryNotifierService,
    private readonly budBundle: BudBundleService,
  ) {}

  // ------------------------------------------------------------------ queries

  async list(schoolId: string) {
    // One parallel round: plans with their cycle ids, the school's sessions and terms (names and the
    // current period come from these), and money totals for every plan's cycles.
    const [pockets, sessions, stats, sections] = await Promise.all([
      this.prisma.feePocket.findMany({
        where: { schoolId },
        orderBy: [{ status: 'asc' }, { createdAt: 'asc' }],
        include: {
          cycles: { where: { status: { not: 'DRAFT' } }, orderBy: { createdAt: 'desc' }, select: { id: true, termId: true, academicSessionId: true, schoolType: true } },
        },
      }),
      this.schoolSessions(schoolId),
      this.cycleStats({ schoolId, pocketId: { not: null }, status: { not: 'DRAFT' } }),
      this.sectionContext(schoolId),
    ]);
    const named = this.namer(sessions);

    return pockets.map((p) => {
      const setup = p.setup as unknown as PocketSetup;
      const groups = this.groupCycles(p.cycles.map(named), stats);
      const latest = groups[0];
      const now = this.nowFor(p.recurrence, setup, sessions, sections);
      return {
        ...this.base(p),
        lineCount: setup.lines.length,
        priceRange: this.priceRange(setup),
        cycleCount: groups.length,
        current: latest ? { cycleId: latest.id, label: latest.label, ...this.pickStats(latest) } : null,
        pending: this.pendingPeriod(p, p.cycles.map(named), now),
      };
    });
  }

  async get(schoolId: string, id: string) {
    const [p, sessions, stats, sections] = await Promise.all([
      this.prisma.feePocket.findFirst({
        where: { id, schoolId },
        include: {
          cycles: {
            where: { status: { not: 'DRAFT' } },
            orderBy: { createdAt: 'desc' },
            select: { id: true, termId: true, academicSessionId: true, schoolType: true, publishedAt: true },
          },
        },
      }),
      this.schoolSessions(schoolId),
      this.cycleStats({ schoolId, pocketId: id, status: { not: 'DRAFT' } }),
      this.sectionContext(schoolId),
    ]);
    if (!p) throw new NotFoundException('Fee plan not found');
    const setup = p.setup as unknown as PocketSetup;
    const now = this.nowFor(p.recurrence, setup, sessions, sections);
    const named = this.namer(sessions);
    const [items, levels] = await Promise.all([
      this.prisma.feeCategory.findMany({ where: { schoolId, id: { in: setup.lines.map((l) => l.categoryId) } }, select: { id: true, name: true } }),
      this.prisma.classLevel.findMany({
        where: { schoolId, id: { in: setup.lines.flatMap((l) => Object.keys(l.rates ?? {})) } },
        select: { id: true, name: true },
        // Same order as the school lists its classes: by section, then year.
        orderBy: [{ type: 'asc' }, { level: 'asc' }],
      }),
    ]);
    const itemName = new Map(items.map((i) => [i.id, i.name]));
    const levelName = new Map(levels.map((l) => [l.id, l.name]));
    const levelOrder = levels.map((l) => l.id);
    return {
      ...this.base(p),
      dueDate: setup.dueDate ?? null,
      priceRange: this.priceRange(setup),
      targets: setup.targets,
      lines: setup.lines.map((l) => ({
        ...l,
        name: itemName.get(l.categoryId) ?? 'Fee',
        rates: l.rates
          ? Object.entries(l.rates)
              .map(([classLevelId, amount]) => ({ classLevelId, name: levelName.get(classLevelId) ?? 'Class', amount }))
              .sort((a, b) => levelOrder.indexOf(a.classLevelId) - levelOrder.indexOf(b.classLevelId))
          : [],
      })),
      cycles: this.groupCycles(p.cycles.map(named), stats).map((g) => ({ id: g.id, label: g.label, publishedAt: g.publishedAt, ...this.pickStats(g) })),
      pending: this.pendingPeriod(p, p.cycles.map(named), now),
      // Sections this plan covers whose calendar has no current term yet: they bill once it starts.
      waiting: p.recurrence === 'ONE_OFF' || p.status !== 'ACTIVE' ? [] : now.waiting.map(sectionName),
    };
  }

  /**
   * Who has paid and who hasn't, for one cycle (latest by default). Class tiles are computed over the
   * whole cycle so they stay put while filtering; status counts follow the class filter.
   */
  async roster(schoolId: string, id: string, q: PocketRosterQueryDto) {
    const [pocket, cycles] = await Promise.all([
      this.prisma.feePocket.findFirst({ where: { id, schoolId }, select: { id: true } }),
      this.prisma.feeStructure.findMany({
        where: { pocketId: id, schoolId, status: { not: 'DRAFT' } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, termId: true, academicSessionId: true, schoolType: true, publishedAt: true, term: { select: { name: true } }, academicSession: { select: { name: true } } },
      }),
    ]);
    if (!pocket) throw new NotFoundException('Fee plan not found');
    // A term's bill runs (one per section) show as one: same term, every section in it.
    const groups = this.groupCycles(cycles, new Map());
    const cycle = q.cycleId ? groups.find((g) => g.ids.includes(q.cycleId!)) : groups[0];
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 40;
    const empty = {
      cycle: null as null | { id: string; label: string },
      cycles: groups.map((g) => ({ id: g.id, label: g.label })),
      totals: { students: 0, expected: 0, collected: 0, outstanding: 0 },
      statusCounts: { ALL: 0, PAID: 0, PARTIAL: 0, UNPAID: 0, OVERDUE: 0 },
      classes: [] as Array<{ classLevelId: string | null; name: string; section: string | null; students: number; paid: number; expected: number; collected: number }>,
      rows: [] as unknown[],
      page,
      pageSize,
      total: 0,
    };
    if (!cycle) return empty;

    const invoices = await this.prisma.invoice.findMany({
      where: { structureId: { in: cycle.ids }, status: { not: 'VOID' } },
      select: {
        id: true,
        number: true,
        studentId: true,
        enrollmentId: true,
        totalAmount: true,
        adjustmentsTotal: true,
        amountPaid: true,
        balance: true,
        dueDate: true,
        updatedAt: true,
        student: { select: { firstName: true, lastName: true, publicId: true, profileImage: true } },
      },
    });
    const enrollments = await this.prisma.enrollment.findMany({
      where: { id: { in: invoices.map((i) => i.enrollmentId).filter((x): x is string => !!x) } },
      select: { id: true, classLevel: true, classArm: { select: { name: true, classLevel: { select: { id: true, name: true, type: true } } } } },
    });
    const enr = new Map(enrollments.map((e) => [e.id, e]));
    const now = Date.now();

    const all = invoices.map((i) => {
      const e = i.enrollmentId ? enr.get(i.enrollmentId) : undefined;
      const billed = money(dec(i.totalAmount).plus(dec(i.adjustmentsTotal)));
      const paid = money(i.amountPaid);
      const balance = money(i.balance);
      const status: RosterStatus = balance <= 0 ? 'PAID' : paid > 0 ? 'PARTIAL' : 'UNPAID';
      return {
        invoiceId: i.id,
        invoiceNumber: i.number,
        studentId: i.studentId,
        name: `${i.student.firstName} ${i.student.lastName}`.trim(),
        publicId: i.student.publicId,
        profileImage: i.student.profileImage,
        classLevelId: e?.classArm?.classLevel.id ?? null,
        className: e?.classArm ? `${e.classArm.classLevel.name} ${e.classArm.name}`.trim() : (e?.classLevel ?? 'Unassigned'),
        levelName: e?.classArm?.classLevel.name ?? e?.classLevel ?? 'Unassigned',
        section: e?.classArm?.classLevel.type ?? null,
        billed,
        paid,
        balance,
        status,
        overdue: balance > 0 && i.dueDate.getTime() < now,
        dueDate: i.dueDate,
        updatedAt: i.updatedAt,
      };
    });

    // Class tiles over the whole cycle
    const classMap = new Map<string, { classLevelId: string | null; name: string; section: string | null; students: number; paid: number; expected: number; collected: number }>();
    for (const r of all) {
      const key = r.classLevelId ?? 'none';
      const c = classMap.get(key) ?? { classLevelId: r.classLevelId, name: r.levelName, section: r.section, students: 0, paid: 0, expected: 0, collected: 0 };
      c.students += 1;
      if (r.status === 'PAID') c.paid += 1;
      c.expected += r.billed;
      c.collected += r.paid;
      classMap.set(key, c);
    }

    const inClass = q.classLevelId ? all.filter((r) => (q.classLevelId === 'none' ? !r.classLevelId : r.classLevelId === q.classLevelId)) : all;
    const statusCounts = {
      ALL: inClass.length,
      PAID: inClass.filter((r) => r.status === 'PAID').length,
      PARTIAL: inClass.filter((r) => r.status === 'PARTIAL').length,
      UNPAID: inClass.filter((r) => r.status === 'UNPAID').length,
      OVERDUE: inClass.filter((r) => r.overdue).length,
    };

    let rows = inClass;
    const status = q.status ?? 'ALL';
    if (status === 'OVERDUE') rows = rows.filter((r) => r.overdue);
    else if (status !== 'ALL') rows = rows.filter((r) => r.status === status);
    if (q.q?.trim()) {
      const needle = q.q.trim().toLowerCase();
      rows = rows.filter((r) => r.name.toLowerCase().includes(needle) || r.invoiceNumber.toLowerCase().includes(needle) || (r.publicId ?? '').toLowerCase().includes(needle));
    }
    const rank = (r: (typeof all)[number]) => (r.overdue ? 0 : r.status === 'UNPAID' ? 1 : r.status === 'PARTIAL' ? 2 : 3);
    const sort = q.sort ?? 'status';
    rows = [...rows].sort((a, b) =>
      sort === 'name'
        ? a.name.localeCompare(b.name)
        : sort === 'balance'
          ? b.balance - a.balance || a.name.localeCompare(b.name)
          : sort === 'paid'
            ? rank(b) - rank(a) || a.name.localeCompare(b.name)
            : rank(a) - rank(b) || a.name.localeCompare(b.name),
    );

    return {
      cycle: { id: cycle.id, label: cycle.label },
      cycles: empty.cycles,
      totals: {
        students: all.length,
        expected: money(all.reduce((a, r) => a + r.billed, 0)),
        collected: money(all.reduce((a, r) => a + r.paid, 0)),
        outstanding: money(all.reduce((a, r) => a + Math.max(r.balance, 0), 0)),
      },
      statusCounts,
      classes: [...classMap.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
      rows: rows.slice((page - 1) * pageSize, page * pageSize),
      page,
      pageSize,
      total: rows.length,
    };
  }

  // ------------------------------------------------------------------ mutations

  async create(schoolId: string, userId: string, dto: CreatePocketDto) {
    const setup = await this.buildSetup(schoolId, dto);
    const pocket = await this.prisma.feePocket.create({
      data: {
        schoolId,
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        template: dto.template ?? null,
        recurrence: dto.recurrence,
        autoBill: dto.autoBill ?? dto.recurrence !== 'ONE_OFF',
        includesBud: !!dto.includesBud,
        dueOffsetDays: dto.dueOffsetDays ?? 14,
        setup: setup as unknown as Prisma.InputJsonValue,
        createdById: userId,
      },
    });
    await this.audit.log({ schoolId, actorUserId: userId, action: 'POCKET_CREATED', entityType: 'FeePocket', entityId: pocket.id, after: { name: pocket.name, recurrence: pocket.recurrence } });

    let issued: Awaited<ReturnType<FeePocketsService['bill']>> | null = null;
    let notBilledReason: string | null = null;
    if (dto.startNow !== false) {
      try {
        issued = await this.bill(schoolId, userId, pocket.id);
      } catch (err) {
        // No active term/session yet: the fee plan stands and bills when one starts.
        if (!(err instanceof BadRequestException)) throw err;
        notBilledReason = err.message;
      }
    }
    return { pocket: await this.get(schoolId, pocket.id), issued, notBilledReason };
  }

  // Edits (and price changes) live in FeePricesService.apply.

  async setStatus(schoolId: string, userId: string, id: string, status: FeePocketStatus) {
    await this.findOrThrow(schoolId, id);
    await this.prisma.feePocket.update({ where: { id }, data: { status } });
    await this.audit.log({ schoolId, actorUserId: userId, action: `POCKET_${status}`, entityType: 'FeePocket', entityId: id });
    return this.get(schoolId, id);
  }

  /**
   * Bill the current period: create its cycle from the setup and publish it, or — if the cycle exists —
   * bill students who joined since. Idempotent (one invoice per student per cycle).
   */
  async bill(schoolId: string, userId: string, id: string) {
    let pocket = await this.findOrThrow(schoolId, id);
    if (pocket.status === 'ARCHIVED') throw new ConflictException('This fee plan is archived.');

    if (pocket.recurrence === 'ONE_OFF') {
      const existing = await this.prisma.feeStructure.findFirst({ where: { pocketId: id }, orderBy: { createdAt: 'desc' } });
      if (existing) return this.billCycle(schoolId, userId, existing);
      const period = await this.currentPeriod(schoolId, 'ONE_OFF');
      if (!period) throw new BadRequestException('There is no active term yet. Start a term under Sessions, then bill this fee plan.');
      return this.createCycle(schoolId, userId, pocket, { ...period, schoolType: null });
    }

    // Recurring: each section the plan covers bills on its own calendar, as soon as its term (or
    // session) is running, without waiting for the other sections.
    const [sessions, sections, cycles] = await Promise.all([
      this.schoolSessions(schoolId),
      this.sectionContext(schoolId),
      this.prisma.feeStructure.findMany({
        where: { pocketId: id },
        orderBy: { createdAt: 'desc' },
        select: { id: true, status: true, termId: true, academicSessionId: true, schoolType: true },
      }),
    ]);
    const now = this.nowFor(pocket.recurrence, pocket.setup as unknown as PocketSetup, sessions, sections);
    if (!now.periods.length) {
      throw new BadRequestException(
        pocket.recurrence === 'PER_SESSION'
          ? 'There is no active session yet. Set one up under Sessions, then bill this fee plan.'
          : 'There is no active term yet. Start a term under Sessions, then bill this fee plan.',
      );
    }
    const named = this.namer(sessions);
    const total = { cycleId: '', matched: 0, created: 0, skipped: 0, failed: 0, notPriced: 0, newCycle: false };
    for (const period of now.periods) {
      const cycle = cycles.map(named).find((c) => this.covers(c, period));
      let r: Awaited<ReturnType<FeePocketsService['billCycle']>>;
      if (cycle) r = await this.billCycle(schoolId, userId, cycle);
      else {
        r = await this.createCycle(schoolId, userId, pocket, period);
        // A scheduled price change may have been promoted: later sections bill with it too.
        pocket = await this.findOrThrow(schoolId, id);
      }
      total.cycleId ||= r.cycleId;
      for (const k of ['matched', 'created', 'skipped', 'failed', 'notPriced'] as const) total[k] += Number((r as Record<string, unknown>)[k] ?? 0);
      total.newCycle ||= r.newCycle;
    }
    return total;
  }

  /** Publish a draft run, or bill students who joined since. */
  private async billCycle(schoolId: string, userId: string, cycle: { id: string; status: string }) {
    const r = cycle.status === 'DRAFT' ? (await this.structures.publish(schoolId, userId, cycle.id)).issued : await this.structures.syncInvoices(schoolId, userId, cycle.id);
    return { cycleId: cycle.id, ...(r ?? { matched: 0, created: 0, skipped: 0, failed: 0, notPriced: 0 }), newCycle: false };
  }

  private async createCycle(schoolId: string, userId: string, pocket: FeePocket, period: Period) {
    const setup = await this.promoteScheduledPrices(pocket, period);
    const dueDate = this.dueDate(pocket, setup, period);
    const created = await this.prisma.feeStructure.create({
      data: {
        schoolId,
        pocketId: pocket.id,
        name: pocket.name,
        description: pocket.description,
        academicSessionId: period.academicSessionId,
        termId: period.termId,
        schoolType: period.schoolType,
        createdById: userId,
        lines: { create: this.expandLines(setup).map((l, i) => ({ ...l, dueDate, sortOrder: i })) },
        targets: { create: setup.targets.map((t) => ({ scope: t.scope as FeeTargetScope, scopeId: t.scopeId })) },
      },
    });
    const published = await this.structures.publish(schoolId, userId, created.id);
    return { cycleId: created.id, ...(published.issued ?? { matched: 0, created: 0, skipped: 0, failed: 0, notPriced: 0 }), newCycle: true };
  }

  /**
   * New prices scheduled "from next session" take over when the plan first bills a session that
   * starts after the one they were scheduled in. Returns the setup to bill with.
   */
  private async promoteScheduledPrices(pocket: FeePocket, period: Period): Promise<PocketSetup> {
    const current = pocket.setup as unknown as PocketSetup;
    const session = await this.prisma.academicSession.findUnique({ where: { id: period.academicSessionId }, select: { endDate: true } });
    if (!session) return current;
    const due = await this.prisma.feePriceChange.findFirst({
      where: { pocketId: pocket.id, status: 'SCHEDULED', afterSessionEnd: { lt: session.endDate } },
      orderBy: { createdAt: 'desc' },
    });
    if (!due) return current;
    const next = due.after as unknown as PocketSetup;
    await this.prisma.$transaction([
      this.prisma.feePocket.update({ where: { id: pocket.id }, data: { setup: next as unknown as Prisma.InputJsonValue } }),
      this.prisma.feePriceChange.update({ where: { id: due.id }, data: { status: 'APPLIED', appliedAt: new Date() } }),
      // Older schedules for the same session are superseded by the newest one.
      this.prisma.feePriceChange.updateMany({
        where: { pocketId: pocket.id, status: 'SCHEDULED', id: { not: due.id }, afterSessionEnd: { lt: session.endDate } },
        data: { status: 'CANCELLED' },
      }),
    ]);
    await this.audit.log({ schoolId: pocket.schoolId, actorUserId: null, action: 'POCKET_PRICES_SCHEDULED_APPLIED', entityType: 'FeePocket', entityId: pocket.id, after: { priceChangeId: due.id } });
    return next;
  }

  /** Students the plan's latest bill should reach but doesn't yet (see FeeStructuresService.unbilled). */
  async unbilled(schoolId: string, id: string) {
    const group = await this.latestGroup(schoolId, id);
    if (!group) return { count: 0, notPriced: 0, classes: [] as Array<{ name: string; count: number }>, sample: [] as string[] };
    const parts = await Promise.all(group.ids.map((cid) => this.structures.unbilled(schoolId, cid)));
    const classes = new Map<string, number>();
    for (const p of parts) for (const c of p.classes) classes.set(c.name, (classes.get(c.name) ?? 0) + c.count);
    return {
      count: parts.reduce((a, p) => a + p.count, 0),
      notPriced: parts.reduce((a, p) => a + p.notPriced, 0),
      classes: [...classes.entries()].map(([name, count]) => ({ name, count })),
      sample: parts.flatMap((p) => p.sample).slice(0, 3),
    };
  }

  /** The latest term's bill runs (one per section), newest first. */
  async latestGroup(schoolId: string, pocketId: string) {
    const [cycles, sessions] = await Promise.all([
      this.prisma.feeStructure.findMany({
        where: { pocketId, schoolId, status: { not: 'DRAFT' } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, termId: true, academicSessionId: true, schoolType: true, publishedAt: true },
      }),
      this.schoolSessions(schoolId),
    ]);
    return this.groupCycles(cycles.map(this.namer(sessions)), new Map())[0] ?? null;
  }

  /** "Remind unpaid now": message everyone who still owes on the fee plan's current bill. */
  async remindUnpaid(schoolId: string, userId: string, id: string, dto: RemindPocketDto) {
    const pocket = await this.findOrThrow(schoolId, id);
    const recent = await this.prisma.financeAuditLog.findFirst({
      where: { schoolId, action: 'POCKET_REMINDED', entityId: id, createdAt: { gte: new Date(Date.now() - 30 * 60_000) } },
      select: { createdAt: true },
    });
    if (recent) throw new ConflictException('A reminder for this fee plan went out in the last 30 minutes. Give families a moment before sending another.');

    const cycle = await this.latestGroup(schoolId, id);
    if (!cycle) throw new BadRequestException('This fee plan has not billed anyone yet.');
    const now = new Date();
    const who = dto.who ?? 'OWING';
    const invoices = await this.prisma.invoice.findMany({
      where: {
        structureId: { in: cycle.ids },
        status: { in: ['ISSUED', 'PARTIALLY_PAID'] },
        balance: { gt: 0 },
        ...(who === 'OVERDUE' ? { dueDate: { lt: now } } : {}),
        ...(who === 'UNPAID' ? { amountPaid: { lte: 0 } } : {}),
        ...(who === 'PARTIAL' ? { amountPaid: { gt: 0 } } : {}),
      },
      select: { studentId: true, title: true, balance: true, dueDate: true },
    });
    if (!invoices.length) return { students: 0, reached: 0 };
    const reached = await this.notifier.remindNow(
      schoolId,
      invoices.map((i) => ({ schoolId, studentId: i.studentId, title: i.title, balance: Number(i.balance), dueDate: i.dueDate, pocketId: pocket.id })),
      dto.message?.trim() || null,
    );
    await this.audit.log({
      schoolId,
      actorUserId: userId,
      action: 'POCKET_REMINDED',
      entityType: 'FeePocket',
      entityId: id,
      after: { who, students: invoices.length, reached, message: dto.message?.trim() || null },
    });
    return { students: invoices.length, reached };
  }

  /** Daily 07:00 Lagos: bill each new term/session, and anyone who enrolled late. */
  @Cron('0 7 * * *', { timeZone: 'Africa/Lagos' })
  async autoBill() {
    const pockets = await this.prisma.feePocket.findMany({
      // Every plan auto-bills: fee collection is open to Free schools too.
      where: { status: 'ACTIVE', autoBill: true, recurrence: { not: 'ONE_OFF' } },
      select: { id: true, schoolId: true, createdById: true, name: true },
    });
    const bySchool = new Map<string, Array<{ pocketId: string; name: string; created: number; newCycle: boolean }>>();
    for (const p of pockets) {
      try {
        const r = await this.bill(p.schoolId, p.createdById ?? 'system', p.id);
        if (r.created) {
          this.logger.log(`Auto-billed ${r.created} for fee plan "${p.name}" (${p.id})`);
          const list = bySchool.get(p.schoolId) ?? [];
          list.push({ pocketId: p.id, name: p.name, created: r.created, newCycle: r.newCycle });
          bySchool.set(p.schoolId, list);
        }
      } catch (err) {
        // No active term is normal between terms.
        if (!(err instanceof BadRequestException)) this.logger.error(`Auto-bill failed for fee plan ${p.id}: ${(err as Error).message}`);
      }
    }
    for (const [schoolId, billed] of bySchool) await this.notifier.autoBillSummary(schoolId, billed);
  }

  // ------------------------------------------------------------------ internals

  async findOrThrow(schoolId: string, id: string) {
    const p = await this.prisma.feePocket.findFirst({ where: { id, schoolId } });
    if (!p) throw new NotFoundException('Fee plan not found');
    return p;
  }

  private base(p: FeePocket) {
    return {
      id: p.id,
      name: p.name,
      description: p.description,
      template: p.template,
      recurrence: p.recurrence,
      status: p.status,
      autoBill: p.autoBill,
      includesBud: p.includesBud,
      dueOffsetDays: p.dueOffsetDays,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  }

  /** Validate and normalise the setup: items resolved (created from names), targets and class rates checked. */
  async buildSetup(schoolId: string, dto: UpsertPocketDto): Promise<PocketSetup> {
    if (dto.recurrence === 'ONE_OFF' && !dto.dueDate) throw new BadRequestException('Set a due date for a one-off fee.');
    if (dto.includesBud) {
      if (dto.recurrence !== 'PER_TERM') throw new BadRequestException('The Bud AI plan goes on a fee plan billed every term.');
      if (!(await this.budBundle.canBuy(schoolId))) {
        throw new BadRequestException('Adding the Bud AI plan to fees comes with a Core or Pro plan. Choose one in Plan & billing first.');
      }
    }
    const lines = dto.lines.map((l) => ({ ...l }));
    await this.structures.resolveLineItems(schoolId, { lines });
    const catIds = [...new Set(lines.map((l) => l.categoryId!).filter(Boolean))];
    const cats = await this.prisma.feeCategory.findMany({ where: { schoolId, id: { in: catIds } }, select: { systemKey: true } });
    if (cats.length !== catIds.length) throw new BadRequestException('One or more fee items do not belong to this school.');
    if (cats.some((c) => c.systemKey)) {
      throw new BadRequestException('The Schoolbud line is added for you. Switch it on in Bursary settings instead of adding it to a plan.');
    }
    const targets = await this.structures.validateTargets(schoolId, dto.targets);

    const levelIds = [...new Set(lines.flatMap((l) => Object.keys(l.rates ?? {})))];
    if (levelIds.length) {
      const found = await this.prisma.classLevel.count({ where: { schoolId, id: { in: levelIds } } });
      if (found !== levelIds.length) throw new BadRequestException('A class in the pricing does not belong to this school.');
    }
    const clean = lines.map((l) => {
      const rates = Object.fromEntries(
        Object.entries(l.rates ?? {})
          .map(([k, v]) => [k, Number(v)] as const)
          .filter(([, v]) => Number.isFinite(v) && v >= 0 && v <= 100_000_000),
      );
      const hasRates = Object.values(rates).some((v) => v > 0);
      if (!hasRates && !(l.amount > 0)) throw new BadRequestException('Every item needs an amount.');
      return { categoryId: l.categoryId!, amount: Number(l.amount), isOptional: !!l.isOptional, ...(hasRates ? { rates } : {}) };
    });
    return { targets: targets.map((t) => ({ scope: t.scope, scopeId: t.scopeId })), lines: clean, dueDate: dto.dueDate ?? null };
  }

  /** Setup lines → structure lines; per-class rates become one line per price band. */
  expandLines(setup: PocketSetup) {
    const out: Array<{ categoryId: string; amount: Prisma.Decimal; isOptional: boolean; appliesTo: Prisma.InputJsonValue | typeof Prisma.DbNull }> = [];
    for (const l of setup.lines) {
      const rates = Object.entries(l.rates ?? {}).filter(([, v]) => v > 0);
      if (!rates.length) {
        if (l.amount > 0) out.push({ categoryId: l.categoryId, amount: new D(l.amount), isOptional: l.isOptional, appliesTo: Prisma.DbNull });
        continue;
      }
      const bands = new Map<number, string[]>();
      for (const [levelId, amt] of rates) bands.set(amt, [...(bands.get(amt) ?? []), levelId]);
      for (const [amt, levelIds] of bands) out.push({ categoryId: l.categoryId, amount: new D(amt), isOptional: l.isOptional, appliesTo: { levelIds } });
      if (l.amount > 0) {
        out.push({ categoryId: l.categoryId, amount: new D(l.amount), isOptional: l.isOptional, appliesTo: { exceptLevelIds: rates.map(([id]) => id) } });
      }
    }
    if (!out.length) throw new BadRequestException('This fee plan has no amounts to bill.');
    return out;
  }

  priceRange(setup: PocketSetup) {
    const levels = new Set(setup.lines.flatMap((l) => Object.keys(l.rates ?? {})));
    const totalFor = (lvl: string | null) =>
      setup.lines.filter((l) => !l.isOptional).reduce((a, l) => a + (lvl && l.rates?.[lvl] ? l.rates[lvl] : l.amount), 0);
    const totals = [...levels].map((lvl) => totalFor(lvl));
    // Priced by class: the range is over the priced classes (the builder prices every class it reaches).
    if (!levels.size) totals.push(totalFor(null));
    const optional = setup.lines.filter((l) => l.isOptional).reduce((a, l) => a + Math.max(l.amount, ...Object.values(l.rates ?? {}), 0), 0);
    return { min: totals.length ? Math.min(...totals) : 0, max: totals.length ? Math.max(...totals) : 0, optional };
  }

  private dueDate(pocket: FeePocket, setup: PocketSetup, period: Period) {
    const today = new Date(new Date().toDateString());
    if (pocket.recurrence === 'ONE_OFF' && setup.dueDate) return new Date(setup.dueDate);
    const due = new Date(period.start.getTime() + pocket.dueOffsetDays * DAY);
    // Billing late in a period: never issue a bill that is already overdue.
    return due < today ? new Date(today.getTime() + 7 * DAY) : due;
  }

  /**
   * The period a fee plan bills now. Terms come from the active session; when a school runs separate
   * sessions per school type, the earliest-starting active one is used (per-type pockets: a later step).
   */
  async currentPeriod(schoolId: string, recurrence: FeeRecurrence): Promise<Period | null> {
    const session = await this.activeSession(schoolId);
    return session ? this.periodFrom(session, recurrence) : null;
  }

  /** The school's active session with its terms (the one billing runs in). */
  activeSession(schoolId: string) {
    return this.prisma.academicSession.findFirst({
      where: { schoolId, status: 'ACTIVE' },
      orderBy: { startDate: 'asc' },
      include: { terms: { orderBy: { number: 'asc' } } },
    });
  }

  /** The period a plan bills for right now, given the active session (pure). */
  periodFrom(
    session: { id: string; name: string; startDate: Date; schoolType?: string | null; terms: Array<{ id: string; name: string; status: string; startDate: Date; endDate: Date }> },
    recurrence: FeeRecurrence,
  ): Period | null {
    const base = { academicSessionId: session.id, schoolType: session.schoolType ?? null, sessionName: session.name };
    if (recurrence === 'PER_SESSION') return { ...base, termId: null, termName: null, label: session.name, start: session.startDate };
    const now = new Date();
    const term = session.terms.find((t) => t.status === 'ACTIVE') ?? session.terms.find((t) => t.startDate <= now && t.endDate >= now);
    if (!term) {
      if (recurrence === 'ONE_OFF') return { ...base, termId: null, termName: null, label: session.name, start: now };
      return null;
    }
    return { ...base, termId: term.id, termName: term.name, label: `${term.name} ${session.name}`, start: term.startDate };
  }

  /** Periods of this plan not billed yet. */
  private pendingPeriod(p: FeePocket, cycles: Array<CycleRef & { term: { name: string } | null; academicSession: { name: string } | null }>, now: { periods: Period[] }) {
    if (p.status !== 'ACTIVE') return null;
    if (p.recurrence === 'ONE_OFF') return cycles.length ? null : { label: 'Not billed yet' };
    const open = now.periods.filter((period) => !cycles.some((c) => this.covers(c, period)));
    if (!open.length) return null;
    // Sections bill separately only when their calendars differ; say which one when it matters.
    const split = now.periods.length > 1 || open.some((o) => o.schoolType);
    const label = open.map((o) => (split && o.schoolType ? `${o.label} (${sectionName(o.schoolType)})` : o.label)).join(' and ');
    return { label };
  }

  /** Does this bill run already bill that period? Older runs covered every section's same-named term. */
  covers(c: CycleRef & { term: { name: string } | null; academicSession: { name: string } | null }, p: Period) {
    if (c.termId === p.termId && c.academicSessionId === p.academicSessionId) return true;
    if (c.schoolType) return false;
    return (c.term?.name ?? null) === p.termName && c.academicSession?.name === p.sessionName && (c.termId === null) === (p.termId === null);
  }

  /** Active classes (with their arms) and the sections the school runs: enough to place a plan's targets. */
  async sectionContext(schoolId: string) {
    const [levels, school] = await Promise.all([
      this.prisma.classLevel.findMany({ where: { schoolId, isActive: true }, select: { id: true, type: true, classArms: { select: { id: true } } } }),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { hasPrimary: true, hasSecondary: true, hasTertiary: true } }),
    ]);
    return { levels: levels as LevelRef[], runs: sectionsRun(school) };
  }

  /** Sections a plan reaches, from who pays. */
  planSections(setup: PocketSetup, ctx: { levels: LevelRef[]; runs: Set<string> | null }) {
    const out = new Set<string>();
    const present = new Set(ctx.levels.map((l) => l.type).filter((t) => !ctx.runs || ctx.runs.has(t)));
    for (const t of setup.targets) {
      if (t.scope === 'SCHOOL') present.forEach((x) => out.add(x));
      else if (t.scope === 'CLASS_LEVEL') {
        const l = ctx.levels.find((x) => x.id === t.scopeId);
        if (l) out.add(l.type);
      } else if (t.scope === 'CLASS_ARM') {
        const l = ctx.levels.find((x) => x.classArms.some((a) => a.id === t.scopeId));
        if (l) out.add(l.type);
      } else if (t.scope === 'FACULTY') out.add('TERTIARY');
    }
    return out;
  }

  /**
   * What a recurring plan bills right now: one period per calendar its sections run on (a section
   * with its own session uses it; otherwise the shared one), and the sections still waiting for a
   * current term or session.
   */
  nowFor(recurrence: FeeRecurrence, setup: PocketSetup, sessions: SessionWithTerms[], ctx: { levels: LevelRef[]; runs: Set<string> | null }) {
    const active = sessions.filter((x) => x.status === 'ACTIVE');
    const sections = [...this.planSections(setup, ctx)];
    const rec = recurrence === 'ONE_OFF' ? 'PER_TERM' : recurrence;
    const periods: Period[] = [];
    const waiting: string[] = [];
    if (!sections.length) {
      // No classes to place the plan in: the school's first active calendar, as before.
      const first = active[0];
      const p = first ? this.periodFrom(first, rec) : null;
      return { periods: p ? [p] : [], waiting };
    }
    for (const section of sections) {
      const session = active.find((x) => x.schoolType === section) ?? active.find((x) => !x.schoolType);
      const p = session ? this.periodFrom(session, rec) : null;
      if (!p) waiting.push(section);
      else if (!periods.some((q) => q.termId === p.termId && q.academicSessionId === p.academicSessionId)) periods.push(p);
    }
    return { periods, waiting };
  }

  /** Bill runs of the same term (one per section) shown as one, newest first, with totals summed. */
  groupCycles<C extends CycleRef & { term: { name: string } | null; academicSession: { name: string } | null; publishedAt?: Date | null }>(
    cycles: C[],
    stats: Map<string, { students: number; paid: number; expected: number; collected: number; outstanding: number; dueDate: Date | null }>,
  ) {
    type Group = { id: string; ids: string[]; label: string; publishedAt: Date | null; students: number; paid: number; expected: number; collected: number; outstanding: number; dueDate: Date | null; hasStats: boolean };
    const groups: Group[] = [];
    for (const c of cycles) {
      const label = this.cycleLabel(c);
      let g = groups.find((x) => x.label === label);
      if (!g) {
        g = { id: c.id, ids: [], label, publishedAt: c.publishedAt ?? null, students: 0, paid: 0, expected: 0, collected: 0, outstanding: 0, dueDate: null, hasStats: false };
        groups.push(g);
      }
      g.ids.push(c.id);
      if (c.publishedAt && (!g.publishedAt || c.publishedAt > g.publishedAt)) g.publishedAt = c.publishedAt;
      const st = stats.get(c.id);
      if (st) {
        g.hasStats = true;
        g.students += st.students;
        g.paid += st.paid;
        g.expected = money(g.expected + st.expected);
        g.collected = money(g.collected + st.collected);
        g.outstanding = money(g.outstanding + st.outstanding);
        if (st.dueDate && (!g.dueDate || st.dueDate < g.dueDate)) g.dueDate = st.dueDate;
      }
    }
    return groups;
  }

  private pickStats(g: { students: number; paid: number; expected: number; collected: number; outstanding: number; dueDate: Date | null; hasStats: boolean }) {
    return g.hasStats ? { students: g.students, paid: g.paid, expected: g.expected, collected: g.collected, outstanding: g.outstanding, dueDate: g.dueDate } : {};
  }

  cycleLabel(c: { term: { name: string } | null; academicSession: { name: string } | null }) {
    return [c.term?.name, c.academicSession?.name].filter(Boolean).join(' ') || 'One-off';
  }

  /** Every session of the school with its terms: small, and enough to name cycles and find the period. */
  schoolSessions(schoolId: string) {
    return this.prisma.academicSession.findMany({ where: { schoolId }, orderBy: { startDate: 'asc' }, include: { terms: { orderBy: { number: 'asc' } } } });
  }

  /** The active session billing runs in (the earliest-starting active one, as activeSession picks). */
  activeFrom<T extends { status: string }>(sessions: T[]): T | null {
    return sessions.find((x) => x.status === 'ACTIVE') ?? null;
  }

  /** Attach term and session names to cycle rows that only carry ids. */
  namer(sessions: Array<{ id: string; name: string; terms: Array<{ id: string; name: string }> }>) {
    const session = new Map(sessions.map((x) => [x.id, x.name]));
    const term = new Map(sessions.flatMap((x) => x.terms.map((t) => [t.id, t.name] as const)));
    return <C extends { termId: string | null; academicSessionId: string | null }>(c: C) => ({
      ...c,
      term: c.termId && term.has(c.termId) ? { name: term.get(c.termId)! } : null,
      academicSession: c.academicSessionId && session.has(c.academicSessionId) ? { name: session.get(c.academicSessionId)! } : null,
    });
  }

  private async cycleStats(structure: Prisma.FeeStructureWhereInput) {
    const out = new Map<string, { students: number; paid: number; expected: number; collected: number; outstanding: number; dueDate: Date | null }>();
    const [sums, paid] = await Promise.all([
      this.prisma.invoice.groupBy({
        by: ['structureId'],
        where: { structure, status: { not: 'VOID' } },
        _sum: { totalAmount: true, adjustmentsTotal: true, amountPaid: true, balance: true },
        _min: { dueDate: true },
        _count: { _all: true },
      }),
      this.prisma.invoice.groupBy({
        by: ['structureId'],
        where: { structure, status: { not: 'VOID' }, balance: { lte: 0 } },
        _count: { _all: true },
      }),
    ]);
    const paidBy = new Map(paid.map((p) => [p.structureId, p._count._all]));
    for (const s of sums) {
      if (!s.structureId) continue;
      out.set(s.structureId, {
        students: s._count._all,
        paid: paidBy.get(s.structureId) ?? 0,
        expected: money(dec(s._sum.totalAmount).plus(dec(s._sum.adjustmentsTotal))),
        collected: money(s._sum.amountPaid),
        outstanding: money(s._sum.balance),
        dueDate: s._min.dueDate ?? null,
      });
    }
    return out;
  }
}
