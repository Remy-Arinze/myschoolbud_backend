import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PAID_SCHOOL } from './bursary-access.service';
import { Cron } from '@nestjs/schedule';
import { FeePocket, FeePriceChange, FeePriceEffective, InvoiceStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { FinanceAuditService } from './finance-audit.service';
import { BursaryNotifierService, PriceNotice } from './bursary-notifier.service';
import { FeePocketsService, PocketSetup } from './fee-pockets.service';
import { D, dec, money } from './bursary.util';
import { PriceReviewDto, UpsertPocketDto } from './dto/bursary.dto';

type SetupLine = PocketSetup['lines'][number];
type Dec = Prisma.Decimal;

/** One price that changed, for a set of classes (null = everyone the fee reaches). */
export interface PriceBand {
  classLevelIds: string[] | null;
  label: string;
  from: number;
  to: number;
}

/** How one fee in the plan changed. */
export interface FeeChange {
  categoryId: string;
  name: string;
  kind: 'ADDED' | 'REMOVED' | 'CHANGED';
  optional: boolean;
  /** Became optional, or stopped being optional (applies to future bills only). */
  optionalChanged: boolean;
  bands: PriceBand[];
}

/** What changing this term's bills would do. */
export interface BillImpact {
  /** Bills that change. */
  bills: number;
  unpaid: number;
  partial: number;
  paid: number;
  /** Total added to bills / taken off bills. */
  up: number;
  down: number;
  /** Paid students who end up with money back (credit toward their next bill). */
  credit: number;
  creditStudents: number;
  /** Paid-in-full bills left alone because "include paid" is off. */
  skippedPaid: number;
}

interface ChangesDoc {
  fees: FeeChange[];
  /** "Second Term 2026/27", "2027/28 session", "First Term 2026/27 bills too"… */
  startsLabel: string;
}

/** A setup line's price for a student in `classLevelId` (0 = not charged). */
export function priceFor(line: SetupLine | undefined, classLevelId: string | null): number {
  if (!line) return 0;
  const rate = classLevelId ? line.rates?.[classLevelId] : undefined;
  if (rate && rate > 0) return rate;
  return line.amount > 0 ? line.amount : 0;
}

/**
 * Changing a fee plan's prices (steps 2–6 of the price-change design):
 *  - preview: the per-fee, per-class diff, when it can start, and what it does to bills already sent;
 *  - apply: from the next bill (default), from next session (scheduled), or this term's bills too
 *    (adjustments + new lines, one transaction, bulk writes, one approval);
 *  - approvals, cancelling, price history, and telling families.
 */
@Injectable()
export class FeePricesService {
  private readonly logger = new Logger(FeePricesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pockets: FeePocketsService,
    private readonly audit: FinanceAuditService,
    private readonly notifier: BursaryNotifierService,
  ) {}

  // ------------------------------------------------------------------ preview

  async preview(schoolId: string, userId: string, pocketId: string, dto: UpsertPocketDto) {
    // Checks that don't depend on the edit start straight away and overlap the rest.
    const side = Promise.all([
      this.prisma.feePriceChange.findFirst({ where: { pocketId, status: 'PENDING' }, select: { id: true } }),
      this.prisma.feePriceChange.findFirst({ where: { pocketId, status: 'SCHEDULED' }, select: { id: true, changes: true } }),
      this.canApprove(schoolId, userId),
    ]);
    side.catch(() => undefined);
    const pocket = await this.pockets.findOrThrow(schoolId, pocketId);
    const [after, ctx] = await Promise.all([this.pockets.buildSetup(schoolId, dto), this.context(schoolId, pocket)]);
    const before = pocket.setup as unknown as PocketSetup;
    const fees = await this.diff(schoolId, before, after);
    const recurrenceChanged = dto.recurrence !== pocket.recurrence;
    const targetsChanged = JSON.stringify(normTargets(before.targets)) !== JSON.stringify(normTargets(after.targets));

    let now: null | { label: string; withPaid: BillImpact; withoutPaid: BillImpact } = null;
    let nowBlocked: string | null = null;
    if (!ctx.cycle) nowBlocked = 'Nothing has been billed this term yet.';
    else if (recurrenceChanged) nowBlocked = 'You changed how often it bills, so this can only start from the next bill.';
    else if (fees.length) {
      const plan = await this.planNow(ctx.cycle.ids, after, fees.map((f) => f.categoryId));
      now = { label: `${ctx.cycle.label} bills too`, withPaid: plan.impact(true), withoutPaid: plan.impact(false) };
      if (!now.withPaid.bills) {
        now = null;
        nowBlocked = 'None of this term’s bills would change.';
      }
    }

    const [pending, scheduled, approver] = await side;

    return {
      fees,
      otherChanges: [
        dto.name.trim() !== pocket.name && 'Name',
        (dto.description?.trim() || null) !== pocket.description && 'Description',
        recurrenceChanged && 'How often it bills',
        targetsChanged && 'Who pays',
        (dto.dueOffsetDays ?? pocket.dueOffsetDays) !== pocket.dueOffsetDays && 'When it’s due',
        (before.dueDate ?? null) !== (after.dueDate ?? null) && 'Due date',
      ].filter((x): x is string => !!x),
      timing: {
        nextBill: { label: ctx.nextBillLabel },
        nextSession: pocket.recurrence === 'ONE_OFF' || !ctx.nextSessionDistinct ? null : { label: ctx.nextSessionLabel },
        now,
        nowBlocked,
      },
      /** Changing bills already sent needs a second person unless you're the owner or a principal. */
      needsApproval: !approver,
      blockedByPending: !!pending,
      replacesScheduled: scheduled ? ((scheduled.changes as unknown as ChangesDoc).startsLabel ?? 'next session') : null,
    };
  }

  // ------------------------------------------------------------------ apply

  async apply(
    schoolId: string,
    userId: string,
    pocketId: string,
    dto: UpsertPocketDto & { effective?: FeePriceEffective; includePaid?: boolean; notify?: boolean; reason?: string },
  ) {
    const effective = dto.effective ?? 'NEXT_BILL';
    // Who's asking and whether a change is already waiting don't depend on the edit: start them now.
    const side = Promise.all([
      effective === 'NOW' ? this.canApprove(schoolId, userId) : Promise.resolve(true),
      effective === 'NOW' ? this.prisma.feePriceChange.findFirst({ where: { pocketId, status: 'PENDING' }, select: { id: true } }) : Promise.resolve(null),
    ]);
    side.catch(() => undefined);
    const pocket = await this.pockets.findOrThrow(schoolId, pocketId);
    if (pocket.status === 'ARCHIVED') throw new ConflictException('This fee plan is archived.');
    const [after, ctx] = await Promise.all([this.pockets.buildSetup(schoolId, dto), this.context(schoolId, pocket)]);
    const before = pocket.setup as unknown as PocketSetup;
    const fees = await this.diff(schoolId, before, after);
    const reason = dto.reason?.trim() || null;
    const [approver, pendingChange] = await side;

    // Check everything before saving anything, so a refused change leaves the plan as it was.
    if (effective === 'NEXT_SESSION') {
      if (pocket.recurrence === 'ONE_OFF') throw new BadRequestException('A one-off fee plan has no next session.');
      if (!ctx.sessionEnd) throw new BadRequestException('There is no active session to schedule after.');
      if (!fees.length) throw new BadRequestException('No prices changed.');
    } else if (effective === 'NOW') {
      if (!fees.length) throw new BadRequestException('No prices changed.');
      if (!ctx.cycle) throw new BadRequestException('Nothing has been billed this term yet, so there are no bills to change.');
      if (dto.recurrence !== pocket.recurrence) throw new BadRequestException('You changed how often it bills, so this can only start from the next bill.');
      if (pendingChange) throw new ConflictException('A price change for this fee plan is already waiting for approval.');
    }

    // Name, description, schedule and due-date settings always save straight away.
    await this.prisma.feePocket.update({
      where: { id: pocketId },
      data: {
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        template: dto.template ?? pocket.template,
        recurrence: dto.recurrence,
        autoBill: dto.autoBill ?? pocket.autoBill,
        includesBud: dto.recurrence === 'PER_TERM' ? (dto.includesBud ?? pocket.includesBud) : false,
        dueOffsetDays: dto.dueOffsetDays ?? pocket.dueOffsetDays,
      },
    });

    const record = (status: FeePriceChange['status'], startsLabel: string, extra: Partial<Prisma.FeePriceChangeUncheckedCreateInput> = {}) =>
      this.prisma.feePriceChange.create({
        data: {
          schoolId,
          pocketId,
          effective,
          status,
          before: before as unknown as Prisma.InputJsonValue,
          after: after as unknown as Prisma.InputJsonValue,
          changes: { fees, startsLabel } as unknown as Prisma.InputJsonValue,
          includePaid: !!dto.includePaid,
          notify: !!dto.notify,
          reason,
          requestedById: userId,
          ...extra,
        },
      });

    let result: { status: FeePriceChange['status']; startsLabel: string; billsChanged?: number; changeId?: string } = { status: 'APPLIED', startsLabel: ctx.nextBillLabel };

    if (effective === 'NEXT_SESSION') {
      await this.prisma.feePriceChange.updateMany({ where: { pocketId, status: 'SCHEDULED' }, data: { status: 'CANCELLED' } });
      const c = await record('SCHEDULED', ctx.nextSessionLabel, { afterSessionEnd: ctx.sessionEnd });
      await this.log(schoolId, userId, 'POCKET_PRICES_SCHEDULED', pocketId, { priceChangeId: c.id, fees: fees.length });
      result = { status: 'SCHEDULED', startsLabel: ctx.nextSessionLabel, changeId: c.id };
      if (dto.notify) void this.notifyFuture(schoolId, pocket, fees, ctx.nextSessionLabel);
    } else if (effective === 'NOW') {
      const cycle = ctx.cycle!;
      const startsLabel = `${cycle.label} bills too`;
      if (approver) {
        const c = await record('APPLIED', startsLabel, { cycleId: cycle.id, decidedById: userId, decidedAt: new Date() });
        const applied = await this.applyNow(schoolId, userId, c.id, pocket, cycle.ids, after, fees.map((f) => f.categoryId), !!dto.includePaid, reason);
        result = { status: 'APPLIED', startsLabel, billsChanged: applied.billsChanged, changeId: c.id };
        if (dto.notify) void this.notifyNow(schoolId, pocket.name, c.id, fees, cycle.ids);
      } else {
        // Nothing changes until someone else approves; the plan keeps its prices meanwhile.
        const c = await record('PENDING', startsLabel, { cycleId: cycle.id });
        await this.log(schoolId, userId, 'POCKET_PRICE_CHANGE_REQUESTED', pocketId, { priceChangeId: c.id });
        void this.notifier.priceChangeNeedsApproval(schoolId, userId, pocket.id, pocket.name);
        result = { status: 'PENDING', startsLabel, changeId: c.id };
      }
    } else {
      // NEXT_BILL: the plan's setup changes; bills already sent stay as they are.
      await this.prisma.feePocket.update({ where: { id: pocketId }, data: { setup: after as unknown as Prisma.InputJsonValue } });
      // A one-off plan's "next bill" is whoever is billed from now on (late joiners), so its live cycle follows.
      if (pocket.recurrence === 'ONE_OFF' && ctx.cycle) for (const cid of ctx.cycle.ids) await this.rebuildCycleLines(this.prisma, cid, after);
      if (fees.length) {
        const c = await record('APPLIED', ctx.nextBillLabel, { decidedById: userId, decidedAt: new Date(), appliedAt: new Date() });
        result.changeId = c.id;
        if (dto.notify) void this.notifyFuture(schoolId, pocket, fees, ctx.nextBillLabel);
      }
      await this.log(schoolId, userId, 'POCKET_UPDATED', pocketId, { before: summarize(before), after: summarize(after) });
    }

    // The page refetches the plan itself, so the save only reports what happened.
    return { id: pocketId, result };
  }

  /** Approve or reject a pending change to bills already sent. */
  async decide(schoolId: string, userId: string, changeId: string, approve: boolean) {
    const c = await this.prisma.feePriceChange.findFirst({ where: { id: changeId, schoolId }, include: { pocket: true } });
    if (!c) throw new NotFoundException('Price change not found');
    if (c.status !== 'PENDING') throw new ConflictException('This price change was already decided.');
    if (!(await this.canApprove(schoolId, userId))) throw new ForbiddenException('Only the school owner or a principal can approve price changes to bills already sent.');

    if (!approve) {
      await this.prisma.feePriceChange.update({ where: { id: c.id }, data: { status: 'REJECTED', decidedById: userId, decidedAt: new Date() } });
      await this.log(schoolId, userId, 'POCKET_PRICE_CHANGE_REJECTED', c.pocketId, { priceChangeId: c.id });
      return { status: 'REJECTED' as const };
    }
    const ctx = await this.context(schoolId, c.pocket);
    if (!ctx.cycle || !c.cycleId || !ctx.cycle.ids.includes(c.cycleId)) {
      await this.prisma.feePriceChange.update({ where: { id: c.id }, data: { status: 'CANCELLED', decidedById: userId, decidedAt: new Date() } });
      throw new ConflictException('The term these bills belonged to has moved on. Edit the plan again to change its prices.');
    }
    await this.prisma.feePriceChange.update({ where: { id: c.id }, data: { decidedById: userId, decidedAt: new Date() } });
    const applied = await this.applyNow(
      schoolId,
      userId,
      c.id,
      c.pocket,
      ctx.cycle.ids,
      c.after as unknown as PocketSetup,
      ((c.changes as unknown as { fees: FeeChange[] }).fees ?? []).map((f) => f.categoryId),
      c.includePaid,
      c.reason,
    );
    if (c.notify) void this.notifyNow(schoolId, c.pocket.name, c.id, (c.changes as unknown as ChangesDoc).fees, ctx.cycle.ids);
    return { status: 'APPLIED' as const, billsChanged: applied.billsChanged };
  }

  /** Withdraw a scheduled or pending change. */
  async cancel(schoolId: string, userId: string, changeId: string) {
    const c = await this.prisma.feePriceChange.findFirst({ where: { id: changeId, schoolId } });
    if (!c) throw new NotFoundException('Price change not found');
    if (c.status !== 'PENDING' && c.status !== 'SCHEDULED') throw new ConflictException('Only scheduled or pending changes can be cancelled.');
    if (c.requestedById !== userId && !(await this.canApprove(schoolId, userId))) {
      throw new ForbiddenException('Only the person who made this change, the owner or a principal can cancel it.');
    }
    await this.prisma.feePriceChange.update({ where: { id: c.id }, data: { status: 'CANCELLED', decidedById: userId, decidedAt: new Date() } });
    await this.log(schoolId, userId, 'POCKET_PRICE_CHANGE_CANCELLED', c.pocketId, { priceChangeId: c.id });
    return { status: 'CANCELLED' as const };
  }

  // ------------------------------------------------------------------ history

  async history(schoolId: string, userId: string, pocketId: string) {
    await this.pockets.findOrThrow(schoolId, pocketId);
    const [rows, canApprove] = await Promise.all([
      this.prisma.feePriceChange.findMany({ where: { pocketId, schoolId }, orderBy: { createdAt: 'desc' }, take: 100 }),
      this.canApprove(schoolId, userId),
    ]);
    const ids = [...new Set(rows.flatMap((r) => [r.requestedById, r.decidedById]).filter((x): x is string => !!x))];
    const users = ids.length ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } }) : [];
    const name = new Map(users.map((u) => [u.id, `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || 'Someone']));
    return {
      canApprove,
      changes: rows.map((r) => {
        const doc = r.changes as unknown as ChangesDoc;
        return {
          id: r.id,
          status: r.status,
          effective: r.effective,
          startsLabel: doc.startsLabel,
          fees: doc.fees,
          includePaid: r.includePaid,
          reason: r.reason,
          billsChanged: r.billsChanged,
          netChange: money(r.netChange),
          requestedBy: name.get(r.requestedById) ?? 'Someone',
          requestedByMe: r.requestedById === userId,
          decidedBy: r.decidedById ? (name.get(r.decidedById) ?? 'Someone') : null,
          createdAt: r.createdAt,
          decidedAt: r.decidedAt,
          appliedAt: r.appliedAt,
        };
      }),
    };
  }

  // ------------------------------------------------------------------ yearly price review

  /** Every recurring plan with its prices by class: the grid the review edits. */
  async review(schoolId: string) {
    const [session, pockets, levels] = await Promise.all([
      this.currentSession(schoolId),
      this.prisma.feePocket.findMany({
        where: { schoolId, status: { not: 'ARCHIVED' }, recurrence: { not: 'ONE_OFF' } },
        orderBy: { createdAt: 'asc' },
        include: { priceChanges: { where: { status: 'SCHEDULED' }, orderBy: { createdAt: 'desc' }, take: 1 } },
      }),
      this.prisma.classLevel.findMany({
        where: { schoolId, isActive: true },
        orderBy: [{ type: 'asc' }, { level: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true, facultyId: true, classArms: { select: { id: true } } },
      }),
    ]);
    const next = session ? await this.prisma.academicSession.findFirst({ where: { schoolId, startDate: { gt: session.startDate }, endDate: { gt: session.endDate } }, orderBy: { startDate: 'asc' }, select: { name: true } }) : null;
    const cats = [...new Set(pockets.flatMap((p) => [...(p.setup as unknown as PocketSetup).lines, ...((p.priceChanges[0]?.after as unknown as PocketSetup | undefined)?.lines ?? [])].map((l) => l.categoryId)))];
    const items = cats.length ? await this.prisma.feeCategory.findMany({ where: { schoolId, id: { in: cats } }, select: { id: true, name: true } }) : [];
    const itemName = new Map(items.map((i) => [i.id, i.name]));
    const armLevel = new Map(levels.flatMap((l) => l.classArms.map((a) => [a.id, l.id] as const)));

    /** The classes a plan bills, in the school's order. */
    const reach = (setup: PocketSetup) => {
      const ids = new Set<string>();
      for (const t of setup.targets) {
        if (t.scope === 'SCHOOL') levels.forEach((l) => ids.add(l.id));
        else if (t.scope === 'CLASS_LEVEL' && t.scopeId) ids.add(t.scopeId);
        else if (t.scope === 'CLASS_ARM' && t.scopeId && armLevel.has(t.scopeId)) ids.add(armLevel.get(t.scopeId)!);
        else if (t.scope === 'FACULTY' && t.scopeId) levels.filter((l) => l.facultyId === t.scopeId).forEach((l) => ids.add(l.id));
      }
      return levels.filter((l) => ids.has(l.id)).map((l) => l.id);
    };
    const lines = (setup: PocketSetup) => setup.lines.map((l) => ({ categoryId: l.categoryId, name: itemName.get(l.categoryId) ?? 'Fee', isOptional: !!l.isOptional, amount: l.amount, rates: l.rates ?? {} }));

    return {
      session: session ? { name: session.name, endDate: session.endDate } : null,
      nextSessionLabel: next ? `${next.name} session` : 'next session',
      classes: levels.map((l) => ({ id: l.id, name: l.name })),
      plans: pockets.map((p) => {
        const setup = p.setup as unknown as PocketSetup;
        const scheduled = p.priceChanges[0];
        return {
          id: p.id,
          name: p.name,
          template: p.template,
          recurrence: p.recurrence,
          status: p.status,
          classLevelIds: reach(setup),
          lines: lines(setup),
          scheduled: scheduled ? { id: scheduled.id, lines: lines(scheduled.after as unknown as PocketSetup), createdAt: scheduled.createdAt } : null,
        };
      }),
    };
  }

  /** Small check the plans page uses for its "review prices" banner. */
  async reviewStatus(schoolId: string) {
    const session = await this.currentSession(schoolId);
    const [plans, scheduled] = await Promise.all([
      this.prisma.feePocket.count({ where: { schoolId, status: 'ACTIVE', recurrence: { not: 'ONE_OFF' } } }),
      this.prisma.feePriceChange.count({ where: { schoolId, status: 'SCHEDULED' } }),
    ]);
    const daysLeft = session ? Math.ceil((session.endDate.getTime() - Date.now()) / 86_400_000) : null;
    return {
      due: !!session && plans > 0 && daysLeft !== null && daysLeft <= 45 && daysLeft >= -14,
      sessionName: session?.name ?? null,
      daysLeft,
      plans,
      scheduled,
    };
  }

  /** Schedule the review's new prices, from next session. Unchanged plans clear any old schedule. */
  async saveReview(schoolId: string, userId: string, dto: PriceReviewDto) {
    const ids = dto.plans.map((p) => p.id);
    const pockets = await this.prisma.feePocket.findMany({ where: { schoolId, id: { in: ids }, status: { not: 'ARCHIVED' }, recurrence: { not: 'ONE_OFF' } } });
    const byId = new Map(pockets.map((p) => [p.id, p]));
    let scheduled = 0;
    let cleared = 0;
    const failed: Array<{ id: string; name: string; error: string }> = [];

    const one = async (plan: PriceReviewDto['plans'][number]) => {
      const p = byId.get(plan.id);
      if (!p) return;
      const setup = p.setup as unknown as PocketSetup;
      const edit = {
        name: p.name,
        description: p.description ?? undefined,
        template: p.template ?? undefined,
        recurrence: p.recurrence,
        autoBill: p.autoBill,
        includesBud: p.includesBud,
        dueOffsetDays: p.dueOffsetDays,
        dueDate: setup.dueDate ?? undefined,
        targets: setup.targets as UpsertPocketDto['targets'],
        lines: plan.lines,
      };
      try {
        const after = await this.pockets.buildSetup(schoolId, edit);
        if (!(await this.diff(schoolId, setup, after)).length) {
          const r = await this.prisma.feePriceChange.updateMany({ where: { pocketId: p.id, status: 'SCHEDULED' }, data: { status: 'CANCELLED', decidedById: userId, decidedAt: new Date() } });
          cleared += r.count;
          return;
        }
        await this.apply(schoolId, userId, p.id, { ...edit, effective: 'NEXT_SESSION', notify: dto.notify, reason: 'Yearly price review' });
        scheduled += 1;
      } catch (e) {
        failed.push({ id: p.id, name: p.name, error: (e as Error).message });
      }
    };
    // A few at a time: fast, without flooding the database.
    for (let i = 0; i < dto.plans.length; i += 4) await Promise.all(dto.plans.slice(i, i + 4).map(one));
    return { scheduled, cleared, failed };
  }

  /** Three weeks before a session ends, ask the owner and principals to review prices (once per session). */
  @Cron('0 9 * * *', { timeZone: 'Africa/Lagos' })
  async nudgeReviews() {
    try {
      const soon = new Date(Date.now() + 21 * 86_400_000);
      const sessions = await this.prisma.academicSession.findMany({
        where: { status: 'ACTIVE', endDate: { gte: new Date(), lte: soon }, school: PAID_SCHOOL },
        select: { id: true, name: true, schoolId: true },
      });
      for (const s of sessions) {
        const [plans, done] = await Promise.all([
          this.prisma.feePocket.count({ where: { schoolId: s.schoolId, status: 'ACTIVE', recurrence: { not: 'ONE_OFF' } } }),
          this.prisma.financeAuditLog.findFirst({ where: { schoolId: s.schoolId, action: 'PRICE_REVIEW_NUDGED', entityId: s.id }, select: { id: true } }),
        ]);
        if (!plans || done) continue;
        await this.notifier.priceReviewDue(s.schoolId, s.name, plans);
        await this.audit.log({ schoolId: s.schoolId, actorUserId: null, action: 'PRICE_REVIEW_NUDGED', entityType: 'AcademicSession', entityId: s.id });
      }
    } catch (e) {
      this.logger.error(`Price review nudge failed: ${(e as Error).message}`);
    }
  }

  // ------------------------------------------------------------------ internals

  private currentSession(schoolId: string) {
    return this.prisma.academicSession.findFirst({ where: { schoolId, status: 'ACTIVE' }, orderBy: { startDate: 'asc' }, select: { id: true, name: true, startDate: true, endDate: true } });
  }

  async canApprove(schoolId: string, userId: string) {
    const admin = await this.prisma.schoolAdmin.findFirst({ where: { schoolId, userId }, select: { isOwner: true, accessTier: true } });
    return !!admin && (admin.isOwner || admin.accessTier === 'PRINCIPAL');
  }

  /** The current cycle (if billed) and the labels for "next bill" and "next session". */
  private async context(schoolId: string, pocket: FeePocket) {
    // The term's bill runs: one per section when sections keep their own calendars.
    const [sessions, sections, cycles] = await Promise.all([
      this.pockets.schoolSessions(schoolId),
      this.pockets.sectionContext(schoolId),
      this.prisma.feeStructure.findMany({
        where: { pocketId: pocket.id, status: 'PUBLISHED' },
        orderBy: { createdAt: 'desc' },
        select: { id: true, termId: true, academicSessionId: true, schoolType: true, publishedAt: true },
      }),
    ]);
    const now = this.pockets.nowFor(pocket.recurrence === 'ONE_OFF' ? 'PER_TERM' : pocket.recurrence, pocket.setup as unknown as PocketSetup, sessions, sections);
    const period = now.periods[0] ?? null;
    const session = (period && sessions.find((x) => x.id === period.academicSessionId)) || sessions.find((x) => x.status === 'ACTIVE') || null;
    const named = cycles.map(this.pockets.namer(sessions));
    const current =
      pocket.recurrence === 'ONE_OFF'
        ? named.slice(0, 1)
        : named.filter((c) => now.periods.some((p) => this.pockets.covers(c, p)));
    const group = current.length ? this.pockets.groupCycles(current, new Map())[0] : null;
    const nextSession = session
      ? await this.prisma.academicSession.findFirst({
          // The next session starts and ends later (a duplicate of this year doesn't count).
          where: { schoolId, startDate: { gt: session.startDate }, endDate: { gt: session.endDate }, ...(session.schoolType ? { schoolType: session.schoolType } : {}) },
          orderBy: { startDate: 'asc' },
          select: { name: true },
        })
      : null;
    const nextSessionLabel = nextSession ? `${nextSession.name} session` : 'next session';
    const cycle = group ? { id: group.id, ids: current.map((c) => c.id), label: pocket.recurrence === 'ONE_OFF' ? 'Its' : group.label } : null;

    let nextBillLabel: string;
    let nextSessionDistinct = false;
    if (pocket.recurrence === 'ONE_OFF') {
      nextBillLabel = cycle ? 'students billed from now on' : 'its first bill';
    } else if (pocket.recurrence === 'PER_SESSION') {
      nextBillLabel = cycle || !period ? nextSessionLabel : period.label;
    } else if (!period || !session) {
      nextBillLabel = 'the next term';
    } else if (!cycle) {
      nextBillLabel = period.label;
      nextSessionDistinct = true;
    } else {
      const i = session.terms.findIndex((t) => t.id === period.termId);
      const next = i >= 0 ? session.terms[i + 1] : undefined;
      nextBillLabel = next ? `${next.name} ${session.name}` : nextSessionLabel;
      nextSessionDistinct = !!next;
    }
    return { cycle, nextBillLabel, nextSessionLabel, nextSessionDistinct, sessionEnd: session?.endDate ?? null };
  }

  /** Per-fee, per-class differences between two setups, in the plan's order. */
  async diff(schoolId: string, before: PocketSetup, after: PocketSetup): Promise<FeeChange[]> {
    const byCat = (s: PocketSetup) => {
      const m = new Map<string, SetupLine>();
      for (const l of s.lines) if (!m.has(l.categoryId)) m.set(l.categoryId, l);
      return m;
    };
    const a = byCat(before);
    const b = byCat(after);
    const cats = [...new Set([...b.keys(), ...a.keys()])];
    const levelIds = [...new Set([...before.lines, ...after.lines].flatMap((l) => Object.keys(l.rates ?? {})))];
    const [items, levels] = await Promise.all([
      this.prisma.feeCategory.findMany({ where: { schoolId, id: { in: cats } }, select: { id: true, name: true } }),
      levelIds.length
        ? this.prisma.classLevel.findMany({ where: { schoolId, OR: [{ id: { in: levelIds } }, { isActive: true }] }, select: { id: true, name: true, type: true, isActive: true }, orderBy: [{ type: 'asc' }, { level: 'asc' }, { name: 'asc' }] })
        : Promise.resolve([] as Array<{ id: string; name: string; type: string; isActive: boolean }>),
    ]);
    const itemName = new Map(items.map((i) => [i.id, i.name]));
    const order = new Map(levels.map((l, i) => [l.id, i]));
    const levelName = new Map(levels.map((l) => [l.id, l.name]));

    const out: FeeChange[] = [];
    for (const cat of cats) {
      const o = a.get(cat);
      const n = b.get(cat);
      const keys = [...new Set([...Object.keys(o?.rates ?? {}), ...Object.keys(n?.rates ?? {})])].sort((x, y) => (order.get(x) ?? 99) - (order.get(y) ?? 99));

      // Per-class bands, merged when several classes move by the same amounts.
      const merged = new Map<string, { ids: string[]; from: number; to: number }>();
      for (const k of keys) {
        const from = priceFor(o, k);
        const to = priceFor(n, k);
        if (from === to) continue;
        const key = `${from}:${to}`;
        const g = merged.get(key) ?? { ids: [], from, to };
        g.ids.push(k);
        merged.set(key, g);
      }
      const bands: PriceBand[] = [...merged.values()].map((g) => ({ classLevelIds: g.ids, label: classesLabel(g.ids, levels), from: g.from, to: g.to }));
      const fromD = o && o.amount > 0 ? o.amount : 0;
      const toD = n && n.amount > 0 ? n.amount : 0;
      if (fromD !== toD) bands.push({ classLevelIds: null, label: keys.length ? 'Other classes' : 'All classes', from: fromD, to: toD });

      const optionalChanged = !!o && !!n && !!o.isOptional !== !!n.isOptional;
      if (o && n && !bands.length && !optionalChanged) continue;
      out.push({
        categoryId: cat,
        name: itemName.get(cat) ?? 'Fee',
        kind: !o ? 'ADDED' : !n ? 'REMOVED' : 'CHANGED',
        optional: !!(n ?? o)?.isOptional,
        optionalChanged,
        bands,
      });
    }
    return out;
  }

  /**
   * Work out every change to this term's bills (pure: reads only). Returns the operations and an
   * impact summary for either choice of "include students who've paid in full".
   *
   * Only the fees this change edits (`only`) are touched: a fee whose bills already differ from the
   * plan for another reason (an earlier "from the next bill" change) is left alone. A bill's current
   * price for a fee is its line amount plus the price adjustments already made to that fee.
   */
  /** Every section's bill for the term at once (`cycleIds`: the term's bill runs). */
  private async planNow(cycleIds: string[], after: PocketSetup, only: string[]) {
    const touched = new Set(only);
    // One parallel round: bills, each bill's class, the fees' names, and earlier price adjustments.
    const [invoices, levels, categories, priced] = await Promise.all([
      this.prisma.invoice.findMany({
        where: { structureId: { in: cycleIds }, status: { not: 'VOID' } },
        select: {
          id: true,
          number: true,
          studentId: true,
          enrollmentId: true,
          status: true,
          totalAmount: true,
          adjustmentsTotal: true,
          amountPaid: true,
          lines: { select: { id: true, categoryId: true, amount: true, accepted: true, isOptional: true, dueDate: true, sortOrder: true, clearanceRelevant: true } },
        },
      }),
      this.prisma.$queryRaw<Array<{ id: string; level: string | null }>>`
        SELECT i."id", ca."classLevelId" AS level
        FROM "Invoice" i
        LEFT JOIN "Enrollment" e ON e."id" = i."enrollmentId"
        LEFT JOIN "ClassArm" ca ON ca."id" = e."classArmId"
        WHERE i."structureId" IN (${Prisma.join(cycleIds)}) AND i."status" <> 'VOID'`,
      this.prisma.feeCategory.findMany({ where: { id: { in: [...new Set([...after.lines.map((l) => l.categoryId), ...only])] } }, select: { id: true, name: true, clearanceRelevant: true } }),
      touched.size
        ? this.prisma.invoiceAdjustment.groupBy({
            by: ['invoiceId', 'categoryId', 'type'],
            where: { invoice: { structureId: { in: cycleIds } }, categoryId: { in: [...touched] }, status: 'APPROVED', type: { in: ['PRICE_INCREASE', 'PRICE_DECREASE'] } },
            _sum: { amount: true },
          })
        : Promise.resolve([]),
    ]);
    /** invoiceId:categoryId → net price adjustments so far. */
    const moved = new Map<string, number>();
    for (const g of priced) {
      const k = `${g.invoiceId}:${g.categoryId}`;
      moved.set(k, (moved.get(k) ?? 0) + (g.type === 'PRICE_INCREASE' ? 1 : -1) * Number(g._sum.amount ?? 0));
    }
    const levelOf = new Map(levels.map((l) => [l.id, l.level]));
    const cat = new Map(categories.map((c) => [c.id, c]));
    const afterBy = new Map<string, SetupLine>();
    for (const l of after.lines) if (!afterBy.has(l.categoryId)) afterBy.set(l.categoryId, l);

    type Op = {
      invoiceId: string;
      number: string;
      studentId: string;
      paidInFull: boolean;
      wasPartial: boolean;
      paid: Dec;
      total: Dec;
      adjustments: Dec;
      /** Signed changes: + charges more, − charges less. */
      adjust: Array<{ amount: Dec; reason: string; categoryId: string }>;
      addLines: Array<{ categoryId: string; name: string; amount: Dec; isOptional: boolean; clearanceRelevant: boolean; dueDate: Date; sortOrder: number }>;
      /** Declined optional items: their price just follows the plan (no money moves). */
      reprice: Array<{ lineId: string; amount: Dec }>;
      lines: Array<{ name: string; from: number; to: number }>;
    };
    const ops: Op[] = [];
    for (const inv of invoices) {
      const level = levelOf.get(inv.id) ?? null;
      const paid = dec(inv.amountPaid);
      const paidInFull = inv.status === 'PAID' || inv.status === 'WAIVED';
      const op: Op = {
        invoiceId: inv.id,
        number: inv.number,
        studentId: inv.studentId,
        paidInFull,
        wasPartial: inv.status === 'PARTIALLY_PAID',
        paid,
        total: dec(inv.totalAmount),
        adjustments: dec(inv.adjustmentsTotal),
        adjust: [],
        addLines: [],
        reprice: [],
        lines: [],
      };
      const dueDate = inv.lines.reduce<Date | null>((m, l) => (!m || l.dueDate < m ? l.dueDate : m), null) ?? new Date();
      const seen = new Set<string>();
      for (const line of inv.lines) {
        // Lines whose fee was deleted aren't the plan's to manage.
        const categoryId = line.categoryId;
        if (!categoryId || seen.has(categoryId)) continue;
        seen.add(categoryId);
        if (!touched.has(categoryId)) continue;
        const name = cat.get(categoryId)?.name;
        const to = priceFor(afterBy.get(categoryId), level);
        if (line.isOptional && !line.accepted) {
          // Declined: nothing is owed, so the line just takes the new price.
          if (to > 0 && to !== Number(line.amount)) op.reprice.push({ lineId: line.id, amount: new D(to) });
          continue;
        }
        const from = Number(line.amount) + (moved.get(`${inv.id}:${categoryId}`) ?? 0);
        if (to === from) continue;
        const label = name ?? 'Fee';
        op.adjust.push({ amount: new D(to - from), categoryId, reason: to === 0 ? `${label} removed` : `${label} ${naira(from)} → ${naira(to)}` });
        op.lines.push({ name: label, from, to });
      }
      let sort = inv.lines.reduce((m, l) => Math.max(m, l.sortOrder), 0);
      for (const [categoryId, l] of afterBy) {
        if (seen.has(categoryId) || !touched.has(categoryId)) continue;
        const to = priceFor(l, level);
        if (to <= 0) continue;
        const c = cat.get(categoryId);
        op.addLines.push({ categoryId, name: c?.name ?? 'Fee', amount: new D(to), isOptional: !!l.isOptional, clearanceRelevant: !!c?.clearanceRelevant && !l.isOptional, dueDate, sortOrder: ++sort });
        if (!l.isOptional) op.lines.push({ name: c?.name ?? 'Fee', from: 0, to });
      }
      if (op.adjust.length || op.addLines.length || op.reprice.length) ops.push(op);
    }

    /** The bill's numbers once the change is applied (mirrors BursaryLedgerService.recomputeInvoice). */
    const outcome = (op: Op, includePaid: boolean) => {
      const skipUp = op.paidInFull && !includePaid;
      const adjust = op.adjust.filter((x) => !(skipUp && x.amount.greaterThan(0)));
      const addLines = skipUp ? op.addLines.filter((x) => x.isOptional) : op.addLines;
      const added = addLines.filter((x) => !x.isOptional).reduce((s, x) => s.plus(x.amount), new D(0));
      const adjDelta = adjust.reduce((s, x) => s.plus(x.amount), new D(0));
      const total = op.total.plus(added);
      const adjustments = op.adjustments.plus(adjDelta);
      const owed = Prisma.Decimal.max(total.plus(adjustments), new D(0));
      const balance = Prisma.Decimal.max(owed.minus(op.paid), new D(0));
      const credit = Prisma.Decimal.max(op.paid.minus(owed), new D(0));
      const status: InvoiceStatus = balance.lessThanOrEqualTo(0) ? (op.paid.greaterThan(0) ? 'PAID' : 'WAIVED') : op.paid.greaterThan(0) ? 'PARTIALLY_PAID' : 'ISSUED';
      const net = added.plus(adjDelta);
      const changed = adjust.length > 0 || addLines.some((x) => !x.isOptional) || (addLines.length > 0 && !skipUp);
      return { adjust, addLines, total, adjustments, balance, credit, status, net, changed, skippedPaid: skipUp && (op.adjust.some((x) => x.amount.greaterThan(0)) || op.addLines.some((x) => !x.isOptional)) };
    };

    const impact = (includePaid: boolean): BillImpact => {
      const r: BillImpact = { bills: 0, unpaid: 0, partial: 0, paid: 0, up: 0, down: 0, credit: 0, creditStudents: 0, skippedPaid: 0 };
      for (const op of ops) {
        const o = outcome(op, includePaid);
        if (o.skippedPaid) r.skippedPaid += 1;
        if (!o.changed) continue;
        r.bills += 1;
        if (op.paidInFull) r.paid += 1;
        else if (op.wasPartial) r.partial += 1;
        else r.unpaid += 1;
        for (const x of o.adjust) {
          if (x.amount.greaterThan(0)) r.up += Number(x.amount);
          else r.down += -Number(x.amount);
        }
        for (const x of o.addLines) if (!x.isOptional) r.up += Number(x.amount);
        if (o.credit.greaterThan(0)) {
          r.credit += Number(o.credit);
          r.creditStudents += 1;
        }
      }
      r.up = money(r.up);
      r.down = money(r.down);
      r.credit = money(r.credit);
      return r;
    };

    return { ops, outcome, impact };
  }

  /** Change this term's bills: one transaction, bulk writes (a few round trips for any number of bills). */
  private async applyNow(
    schoolId: string,
    userId: string,
    changeId: string,
    pocket: FeePocket,
    cycleIds: string[],
    after: PocketSetup,
    only: string[],
    includePaid: boolean,
    reason: string | null,
  ) {
    const plan = await this.planNow(cycleIds, after, only);
    const decided = new Date();
    const rows = plan.ops.map((op) => ({ op, o: plan.outcome(op, includePaid) })).filter((x) => x.o.changed || x.o.addLines.length || x.op.reprice.length);

    let billsChanged = 0;
    let net = new D(0);
    await this.prisma.$transaction(
      async (tx) => {
        // 1. Adjustments (approved under this price change) and their ledger entries.
        const adjData = rows.flatMap(({ op, o }) =>
          o.adjust.map((x) => ({
            schoolId,
            invoiceId: op.invoiceId,
            type: x.amount.greaterThan(0) ? ('PRICE_INCREASE' as const) : ('PRICE_DECREASE' as const),
            amount: x.amount.abs(),
            reason: reason ? `${x.reason} · ${reason}` : x.reason,
            status: 'APPROVED' as const,
            requestedById: userId,
            decidedById: userId,
            decidedAt: decided,
            priceChangeId: changeId,
            categoryId: x.categoryId,
          })),
        );
        const adjs = adjData.length
          ? await tx.invoiceAdjustment.createManyAndReturn({ data: adjData, select: { id: true, invoiceId: true, type: true, amount: true, reason: true } })
          : [];
        const inv = new Map(rows.map(({ op }) => [op.invoiceId, op]));
        const ledger: Prisma.StudentAccountLedgerCreateManyInput[] = adjs.map((a) => {
          const up = a.type === 'PRICE_INCREASE';
          return {
            schoolId,
            studentId: inv.get(a.invoiceId)!.studentId,
            entryType: 'ADJUSTMENT',
            refId: a.id,
            description: `Price change on ${inv.get(a.invoiceId)!.number}: ${a.reason}`,
            debit: up ? a.amount : new D(0),
            credit: up ? new D(0) : a.amount,
          };
        });

        // 2. New fees become new lines on each bill (mandatory ones are charged).
        const newLines = rows.flatMap(({ op, o }) =>
          o.addLines.map((l) => ({
            invoiceId: op.invoiceId,
            categoryId: l.categoryId,
            description: l.name,
            amount: l.amount,
            dueDate: l.dueDate,
            isOptional: l.isOptional,
            accepted: !l.isOptional,
            clearanceRelevant: l.clearanceRelevant,
            sortOrder: l.sortOrder,
          })),
        );
        if (newLines.length) await tx.invoiceLine.createMany({ data: newLines });
        for (const { op, o } of rows) {
          for (const l of o.addLines) {
            if (l.isOptional) continue;
            ledger.push({ schoolId, studentId: op.studentId, entryType: 'INVOICE', refId: op.invoiceId, description: `${l.name} added to ${op.number}`, debit: l.amount, credit: new D(0) });
          }
        }
        if (ledger.length) await tx.studentAccountLedger.createMany({ data: ledger });

        // 3. Declined optional items take the new price (no money moves).
        const reprice = rows.flatMap(({ op }) => op.reprice);
        for (let i = 0; i < reprice.length; i += 2000) {
          const chunk = reprice.slice(i, i + 2000);
          await tx.$executeRaw`UPDATE "InvoiceLine" AS l SET "amount" = v.amount::numeric FROM (VALUES ${Prisma.join(
            chunk.map((r) => Prisma.sql`(${r.lineId}, ${r.amount.toString()})`),
          )}) AS v(id, amount) WHERE l."id" = v.id`;
        }

        // 4. Bill totals, balances and statuses in bulk.
        const totals = rows.filter(({ o }) => o.changed);
        for (let i = 0; i < totals.length; i += 2000) {
          const chunk = totals.slice(i, i + 2000);
          await tx.$executeRaw`UPDATE "Invoice" AS i SET "totalAmount" = v.total::numeric, "adjustmentsTotal" = v.adj::numeric, "balance" = v.bal::numeric, "status" = v.status::"InvoiceStatus", "updatedAt" = NOW() FROM (VALUES ${Prisma.join(
            chunk.map(({ op, o }) => Prisma.sql`(${op.invoiceId}, ${o.total.toString()}, ${o.adjustments.toString()}, ${o.balance.toString()}, ${o.status})`),
          )}) AS v(id, total, adj, bal, status) WHERE i."id" = v.id`;
        }
        billsChanged = totals.length;
        net = totals.reduce((s, { o }) => s.plus(o.net), new D(0));

        // 5. The plan and this term's setup follow, so students joining late get the new price.
        for (const cid of cycleIds) await this.rebuildCycleLines(tx, cid, after, only);
        await tx.feePocket.update({ where: { id: pocket.id }, data: { setup: after as unknown as Prisma.InputJsonValue } });
        await tx.feePriceChange.update({ where: { id: changeId }, data: { status: 'APPLIED', appliedAt: decided, billsChanged, netChange: net } });
        await this.audit.log(
          { schoolId, actorUserId: userId, action: 'POCKET_PRICES_CHANGED_NOW', entityType: 'FeePocket', entityId: pocket.id, after: { priceChangeId: changeId, billsChanged, net: money(net) } },
          tx,
        );
      },
      { timeout: 120_000, maxWait: 15_000 },
    );
    return { billsChanged, net: money(net) };
  }

  /**
   * Bring a cycle's setup lines (what students billed later this term get) in line with the plan.
   * With `only`, just those fees are replaced and every other fee keeps the term's price.
   */
  private async rebuildCycleLines(db: Prisma.TransactionClient | PrismaService, cycleId: string, setup: PocketSetup, only?: string[]) {
    const existing = await db.feeStructureLine.findMany({ where: { structureId: cycleId }, orderBy: { sortOrder: 'asc' } });
    const dueDate = existing.reduce<Date | null>((m, l) => (!m || l.dueDate < m ? l.dueDate : m), null) ?? new Date();
    const touched = only ? new Set(only) : null;
    const fresh = this.pockets.expandLines(setup).filter((l) => !touched || touched.has(l.categoryId));
    const kept = touched
      ? existing.filter((l) => !touched.has(l.categoryId)).map((l) => ({ categoryId: l.categoryId, amount: l.amount, isOptional: l.isOptional, appliesTo: (l.appliesTo ?? Prisma.DbNull) as Prisma.InputJsonValue | typeof Prisma.DbNull }))
      : [];
    // Keep the plan's order: its fees first (as now priced), then any fee only this term has.
    const order = new Map(setup.lines.map((l, i) => [l.categoryId, i]));
    const lines = [...kept, ...fresh].sort((a, b) => (order.get(a.categoryId) ?? 1e6) - (order.get(b.categoryId) ?? 1e6));
    await db.feeStructureLine.deleteMany({ where: { structureId: cycleId } });
    await db.feeStructureLine.createMany({
      data: lines.map((l, i) => ({ structureId: cycleId, categoryId: l.categoryId, amount: l.amount, isOptional: l.isOptional, appliesTo: l.appliesTo, dueDate, sortOrder: i })),
    });
  }


  // ------------------------------------------------------------------ telling families

  /** Bills already changed: each student hears their own lines and new balance. */
  private async notifyNow(schoolId: string, planName: string, changeId: string, fees: FeeChange[], cycleIds: string[]) {
    try {
      const adjs = await this.prisma.invoiceAdjustment.findMany({
        where: { priceChangeId: changeId },
        select: { reason: true, type: true, amount: true, invoice: { select: { studentId: true, balance: true, title: true } } },
      });
      const per = new Map<string, PriceNotice>();
      for (const a of adjs) {
        const n = per.get(a.invoice.studentId) ?? { studentId: a.invoice.studentId, lines: [], balance: Number(a.invoice.balance), title: a.invoice.title };
        n.lines.push(a.reason.split(' · ')[0]);
        per.set(a.invoice.studentId, n);
      }
      // Students whose only change was a new fee line.
      const added = fees.filter((f) => f.kind === 'ADDED');
      if (added.length) {
        if (cycleIds.length) {
          // A fee new to the plan can only be on this term's bills because this change added it.
          const lines = await this.prisma.invoiceLine.findMany({
            where: { invoice: { structureId: { in: cycleIds } }, categoryId: { in: added.map((f) => f.categoryId) }, isOptional: false },
            select: { description: true, amount: true, invoice: { select: { studentId: true, balance: true, title: true } } },
          });
          for (const l of lines) {
            const n = per.get(l.invoice.studentId) ?? { studentId: l.invoice.studentId, lines: [], balance: Number(l.invoice.balance), title: l.invoice.title };
            n.lines.push(`${l.description} added · ${naira(Number(l.amount))}`);
            per.set(l.invoice.studentId, n);
          }
        }
      }
      await this.notifier.pricesChangedNow(schoolId, planName, [...per.values()]);
    } catch (e) {
      this.logger.warn(`Price change notice failed: ${(e as Error).message}`);
    }
  }

  /** New prices for future bills: students currently on the plan hear what changes for their class. */
  private async notifyFuture(schoolId: string, pocket: FeePocket, fees: FeeChange[], startsLabel: string) {
    try {
      const latest = await this.prisma.feeStructure.findFirst({ where: { pocketId: pocket.id, status: 'PUBLISHED' }, orderBy: { createdAt: 'desc' }, select: { id: true } });
      if (!latest) return;
      const invoices = await this.prisma.invoice.findMany({ where: { structureId: latest.id, status: { not: 'VOID' } }, select: { studentId: true, enrollmentId: true } });
      const enrollIds = invoices.map((i) => i.enrollmentId).filter((x): x is string => !!x);
      const enrollments = enrollIds.length ? await this.prisma.enrollment.findMany({ where: { id: { in: enrollIds } }, select: { id: true, classArm: { select: { classLevelId: true } } } }) : [];
      const levelOf = new Map(enrollments.map((e) => [e.id, e.classArm?.classLevelId ?? null]));
      const notices: Array<{ studentId: string; lines: string[] }> = [];
      for (const inv of invoices) {
        const level = inv.enrollmentId ? (levelOf.get(inv.enrollmentId) ?? null) : null;
        const lines: string[] = [];
        for (const f of fees) {
          const band = f.bands.find((b) => b.classLevelIds?.includes(level ?? '')) ?? f.bands.find((b) => b.classLevelIds === null);
          if (!band) continue;
          lines.push(band.to === 0 ? `${f.name}: no longer charged` : band.from === 0 ? `${f.name}: ${naira(band.to)} (new)` : `${f.name}: ${naira(band.from)} → ${naira(band.to)}`);
        }
        if (lines.length) notices.push({ studentId: inv.studentId, lines });
      }
      await this.notifier.pricesChangingSoon(schoolId, pocket.name, startsLabel, notices);
    } catch (e) {
      this.logger.warn(`Price change notice failed: ${(e as Error).message}`);
    }
  }

  private log(schoolId: string, userId: string, action: string, pocketId: string, after?: unknown) {
    return this.audit.log({ schoolId, actorUserId: userId, action, entityType: 'FeePocket', entityId: pocketId, after });
  }
}

const NGN = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', maximumFractionDigits: 0 });
const naira = (n: number) => NGN.format(n).replace('NGN', '₦').replace(/\s/g, '');

const normTargets = (t: PocketSetup['targets']) => [...t].map((x) => `${x.scope}:${x.scopeId ?? ''}`).sort();

const summarize = (s: PocketSetup) => s.lines.map((l) => ({ categoryId: l.categoryId, amount: l.amount, rates: l.rates ?? null, isOptional: !!l.isOptional }));

/**
 * A short name for a set of classes, in the school's order: a whole section becomes "All Primary",
 * runs like Primary 1, 2, 3 become "Primary 1–3", and anything else is listed.
 */
export function classesLabel(ids: string[], levels: Array<{ id: string; name: string; type: string; isActive: boolean }>): string {
  const chosen = new Set(ids);
  const parts: string[] = [];
  const types = [...new Set(levels.map((l) => l.type))];
  for (const type of types) {
    const inType = levels.filter((l) => l.type === type && (l.isActive || chosen.has(l.id)));
    const picked = inType.filter((l) => chosen.has(l.id));
    if (!picked.length) continue;
    if (picked.length === inType.length && picked.length > 1) {
      parts.push(`All ${type.charAt(0)}${type.slice(1).toLowerCase()}`);
      continue;
    }
    // Consecutive classes that share a name and count up ("JSS 1", "JSS 2") fold into a range.
    const run: Array<{ prefix: string; n: number; name: string }> = [];
    const flush = () => {
      if (!run.length) return;
      if (run.length >= 3) parts.push(`${run[0].prefix}${run[0].n}–${run[run.length - 1].n}`);
      else parts.push(...run.map((r) => r.name));
      run.length = 0;
    };
    for (const l of inType) {
      if (!chosen.has(l.id)) {
        flush();
        continue;
      }
      const m = /^(.*?)(\d+)$/.exec(l.name.trim());
      const cur = m ? { prefix: m[1], n: Number(m[2]), name: l.name } : null;
      const last = run[run.length - 1];
      if (cur && last && last.prefix === cur.prefix && last.n + 1 === cur.n) run.push(cur);
      else {
        flush();
        if (cur) run.push(cur);
        else parts.push(l.name);
      }
    }
    flush();
  }
  return parts.join(', ') || 'Some classes';
}
