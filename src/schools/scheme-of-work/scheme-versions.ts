import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma, PrismaClient, SchemeOfWorkStatus } from '@prisma/client';
import { schemeActiveKey } from '../../common/utils/topic-stable-key.util';

/**
 * Versions of a published scheme. A published scheme is never edited in place: an edit goes into a
 * draft copy (replacesSchemeId → the live one, no activeKey). Teachers keep the live scheme until
 * the copy is published; then it takes the live one's place and keeps every taught mark, matched by
 * week number. The old version is archived with its history.
 */

type Tx = Prisma.TransactionClient | PrismaClient;

/** A version still waiting: a draft or approved copy of a live scheme */
export const WAITING_VERSION: Prisma.SchemeOfWorkWhereInput = {
  replacesSchemeId: { not: null },
  activeKey: null,
  status: { in: [SchemeOfWorkStatus.DRAFT, SchemeOfWorkStatus.APPROVED] },
};

/** Add to a lookup that picks the one scheme to show for a class, so a waiting version never stands in for the live one */
export const NOT_WAITING_VERSION: Prisma.SchemeOfWorkWhereInput = { NOT: WAITING_VERSION };

export function isWaitingVersion(s: { replacesSchemeId: string | null; activeKey: string | null; status: SchemeOfWorkStatus }) {
  return !!s.replacesSchemeId && !s.activeKey && (s.status === SchemeOfWorkStatus.DRAFT || s.status === SchemeOfWorkStatus.APPROVED);
}

/** The waiting version of a live scheme, if there is one */
export function findWaitingVersion(db: Tx, liveId: string) {
  return db.schemeOfWork.findFirst({ where: { replacesSchemeId: liveId, ...WAITING_VERSION }, select: { id: true, status: true } });
}

/**
 * The draft to edit instead of a published scheme: its waiting version, or a new copy of it
 * (every week, topic link and date; never taught marks).
 */
export async function versionToEdit(db: PrismaClient, liveId: string): Promise<string> {
  const waiting = await findWaitingVersion(db, liveId);
  if (waiting) return waiting.id;

  const live = await db.schemeOfWork.findUnique({
    where: { id: liveId },
    include: { weeks: { orderBy: { weekNumber: 'asc' }, include: { topics: { orderBy: { order: 'asc' } } } } },
  });
  if (!live) throw new NotFoundException('Scheme not found');
  if (live.status !== SchemeOfWorkStatus.PUBLISHED) throw new BadRequestException('Only a published scheme gets a new version.');

  return db.$transaction(async (tx) => {
    const copy = await tx.schemeOfWork.create({
      data: {
        schoolId: live.schoolId,
        subjectId: live.subjectId,
        termId: live.termId,
        classLevelId: live.classLevelId,
        classArmId: live.classArmId,
        classId: live.classId,
        generationMode: live.generationMode,
        agoraCurriculumId: live.agoraCurriculumId,
        agoraCurriculumVersion: live.agoraCurriculumVersion,
        schoolCurriculumId: live.schoolCurriculumId,
        copiedFromSchemeId: live.copiedFromSchemeId,
        status: SchemeOfWorkStatus.DRAFT,
        activeKey: null,
        replacesSchemeId: live.id,
        generatedAt: new Date(),
      },
    });
    for (const w of live.weeks) {
      await tx.schemeOfWorkWeek.create({
        data: {
          schemeOfWorkId: copy.id,
          weekNumber: w.weekNumber,
          order: w.order,
          calendarStartDate: w.calendarStartDate,
          calendarEndDate: w.calendarEndDate,
          topic: w.topic,
          subTopics: w.subTopics,
          learningOutcomes: w.learningOutcomes,
          studentFriendlyOutcomes: w.studentFriendlyOutcomes,
          suggestedActivities: w.suggestedActivities,
          resources: w.resources,
          assessmentType: w.assessmentType,
          teacherNotes: w.teacherNotes,
          topics: { create: w.topics.map((t) => ({ agoraTopicId: t.agoraTopicId, schoolTopicId: t.schoolTopicId, stableKey: t.stableKey, order: t.order })) },
        },
      });
    }
    return copy.id;
  });
}

/**
 * Publish a waiting version: archive the live scheme, put the version in its place and carry the
 * taught marks across by week number. Weeks the version dropped keep their history on the old one.
 */
export async function swapInVersion(db: PrismaClient, versionId: string, userId: string) {
  const version = await db.schemeOfWork.findUnique({
    where: { id: versionId },
    include: { weeks: { select: { id: true, weekNumber: true, assessmentType: true } } },
  });
  if (!version?.replacesSchemeId) throw new BadRequestException('This is not a new version of a scheme.');
  const live = await db.schemeOfWork.findUnique({
    where: { id: version.replacesSchemeId },
    include: { weeks: { include: { deliveries: true } } },
  });

  const now = new Date();
  const key = version.classLevelId ? schemeActiveKey(version.schoolId, version.subjectId, version.termId!, version.classLevelId) : null;
  const newWeekByNumber = new Map(version.weeks.filter((w) => w.assessmentType !== 'CATCH_UP').map((w) => [w.weekNumber, w.id]));
  const oldToNew = new Map<string, string>();
  for (const w of live?.weeks ?? []) {
    const to = newWeekByNumber.get(w.weekNumber);
    if (to) oldToNew.set(w.id, to);
  }

  await db.$transaction(async (tx) => {
    // The live scheme gives up its slot first (activeKey is unique)
    if (live && live.status !== SchemeOfWorkStatus.ARCHIVED) {
      await tx.schemeOfWork.update({
        where: { id: live.id },
        data: { status: SchemeOfWorkStatus.ARCHIVED, activeKey: null, archivedAt: now, archivedBy: userId },
      });
    }
    await tx.schemeOfWork.update({
      where: { id: version.id },
      data: { status: SchemeOfWorkStatus.PUBLISHED, activeKey: live?.activeKey ?? key, publishedAt: now, publishedBy: userId },
    });
    if (!live) return;

    // Taught marks follow the week number
    for (const w of live.weeks) {
      const to = oldToNew.get(w.id);
      if (!to) continue;
      if (w.isDelivered) {
        await tx.schemeOfWorkWeek.update({
          where: { id: to },
          data: {
            isDelivered: true,
            deliveredAt: w.deliveredAt,
            deliveredBy: w.deliveredBy,
            deliveryNote: w.deliveryNote,
            catchUpReason: w.catchUpReason,
            lessonNoteUrl: w.lessonNoteUrl,
            lessonNotePublicId: w.lessonNotePublicId,
            lessonNoteFileName: w.lessonNoteFileName,
            deliveryConfidence: w.deliveryConfidence,
            privateTeacherNotes: w.privateTeacherNotes,
          },
        });
      }
      if (w.deliveries.length) {
        await tx.schemeOfWorkWeekDelivery.createMany({
          data: w.deliveries.map((d) => ({
            weekId: to,
            classArmId: d.classArmId,
            classId: d.classId,
            teacherId: d.teacherId,
            status: d.status,
            deliveredAt: d.deliveredAt,
            deliveryNote: d.deliveryNote,
            catchUpReason: d.catchUpReason,
            lessonNoteUrl: d.lessonNoteUrl,
            lessonNotePublicId: d.lessonNotePublicId,
            lessonNoteFileName: d.lessonNoteFileName,
            deliveryConfidence: d.deliveryConfidence,
            combinedIntoWeekId: d.combinedIntoWeekId ? (oldToNew.get(d.combinedIntoWeekId) ?? null) : null,
          })),
          skipDuplicates: true,
        });
      }
    }
    // Teachers' suggestions follow the scheme to its new version (open ones on a week that still exists)
    const open = await tx.schemeWeekSuggestion.findMany({ where: { schemeId: live.id, resolvedAt: null }, select: { id: true, weekId: true } });
    for (const sug of open) {
      const to = oldToNew.get(sug.weekId);
      if (to) await tx.schemeWeekSuggestion.update({ where: { id: sug.id }, data: { weekId: to, schemeId: version.id } });
    }
  });
  return { id: version.id, replaced: live?.id ?? null };
}
