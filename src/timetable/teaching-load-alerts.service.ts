import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { planAccess } from '../subscriptions/plan-access';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { PermissionResource, PermissionType } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { TeachingBoardService } from './teaching-board.service';
import type { analyzeTeachingLoad } from './teaching-load';

type TeachingLoadAnalysis = ReturnType<typeof analyzeTeachingLoad>;

import { TEACHING_LOAD_CHANGED } from './teaching-load.events';

export { TEACHING_LOAD_CHANGED };

type Kind = 'PRIMARY' | 'SECONDARY';
const LINK = '/dashboard/school/subjects?view=teachers';
/** Saves often come in bursts (several edits in a minute); alert once, after it settles. */
const SETTLE_MS = 8000;

/**
 * Teaching load alerts. Advisory, like the rest of load: nothing is blocked.
 *
 * - After a save: admins who can change subjects or the timetable hear when a teacher newly
 *   goes over their weekly limit. One grouped notification; never repeated for the same
 *   teacher until they drop back under and go over again. Allowed overloads don't alert.
 * - Monday morning (and the first week of a term): a short digest to those admins and the
 *   owner, only when something needs attention.
 */
@Injectable()
export class TeachingLoadAlertsService implements OnModuleDestroy {
  private readonly logger = new Logger(TeachingLoadAlertsService.name);
  private readonly pending = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly board: TeachingBoardService,
    private readonly notifications: NotificationService,
  ) {}

  onModuleDestroy() {
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
  }

  @OnEvent(TEACHING_LOAD_CHANGED)
  onLoadChanged(payload: { schoolId?: string }) {
    const schoolId = payload?.schoolId;
    if (!schoolId) return;
    clearTimeout(this.pending.get(schoolId));
    this.pending.set(
      schoolId,
      setTimeout(() => {
        this.pending.delete(schoolId);
        this.checkAfterSave(schoolId).catch((e) => this.logger.warn(`Load alert failed for ${schoolId}: ${e?.message || e}`));
      }, SETTLE_MS),
    );
  }

  /** Compare who is over now with who we already told people about. */
  async checkAfterSave(schoolId: string) {
    // Alerts and digests are a paid extra; the teaching-load card itself always shows
    if (!(await planAccess(this.prisma, schoolId)).paidExtras) return;
    const [analyses, policy, people] = await Promise.all([
      this.analyses(schoolId),
      this.prisma.timetablePolicy.findUnique({ where: { schoolId }, select: { loadAlertedTeacherIds: true } }),
      this.recipients(schoolId),
    ]);
    const over = new Map<string, { name: string; lessons: number; limit: number; kind: Kind }>();
    for (const { kind, analysis, names } of analyses) {
      for (const t of analysis.teachers) {
        if (t.state === 'OVER') over.set(t.teacherId, { name: names.get(t.teacherId) ?? 'A teacher', lessons: t.planned, limit: t.max, kind });
      }
    }
    const already = new Set(policy?.loadAlertedTeacherIds ?? []);
    const fresh = [...over].filter(([id]) => !already.has(id)).map(([, v]) => v);
    const nowIds = [...over.keys()].sort();
    const changed = nowIds.length !== already.size || nowIds.some((id) => !already.has(id));
    if (changed) {
      await this.prisma.timetablePolicy.upsert({
        where: { schoolId },
        create: { schoolId, loadAlertedTeacherIds: nowIds },
        update: { loadAlertedTeacherIds: nowIds },
      });
    }
    if (!fresh.length) return { alerted: 0 };

    for (const kind of ['SECONDARY', 'PRIMARY'] as Kind[]) {
      const group = fresh.filter((f) => f.kind === kind);
      const userIds = people.instant(kind);
      if (!group.length || !userIds.length) continue;
      const title = group.length === 1 ? `${group[0].name} has too many lessons` : `${group.length} teachers have too many lessons`;
      const body =
        group.length === 1
          ? `${group[0].name} now teaches ${group[0].lessons} lessons a week. Their weekly limit is ${group[0].limit}. See Who teaches for ways to share the load, or allow it with a reason.`
          : `${group
              .slice(0, 4)
              .map((g) => `${g.name} (${g.lessons} of ${g.limit})`)
              .join(', ')}${group.length > 4 ? ` and ${group.length - 4} more` : ''}. See Who teaches for ways to share the load.`;
      await this.notifications.notifyUsers(userIds, {
        schoolId,
        role: 'SCHOOL_ADMIN',
        type: 'TEACHING_LOAD_OVER',
        title,
        body,
        link: LINK,
        metadata: { teachers: group.map((g) => g.name) },
      });
    }
    return { alerted: fresh.length };
  }

  /** Monday 7am Lagos. Quiet when there is nothing to say. */
  @Cron('0 7 * * 1', { timeZone: 'Africa/Lagos' })
  async weeklyDigest() {
    const schools = await this.prisma.school.findMany({ where: { isActive: true }, select: { id: true } });
    for (const s of schools) {
      try {
        await this.digestFor(s.id);
      } catch (e: any) {
        this.logger.warn(`Load digest failed for ${s.id}: ${e?.message || e}`);
      }
    }
  }

  async digestFor(schoolId: string, now = new Date()) {
    // Alerts and digests are a paid extra; the teaching-load card itself always shows
    if (!(await planAccess(this.prisma, schoolId)).paidExtras) return;
    const [analyses, people, term] = await Promise.all([
      this.analyses(schoolId),
      this.recipients(schoolId),
      this.prisma.term.findFirst({
        where: { status: 'ACTIVE', academicSession: { schoolId, status: 'ACTIVE' } },
        select: { name: true, startDate: true },
      }),
    ]);
    const termStart = !!term && now.getTime() - term.startDate.getTime() < 7 * 86_400_000 && now >= term.startDate;
    let sent = 0;
    for (const { kind, analysis } of analyses) {
      const s = analysis.summary;
      if (!s.over && !s.teachersNeeded && !(termStart && s.overApproved)) continue;
      const userIds = people.digest(kind);
      if (!userIds.length) continue;
      const lines: string[] = [];
      if (s.over) lines.push(`${s.over} teacher${s.over === 1 ? ' has' : 's have'} more lessons than their weekly limit.`);
      if (s.overApproved) lines.push(`${s.overApproved} teacher${s.overApproved === 1 ? ' is' : 's are'} over, but allowed.`);
      if (s.teachersNeeded)
        lines.push(`${s.uncoveredLessons} lessons a week have no one to teach them, about ${s.teachersNeeded} more teacher${s.teachersNeeded === 1 ? '' : 's'}.`);
      if (s.under) lines.push(`${s.under} teacher${s.under === 1 ? ' has' : 's have'} free time to take more.`);
      const section = analyses.length > 1 ? (kind === 'PRIMARY' ? ' (primary)' : ' (secondary)') : '';
      await this.notifications.notifyUsers(userIds, {
        schoolId,
        role: 'SCHOOL_ADMIN',
        type: 'TEACHING_LOAD_DIGEST',
        title: termStart ? `Start of ${term!.name}: teaching load${section}` : `Teaching load this week${section}`,
        body: lines.join(' '),
        link: LINK,
        metadata: { ...s, kind },
      });
      sent++;
    }
    return { sent };
  }

  private async analyses(schoolId: string) {
    const kinds: Kind[] = ['SECONDARY', 'PRIMARY'];
    const counts = await Promise.all(kinds.map((k) => this.prisma.classLevel.count({ where: { schoolId, type: k, isActive: true } })));
    const active = kinds.filter((_, i) => counts[i] > 0);
    const boards = await Promise.all(active.map((k) => this.board.getBoard(schoolId, k)));
    return boards.map((b, i) => ({
      kind: active[i],
      analysis: b.analysis as TeachingLoadAnalysis,
      names: new Map(b.teachers.map((t) => [t.id, t.name])),
    }));
  }

  /**
   * Instant alerts: principals and anyone who can change subjects or the timetable, but not the
   * owner (they get the digest), unless the owner is the only one who would hear it.
   * Admins scoped to one section only hear about that section.
   */
  async recipients(schoolId: string) {
    const admins = await this.prisma.schoolAdmin.findMany({
      where: { schoolId },
      select: {
        userId: true,
        accessTier: true,
        isOwner: true,
        schoolType: true,
        permissions: {
          where: {
            permission: {
              resource: { in: [PermissionResource.SUBJECTS, PermissionResource.TIMETABLES] },
              type: { in: [PermissionType.WRITE, PermissionType.ADMIN] },
            },
          },
          select: { id: true },
          take: 1,
        },
      },
    });
    const inSection = (a: (typeof admins)[number], kind: Kind) => !a.schoolType || a.schoolType === kind;
    const canAct = (a: (typeof admins)[number]) => a.accessTier === 'PRINCIPAL' || a.permissions.length > 0;
    const uniq = (ids: string[]) => [...new Set(ids.filter(Boolean))];
    return {
      instant: (kind: Kind) => {
        const actors = admins.filter((a) => inSection(a, kind) && canAct(a));
        const notOwner = actors.filter((a) => !a.isOwner);
        return uniq((notOwner.length ? notOwner : actors).map((a) => a.userId));
      },
      digest: (kind: Kind) => uniq(admins.filter((a) => inSection(a, kind) && (canAct(a) || a.isOwner)).map((a) => a.userId)),
    };
  }
}
