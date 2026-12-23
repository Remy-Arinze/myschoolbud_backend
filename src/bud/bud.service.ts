import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { BudSubscriptionStatus, StudySessionType } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { AiService } from '../ai/ai.service';
import { BudUsageService } from './bud-usage.service';
import { BudContextService, matchOpenWork, packToText } from './bud-context.service';
import { BudSafetyService, DetectedBy, SAFETY_HELP, keywordSafety, SafetyCategory } from './bud-safety.service';
import { BudModerationService, ModerationKind, PAUSE_KINDS } from './bud-moderation.service';

/** Bud's replies when the moderation check steps in (warm, never shaming). */
export const MODERATION_REPLY = {
  quiet: "Let's keep our chat about learning. What are you studying right now? I can quiz you on something from this week.",
  threat: "I can't help with that. If someone could get hurt, please tell a teacher or a trusted adult today. When you're ready, let's get back to your studies.",
  pause: "Let's take a short break from chatting. Come back in about half an hour and we'll pick up your studies together.",
  fallback: "Let me try that a different way. Which topic are you working on? Tell me and we'll go through it step by step.",
};
/** Three flagged messages within this window pause the chat for PAUSE_MS after the last one. */
export const PAUSE_WINDOW_MS = 10 * 60_000;
export const PAUSE_MS = 30 * 60_000;

/** Paused when the last three flagged messages fall within the window and the last was under PAUSE_MS ago. */
export function isPaused(flaggedTimes: Date[], now = new Date()): boolean {
  if (flaggedTimes.length < 3) return false;
  const [latest, , third] = [...flaggedTimes].sort((a, b) => b.getTime() - a.getTime());
  return latest.getTime() - third.getTime() <= PAUSE_WINDOW_MS && now.getTime() - latest.getTime() < PAUSE_MS;
}

/** Bud rewrites its memory of the student after this many new messages. */
const MEMORY_EVERY = 6;

const RENAME_RE =
  /(?:call you|name you|rename you(?: to)?|your name is|i(?:'| a)?ll call you)\s+["']?([A-Za-z][A-Za-z0-9 _-]{1,30})/i;

@Injectable()
export class BudService {
  private readonly logger = new Logger(BudService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AiService,
    private readonly usage: BudUsageService,
    private readonly context: BudContextService,
    private readonly safety: BudSafetyService,
    private readonly moderation: BudModerationService,
  ) {}

  async getOrCreateProfile(userId: string) {
    const student = await this.requireStudent(userId);
    let profile = await this.prisma.budProfile.findUnique({ where: { studentId: student.id } });
    if (!profile) {
      profile = await this.prisma.budProfile.create({ data: { studentId: student.id } });
    }
    let subscription = await this.prisma.budSubscription.findUnique({
      where: { studentId: student.id },
      include: { plan: true },
    });
    if (!subscription) {
      subscription = await this.startTrial(userId, student.id);
    }
    const dueCards = await this.countDueCards(student.id);
    const todayPlan = await this.getOrBuildTodayPlan(student.id);
    const topics = await this.resolveTopicLabels(student.id, todayPlan?.stableKeys || []);
    const usage = await this.usage.summary(student.id);
    return { profile, subscription, dueCards, todayPlan, topics, usage };
  }

  async chat(userId: string, message: string) {
    const student = await this.requireStudent(userId);
    const rename = RENAME_RE.test(message) ? await this.maybeRenameFromChat(userId, message) : null;
    if (rename && !rename.confirmed) {
      return {
        type: 'rename-confirm',
        companionName: rename.companionName,
        reply: `You can call me ${rename.companionName}. Confirm and I’ll use that name from now on.`,
      };
    }
    if (rename?.confirmed) {
      return {
        type: 'rename-done',
        companionName: rename.companionName,
        reply: `Got it — I’m ${rename.companionName} now. What should we review?`,
      };
    }
    const text = message.trim().slice(0, 2000);
    if (!text) throw new BadRequestException('Type a message for Bud');

    // A short pause after repeated flagged messages (never for a student in crisis): no AI call while paused
    const recentFlags = await this.prisma.budMessage.findMany({
      where: { studentId: student.id, role: 'student', moderation: { in: PAUSE_KINDS }, createdAt: { gte: new Date(Date.now() - PAUSE_WINDOW_MS - PAUSE_MS) } },
      orderBy: { createdAt: 'desc' },
      take: 3,
      select: { createdAt: true },
    });
    if (isPaused(recentFlags.map((f) => f.createdAt))) {
      return { type: 'chat', companionName: null, reply: MODERATION_REPLY.pause, guarded: false, safety: false, paused: true };
    }

    // Everything Bud needs before it can answer, read together (the database is a round trip away),
    // alongside the independent moderation check on the student's message
    const [, { fromBoost }, pack, plan, profile, flaggedKind] = await Promise.all([
      this.assertCanStudy(student.id, { requirePaidChat: true }),
      this.usage.check(student.id),
      this.context.build(student.id),
      this.getOrBuildTodayPlan(student.id),
      this.prisma.budProfile.upsert({ where: { studentId: student.id }, create: { studentId: student.id }, update: {}, select: { companionName: true } }),
      this.moderation.checkStudent(text),
    ]);

    // Declined without calling the tutor model: sexual, hateful, harassing, graphic or illicit (quietly), or a threat
    if (flaggedKind && flaggedKind !== 'SELF_HARM') {
      return this.declineFlagged(student.id, pack.schoolId, profile.companionName, text, flaggedKind);
    }

    const gradedMatch = matchOpenWork(text, pack.dueSoon);
    const { reply, safety, usage, model } = await this.ai.generateBudTutorReply({
      companionName: profile.companionName || 'Bud',
      studentName: student.firstName,
      message: text,
      context: packToText(pack),
      history: pack.history,
      gradedMatch,
    });
    const byKeywords = keywordSafety(text);
    const category: SafetyCategory | null =
      byKeywords ??
      (flaggedKind === 'SELF_HARM' ? 'SELF_HARM' : null) ??
      (safety === 'self_harm' ? 'SELF_HARM' : safety === 'abuse' ? 'ABUSE' : safety === 'other_risk' ? 'OTHER_RISK' : null);
    const detectedBy: DetectedBy = byKeywords ? 'keywords' : flaggedKind === 'SELF_HARM' ? 'safety_check' : 'bud';
    // Bud's own reply is checked too; an unfit reply is never shown
    const shown = (await this.moderation.replyUnfit(reply)) ? MODERATION_REPLY.fallback : reply;
    const finalReply = category ? `${shown}\n\n${SAFETY_HELP}` : shown;
    await Promise.all([
      this.usage.record(student.id, 'CHAT', usage, model, fromBoost),
      this.prisma.budMessage.createMany({
        data: [
          { studentId: student.id, role: 'student', content: text, flagged: !!category, moderation: flaggedKind },
          { studentId: student.id, role: 'bud', content: finalReply },
        ],
      }),
      this.touchStreak(student.id),
      this.prisma.studySession.create({
        data: { studentId: student.id, type: StudySessionType.CHAT, stableKeys: plan.stableKeys, durationSec: 30 },
      }),
    ]);
    // After the reply: the safety alert (logged if it fails) and Bud's memory
    if (category) {
      void this.safety
        .raise({ studentId: student.id, schoolId: pack.schoolId, category, excerpt: text, detectedBy })
        .catch((e) => this.logger.error(`Bud safety flag failed for ${student.id}: ${e?.message || e}`));
    }
    void this.refreshMemory(student.id).catch(() => undefined);
    return {
      type: 'chat',
      companionName: profile.companionName,
      reply: finalReply,
      guarded: !!gradedMatch,
      safety: !!category,
    };
  }

  /** A flagged message: Bud declines kindly, the exchange is kept (for the pause count), and a threat is recorded. */
  private async declineFlagged(studentId: string, schoolId: string | null, companionName: string | null, text: string, kind: ModerationKind) {
    const reply = kind === 'VIOLENCE' ? MODERATION_REPLY.threat : MODERATION_REPLY.quiet;
    await this.prisma.budMessage.createMany({
      data: [
        { studentId, role: 'student', content: text, moderation: kind },
        { studentId, role: 'bud', content: reply },
      ],
    });
    if (kind === 'VIOLENCE') {
      void this.safety
        .recordQuiet({ studentId, schoolId, excerpt: text })
        .catch((e) => this.logger.error(`Bud threat record failed for ${studentId}: ${e?.message || e}`));
    }
    return { type: 'chat', companionName, reply, guarded: false, safety: false };
  }

  /** The student's chat with Bud, oldest first (last 60). */
  async getMessages(userId: string) {
    const student = await this.requireStudent(userId);
    const rows = await this.prisma.budMessage.findMany({
      where: { studentId: student.id },
      orderBy: { createdAt: 'desc' },
      take: 60,
      select: { id: true, role: true, content: true, createdAt: true },
    });
    return rows.reverse();
  }

  async clearMessages(userId: string) {
    const student = await this.requireStudent(userId);
    const { count } = await this.prisma.budMessage.deleteMany({ where: { studentId: student.id } });
    return { cleared: count };
  }

  /** "What Bud knows about me": the memory lines and whether memory is on. */
  async getMemory(userId: string) {
    const student = await this.requireStudent(userId);
    const profile = await this.prisma.budProfile.upsert({
      where: { studentId: student.id },
      create: { studentId: student.id },
      update: {},
      select: { memorySummary: true, memoryEnabled: true, memoryUpdatedAt: true },
    });
    return {
      enabled: profile.memoryEnabled,
      lines: (profile.memorySummary ?? '').split('\n').map((l) => l.replace(/^-\s*/, '').trim()).filter(Boolean),
      updatedAt: profile.memoryUpdatedAt,
    };
  }

  /** Turn memory on/off, replace the lines the student edited, or forget everything (lines: []). */
  async updateMemory(userId: string, body: { enabled?: boolean; lines?: string[] }) {
    const student = await this.requireStudent(userId);
    const data: { memoryEnabled?: boolean; memorySummary?: string | null; memoryUpdatedAt?: Date } = {};
    if (typeof body.enabled === 'boolean') data.memoryEnabled = body.enabled;
    if (Array.isArray(body.lines)) {
      const lines = body.lines.map((l) => String(l).replace(/\s+/g, ' ').trim().slice(0, 200)).filter(Boolean).slice(0, 8);
      data.memorySummary = lines.length ? lines.map((l) => `- ${l}`).join('\n') : null;
      data.memoryUpdatedAt = new Date();
    }
    if (data.memoryEnabled === false) data.memorySummary = null;
    await this.prisma.budProfile.upsert({ where: { studentId: student.id }, create: { studentId: student.id, ...data }, update: data });
    return this.getMemory(userId);
  }

  /** Rewrites Bud's memory once enough new messages have come in. Runs after the reply is sent. */
  private async refreshMemory(studentId: string) {
    const profile = await this.prisma.budProfile.findUnique({
      where: { studentId },
      select: { memoryEnabled: true, memorySummary: true, memoryUpdatedAt: true },
    });
    if (!profile?.memoryEnabled) return;
    const fresh = await this.prisma.budMessage.findMany({
      where: { studentId, flagged: false, ...(profile.memoryUpdatedAt ? { createdAt: { gt: profile.memoryUpdatedAt } } : {}) },
      orderBy: { createdAt: 'asc' },
      take: 20,
      select: { role: true, content: true },
    });
    if (fresh.length < MEMORY_EVERY) return;
    const { memory, usage, model } = await this.ai.updateBudMemory({ previous: profile.memorySummary, messages: fresh });
    await this.prisma.budProfile.update({
      where: { studentId },
      data: { memorySummary: memory || profile.memorySummary, memoryUpdatedAt: new Date() },
    });
    await this.usage.record(studentId, 'MEMORY', usage, model, false);
  }

  async maybeRenameFromChat(userId: string, message: string) {
    const match = message.match(RENAME_RE);
    if (!match) return null;
    const name = match[1].trim();
    const { profile } = await this.getOrCreateProfile(userId);
    if (profile.pendingRename === name) {
      const updated = await this.prisma.budProfile.update({
        where: { id: profile.id },
        data: { companionName: name, pendingRename: null },
      });
      return { confirmed: true, companionName: updated.companionName };
    }
    await this.prisma.budProfile.update({
      where: { id: profile.id },
      data: { pendingRename: name },
    });
    return { confirmed: false, companionName: name };
  }

  async confirmRename(userId: string) {
    const { profile } = await this.getOrCreateProfile(userId);
    if (!profile.pendingRename) throw new BadRequestException('No pending rename');
    return this.prisma.budProfile.update({
      where: { id: profile.id },
      data: { companionName: profile.pendingRename, pendingRename: null },
    });
  }

  async getTodayReview(userId: string) {
    const student = await this.requireStudent(userId);
    await this.assertCanStudy(student.id, { allowFreeCards: true });
    const plan = await this.getOrBuildTodayPlan(student.id);
    const topics = await this.resolveTopicLabels(student.id, plan.stableKeys || []);
    const decks = await this.prisma.studyDeck.findMany({
      where: { studentId: student.id, stableKey: { in: plan.stableKeys } },
      include: { cards: { include: { reviews: true } } },
    });
    return { plan, decks, topics };
  }

  async rateCard(userId: string, cardId: string, rating: number) {
    const student = await this.requireStudent(userId);
    await this.assertCanStudy(student.id, { allowFreeCards: true });
    const card = await this.prisma.studyCard.findFirst({
      where: { id: cardId, deck: { studentId: student.id } },
      include: { reviews: true },
    });
    if (!card) throw new NotFoundException('Card not found');
    const prev = card.reviews[0];
    const next = this.fsrs(prev, rating);
    const review = await this.prisma.cardReview.upsert({
      where: { cardId },
      create: { cardId, ...next, lastRating: rating, lastReviewedAt: new Date() },
      update: { ...next, lastRating: rating, lastReviewedAt: new Date() },
    });
    await this.touchStreak(student.id);
    await this.prisma.studySession.create({
      data: {
        studentId: student.id,
        type: StudySessionType.FLASHCARDS,
        durationSec: 20,
        stableKeys: card.stableKey ? [card.stableKey] : [],
      },
    });
    return review;
  }

  async generateDeckForWeek(userId: string, weekId: string) {
    const student = await this.requireStudent(userId);
    await this.assertCanStudy(student.id, { requirePaidChat: false });
    const paid = await this.prisma.budSubscription.findUnique({ where: { studentId: student.id } });
    const metered =
      !!paid && (paid.status === BudSubscriptionStatus.ACTIVE || paid.status === BudSubscriptionStatus.TRIAL);
    const { fromBoost } = metered ? await this.usage.check(student.id) : { fromBoost: false };
    const week = await this.prisma.schemeOfWorkWeek.findUnique({
      where: { id: weekId },
      include: { topics: true, schemeOfWork: true },
    });
    if (!week) throw new NotFoundException('Week not found');
    const outcomes = week.studentFriendlyOutcomes?.length
      ? week.studentFriendlyOutcomes
      : week.learningOutcomes;
    const topic = `${week.topic}. Outcomes: ${outcomes.join('; ')}`;
    const { data, usage } = await this.ai.generateFlashcards({
      topic,
      subject: 'Scheme of work',
      gradeLevel: 'student',
      count: 12,
    });
    if (metered) await this.usage.record(student.id, 'DECK', usage, usage?.model ?? 'unknown', fromBoost);
    const raw: any = data;
    const cards = Array.isArray(raw) ? raw : raw?.cards || raw?.flashcards || [];
    const deck = await this.prisma.studyDeck.create({
      data: {
        studentId: student.id,
        subjectId: week.schemeOfWork.subjectId,
        schemeWeekId: week.id,
        stableKey: week.topics[0]?.stableKey,
        title: week.topic,
        cards: {
          create: cards.slice(0, 15).map((c: any) => ({
            front: c.front || c.question || c.term || String(c),
            back: c.back || c.answer || c.definition || '',
            stableKey: week.topics[0]?.stableKey,
          })),
        },
      },
      include: { cards: true },
    });
    for (const card of deck.cards) {
      await this.prisma.cardReview.create({
        data: { cardId: card.id, dueAt: new Date() },
      });
    }
    return deck;
  }

  async recordSession(userId: string, type: StudySessionType, stableKeys: string[], durationSec = 60) {
    const student = await this.requireStudent(userId);
    await this.touchStreak(student.id);
    return this.prisma.studySession.create({
      data: { studentId: student.id, type, stableKeys, durationSec },
    });
  }


  private fsrs(prev: { stability: number; difficulty: number; reps: number; lapses: number } | undefined, rating: number) {
    const reps = (prev?.reps || 0) + 1;
    const lapses = rating === 1 ? (prev?.lapses || 0) + 1 : prev?.lapses || 0;
    const difficulty = Math.min(10, Math.max(1, (prev?.difficulty || 5) + (rating <= 2 ? 0.8 : -0.3)));
    const stability = Math.max(0.3, (prev?.stability || 0.5) * (rating >= 3 ? 1.8 : 0.6));
    const days = rating === 1 ? 0.01 : rating === 2 ? 1 : rating === 3 ? Math.max(1, stability) : Math.max(2, stability * 2);
    const dueAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    return { stability, difficulty, reps, lapses, dueAt };
  }

  private async resolveTopicLabels(studentId: string, stableKeys: string[]) {
    const unique = [...new Set(stableKeys.filter(Boolean))];
    if (!unique.length) return [];
    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: { enrollments: { where: { isActive: true }, take: 1 } },
    });
    const schoolId = student?.enrollments[0]?.schoolId;
    const rows = await this.prisma.schemeOfWorkWeekTopic.findMany({
      where: {
        stableKey: { in: unique },
        ...(schoolId ? { week: { schemeOfWork: { schoolId } } } : {}),
      },
      include: { week: { select: { topic: true } } },
    });
    const labels = new Map<string, string>();
    for (const row of rows) {
      const label = row.week.topic?.trim();
      if (label && !labels.has(row.stableKey)) labels.set(row.stableKey, label);
    }
    return unique
      .filter((stableKey) => labels.has(stableKey))
      .map((stableKey) => ({ stableKey, label: labels.get(stableKey)! }));
  }

  private async countDueCards(studentId: string) {
    return this.prisma.cardReview.count({
      where: { card: { deck: { studentId } }, dueAt: { lte: new Date() } },
    });
  }

  private async getOrBuildTodayPlan(studentId: string) {
    const day = new Date();
    day.setHours(0, 0, 0, 0);
    const existing = await this.prisma.dailyReviewPlan.findUnique({
      where: { studentId_date: { studentId, date: day } },
    });
    if (existing) return existing;

    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: { enrollments: { where: { isActive: true }, take: 1 } },
    });
    const armId = student?.enrollments[0]?.classArmId;
    const schoolId = student?.enrollments[0]?.schoolId;
    const keys: string[] = [];
    if (armId && schoolId) {
      const deliveries = await this.prisma.schemeOfWorkWeekDelivery.findMany({
        where: { classArmId: armId, status: { in: ['DELIVERED', 'IN_PROGRESS'] } },
        include: { week: { include: { topics: true, schemeOfWork: true } } },
        take: 12,
        orderBy: { updatedAt: 'desc' },
      });
      for (const d of deliveries) {
        if (d.week.schemeOfWork.schoolId === schoolId) {
          keys.push(...d.week.topics.map((t) => t.stableKey));
        }
      }
    }
    return this.prisma.dailyReviewPlan.create({
      data: { studentId, date: day, stableKeys: [...new Set(keys)] },
    });
  }

  private async touchStreak(studentId: string) {
    const profile = await this.prisma.budProfile.findUnique({ where: { studentId } });
    if (!profile) return;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const last = profile.lastStudyDate ? new Date(profile.lastStudyDate) : null;
    last?.setHours(0, 0, 0, 0);
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const streak =
      last && last.getTime() === today.getTime()
        ? profile.streakCount
        : last && last.getTime() === yesterday.getTime()
          ? profile.streakCount + 1
          : 1;
    await this.prisma.budProfile.update({
      where: { id: profile.id },
      data: { streakCount: streak, lastStudyDate: new Date() },
    });
  }

  private async startTrial(userId: string, studentId: string) {
    const trial = await this.prisma.budPlan.findUnique({ where: { slug: 'bud-trial' } });
    if (!trial) return null;
    const end = new Date();
    end.setDate(end.getDate() + 7);
    return this.prisma.budSubscription.create({
      data: {
        userId,
        studentId,
        planId: trial.id,
        status: BudSubscriptionStatus.TRIAL,
        endDate: end,
        aiCredits: trial.aiCredits,
      },
      include: { plan: true },
    });
  }

  private async assertCanStudy(studentId: string, opts: { allowFreeCards?: boolean; requirePaidChat?: boolean }) {
    const sub = await this.prisma.budSubscription.findUnique({
      where: { studentId },
      include: { plan: true },
    });
    const active =
      sub &&
      (sub.status === BudSubscriptionStatus.ACTIVE || sub.status === BudSubscriptionStatus.TRIAL) &&
      (!sub.endDate || sub.endDate > new Date());
    if (opts.requirePaidChat) {
      if (active && sub.plan?.chatEnabled) return;
      throw new ForbiddenException('Subscribe to Bud to chat. Trial is cards-only.');
    }
    if (active) return;
    if (opts.allowFreeCards) {
      const todayCount = await this.prisma.studySession.count({
        where: {
          studentId,
          type: StudySessionType.FLASHCARDS,
          createdAt: { gte: new Date(new Date().setHours(0, 0, 0, 0)) },
        },
      });
      if (todayCount >= 5) throw new ForbiddenException('Free daily review limit reached. Subscribe to continue.');
      return;
    }
    throw new ForbiddenException('Subscribe to Bud to continue');
  }

  private async requireStudent(userId: string) {
    const student = await this.prisma.student.findUnique({ where: { userId } });
    if (!student) throw new ForbiddenException('Student profile required');
    return student;
  }
}
