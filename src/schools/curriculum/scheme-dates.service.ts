import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { OnEvent } from '@nestjs/event-emitter';
import { PrismaService } from '../../database/prisma.service';
import { SchemeSpineService } from './scheme-spine.service';
import { CATCH_UP_ASSESSMENT, flattenPackedWeekTopic } from './scheme-calendar-packer.util';

import { CALENDAR_CHANGED_EVENT, type CalendarChanged } from '../../common/events/calendar-changed';

type Week = { id: string; weekNumber: number; calendarStartDate: Date | null; calendarEndDate: Date | null; assessmentType: string | null; _count: { deliveries: number } };
type Range = { weekNumber: number; start: Date; end: Date };

const TEMP = 1000;
const same = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

/**
 * What re-dating a scheme needs: teaching weeks keep their order, content and delivery marks and
 * take the term's teaching weeks in turn; catch-up weeks fill whatever is left (added or removed);
 * teaching weeks that no longer fit get no dates and show as outside the calendar.
 */
export function realignPlan(weeks: Week[], ranges: Range[], termEnd: Date) {
  const sorted = [...weeks].sort((a, b) => a.weekNumber - b.weekNumber);
  const teaching = sorted.filter((w) => w.assessmentType !== CATCH_UP_ASSESSMENT);
  const catchUp = sorted.filter((w) => w.assessmentType === CATCH_UP_ASSESSMENT);
  const clip = (r?: Range) => (r ? { start: r.start, end: r.end > termEnd ? termEnd : r.end } : { start: null, end: null });

  const updates: Array<{ id: string; weekNumber: number; start: Date | null; end: Date | null }> = teaching.map((w, i) => {
    const r = clip(ranges[i]);
    return { id: w.id, weekNumber: i + 1, start: r.start, end: r.end };
  });
  const spare = ranges.slice(teaching.length);
  const keepCatchUp = catchUp.slice(0, spare.length);
  keepCatchUp.forEach((w, i) => {
    const r = clip(spare[i]);
    updates.push({ id: w.id, weekNumber: teaching.length + i + 1, start: r.start, end: r.end });
  });
  const create = spare.slice(keepCatchUp.length).map((r, i) => ({ weekNumber: teaching.length + keepCatchUp.length + i + 1, ...clip(r) }));
  const remove = catchUp.slice(spare.length).map((w) => w.id);

  const byId = new Map(sorted.map((w) => [w.id, w]));
  const changed = updates.filter((u) => {
    const w = byId.get(u.id)!;
    return w.weekNumber !== u.weekNumber || !same(w.calendarStartDate, u.start) || !same(w.calendarEndDate, u.end);
  });
  const renumber = updates.some((u) => byId.get(u.id)!.weekNumber !== u.weekNumber) || remove.length > 0;
  return { updates, changed, create, remove, renumber, nothingToDo: !changed.length && !create.length && !remove.length };
}

@Injectable()
export class SchemeDatesService {
  private readonly logger = new Logger(SchemeDatesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly spine: SchemeSpineService,
  ) {}

  /** One re-date at a time per school, so a quick add-then-remove of a holiday can't interleave. */
  private readonly queues = new Map<string, Promise<unknown>>();

  @OnEvent(CALENDAR_CHANGED_EVENT, { async: true })
  onCalendarChanged(e: CalendarChanged) {
    const prev = this.queues.get(e.schoolId) ?? Promise.resolve();
    const next = prev.then(() => this.realignSchool(e)).catch((err) => this.logger.error(`Re-dating schemes for ${e.schoolId} failed: ${(err as Error).message}`));
    this.queues.set(e.schoolId, next);
    void next.finally(() => {
      if (this.queues.get(e.schoolId) === next) this.queues.delete(e.schoolId);
    });
    return next;
  }

  private async realignSchool(e: CalendarChanged) {
    const terms = await this.prisma.term.findMany({
      where: {
        academicSession: { schoolId: e.schoolId },
        ...(e.termIds?.length ? { id: { in: e.termIds } } : { status: { in: ['ACTIVE', 'DRAFT'] } }),
      },
      select: { id: true },
    });
    for (const t of terms) await this.realignTerm(e.schoolId, t.id);
  }

  /** Re-date every live scheme in a term. Returns how many schemes changed. */
  async realignTerm(schoolId: string, termId: string) {
    const schemes = await this.prisma.schemeOfWork.findMany({
      where: { schoolId, termId, status: { in: ['DRAFT', 'APPROVED', 'PUBLISHED'] } },
      select: {
        id: true,
        weeks: { select: { id: true, weekNumber: true, calendarStartDate: true, calendarEndDate: true, assessmentType: true, _count: { select: { deliveries: true } } } },
      },
    });
    if (!schemes.length) return 0;
    let ranges: Range[];
    let termEnd: Date;
    try {
      const built = await this.spine.buildWeekRanges(schoolId, termId);
      ranges = built.ranges;
      termEnd = built.term.endDate;
    } catch {
      return 0; // a term with no teaching weeks: leave the schemes as they are
    }

    // All schemes' writes go out as a handful of statements (the DB is a round trip away)
    const remove: string[] = [];
    const moved: Array<{ id: string; weekNumber: number; start: Date | null; end: Date | null }> = [];
    const renumbered: string[] = [];
    const create: Prisma.SchemeOfWorkWeekCreateManyInput[] = [];
    let changed = 0;
    for (const s of schemes) {
      const plan = realignPlan(s.weeks, ranges, termEnd);
      if (plan.nothingToDo) continue;
      changed++;
      remove.push(...plan.remove);
      const writes = plan.renumber ? plan.updates : plan.changed;
      moved.push(...writes);
      if (plan.renumber) renumbered.push(...writes.map((u) => u.id));
      for (const c of plan.create) {
        create.push({
          schemeOfWorkId: s.id,
          weekNumber: c.weekNumber,
          order: c.weekNumber,
          calendarStartDate: c.start,
          calendarEndDate: c.end,
          ...flattenPackedWeekTopic({ weekNumber: c.weekNumber, calendarStartDate: c.start, calendarEndDate: c.end, slotKind: 'CATCH_UP', topics: [] }),
        });
      }
    }
    if (!changed) return 0;

    const ops: Prisma.PrismaPromise<unknown>[] = [];
    if (remove.length) ops.push(this.prisma.schemeOfWorkWeek.deleteMany({ where: { id: { in: remove } } }));
    // Step weeks out of the way first so (scheme, week number) never collides mid-update
    if (renumbered.length) {
      ops.push(this.prisma.schemeOfWorkWeek.updateMany({ where: { id: { in: renumbered } }, data: { weekNumber: { increment: TEMP } } }));
    }
    if (moved.length) {
      const rows = Prisma.join(moved.map((u) => Prisma.sql`(${u.id}, ${u.weekNumber}::int, ${u.start}::timestamp(3), ${u.end}::timestamp(3))`));
      ops.push(this.prisma.$executeRaw`
        UPDATE "SchemeOfWorkWeek" AS w
        SET "weekNumber" = v.n, "order" = v.n, "calendarStartDate" = v.s, "calendarEndDate" = v.e, "updatedAt" = NOW()
        FROM (VALUES ${rows}) AS v(id, n, s, e)
        WHERE w.id = v.id`);
    }
    if (create.length) ops.push(this.prisma.schemeOfWorkWeek.createMany({ data: create }));
    await this.prisma.$transaction(ops);

    this.logger.log(`Re-dated ${changed} scheme(s) in term ${termId}`);
    return changed;
  }
}
