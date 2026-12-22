import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';

/**
 * Bud Phase 1, "knows the student": the context pack sent with each Bud reply, built from the
 * school's own data (timetable, what the class was taught, what's due, recent scores) plus Bud's
 * memory of the student and the last few messages. Trimmed to stay small: a richer pack makes
 * every reply cost more Bud tokens.
 */

const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const DAY_MS = 86_400_000;
const DAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'] as const;
const SCHOOL_PART_TTL_MS = 5 * 60_000;
const HISTORY_MESSAGES = 8;

export interface OpenWork {
  title: string;
  subject: string;
  due: string | null;
  questions: string[];
}

/** Where a learner is in school, which sets how Bud explains things. */
export type LearnerStage = 'EARLY' | 'PRIMARY' | 'JSS' | 'SS' | 'TERTIARY';

export interface Learner {
  age: number | null;
  stage: LearnerStage | null;
}

/** Whole years from the date of birth; null when it is missing or implausible for a student. */
export function ageOn(dateOfBirth: Date | null | undefined, now = new Date()): number | null {
  if (!dateOfBirth) return null;
  let age = now.getUTCFullYear() - dateOfBirth.getUTCFullYear();
  const m = now.getUTCMonth() - dateOfBirth.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < dateOfBirth.getUTCDate())) age--;
  return age >= 2 && age <= 40 ? age : null;
}

/** The stage from the class level: its type, then its name (JSS 1, SS 2, Nursery 1...), then its order. */
export function stageOf(level: { type?: string | null; name?: string | null; level?: number | null } | null | undefined): LearnerStage | null {
  if (!level) return null;
  const name = (level.name ?? '').toLowerCase();
  const type = (level.type ?? '').toUpperCase();
  if (type === 'TERTIARY') return 'TERTIARY';
  if (/\b(nursery|kg|kindergarten|creche|pre-?school|reception|playgroup)(?=\b|\d)/.test(name)) return 'EARLY';
  if (/\b(jss|jhs|junior)(?=\b|\d)/.test(name)) return 'JSS';
  if (/\b(sss?|shs|senior)(?=\b|\d)/.test(name)) return 'SS';
  if (type === 'PRIMARY' || /\b(primary|basic|grade|class)(?=\b|\d)/.test(name)) return 'PRIMARY';
  if (type === 'SECONDARY') return level.level != null && level.level > 3 ? 'SS' : 'JSS';
  return null;
}

/** How to pitch an explanation for each stage; read by the model with the rest of the pack. */
const PITCH: Record<LearnerStage, string> = {
  EARLY:
    'Talk like a kind nursery teacher: very short sentences, everyday words, one idea at a time, lots of praise. Use things they can picture (fingers, sweets, toys).',
  PRIMARY:
    'Use short sentences and everyday words; explain any new word straight away. Go one small step at a time with familiar examples (market, family, football), and check understanding with one easy question.',
  JSS:
    'Explain clearly in plain English, introduce the proper subject terms with their meaning, and work examples step by step.',
  SS:
    'Go to exam depth: correct terminology, full working, and WAEC/NECO-style practice where it helps.',
  TERTIARY: 'Explain at university level, with precise terms and references to the underlying ideas.',
};

export interface SchoolPart {
  schoolName: string;
  className: string | null;
  learner: Learner;
  today: string[];
  nextDay: { label: string; lessons: string[] } | null;
  taught: Array<{ subject: string; topic: string; outcomes: string[] }>;
  dueSoon: OpenWork[];
  scores: Array<{ subject: string; title: string; score: string }>;
  termLine: string | null;
}

export interface BudContextPack extends SchoolPart {
  memory: string | null;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  schoolId: string | null;
}

/** Lagos wall-clock parts for `now`. */
export function lagosNow(now = new Date()) {
  const local = new Date(now.getTime() + LAGOS_OFFSET_MS);
  return { dow: local.getUTCDay(), hhmm: local.toISOString().slice(11, 16), date: local.toISOString().slice(0, 10) };
}

/** Words that carry meaning, for matching a question to open graded work. */
function keyWords(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(
      (w: string) => w.length > 2 && !STOP.has(w),
    ),
  );
}
/** Matches no row: keeps the parallel queries typed when the student has no arm or term. */
const NONE = '__none__';
const STOP = new Set<string>(
  'the and for are but not you your with this that what which when where how why who was were has have had from into they them their there then than its can will would should could about answer question please help solve find show explain does did done'.split(' '),
);

/**
 * The open graded work a message looks like: most of a question's key words appear in the message,
 * or the message names the assessment. Returns null when nothing matches.
 */
export function matchOpenWork(message: string, open: OpenWork[]): OpenWork | null {
  const lower = message.toLowerCase();
  const named = open.find((work) => work.title.length > 5 && lower.includes(work.title.toLowerCase()));
  if (named) return named;
  const said = keyWords(message);
  if (said.size < 3) return null;
  for (const work of open) {
    for (const q of work.questions) {
      const words = [...keyWords(q)];
      if (words.length < 4) continue;
      const hit = words.filter((w) => said.has(w)).length;
      if (hit / words.length >= 0.6) return work;
    }
  }
  return null;
}

@Injectable()
export class BudContextService {
  private readonly cache = new Map<string, { at: number; part: SchoolPart; schoolId: string | null }>();

  constructor(private readonly prisma: PrismaService) {}

  async build(studentId: string): Promise<BudContextPack> {
    const [school, profile, recent] = await Promise.all([
      this.schoolPart(studentId),
      this.prisma.budProfile.findUnique({
        where: { studentId },
        select: { memorySummary: true, memoryEnabled: true },
      }),
      this.prisma.budMessage.findMany({
        where: { studentId },
        orderBy: { createdAt: 'desc' },
        take: HISTORY_MESSAGES,
        select: { role: true, content: true },
      }),
    ]);
    const remember = profile?.memoryEnabled !== false;
    return {
      ...school.part,
      schoolId: school.schoolId,
      memory: remember ? profile?.memorySummary ?? null : null,
      history: remember
        ? recent
            .reverse()
            .map((m) => ({ role: m.role === 'bud' ? ('assistant' as const) : ('user' as const), content: m.content.slice(0, 600) }))
        : [],
    };
  }

  /** Drop the cached school part, e.g. after the student moves class. */
  forget(studentId: string) {
    this.cache.delete(studentId);
  }

  private async schoolPart(studentId: string): Promise<{ part: SchoolPart; schoolId: string | null }> {
    const hit = this.cache.get(studentId);
    if (hit && Date.now() - hit.at < SCHOOL_PART_TTL_MS) return hit;

    const enrollment = await this.prisma.enrollment.findFirst({
      where: { studentId, isActive: true },
      orderBy: { updatedAt: 'desc' },
      select: {
        schoolId: true,
        classId: true,
        classArmId: true,
        termId: true,
        school: { select: { name: true } },
        classArm: { select: { name: true, classLevel: { select: { name: true, type: true, level: true } } } },
        class: { select: { name: true, type: true } },
        student: { select: { dateOfBirth: true } },
        classLevel: true,
        term: { select: { name: true, endDate: true, examStart: true, examEnd: true, status: true } },
      },
    });
    const empty: SchoolPart = {
      schoolName: enrollment?.school?.name ?? 'your school',
      className: null,
      learner: {
        age: ageOn(enrollment?.student?.dateOfBirth),
        stage: stageOf(enrollment?.classArm?.classLevel ?? enrollment?.class ?? (enrollment?.classLevel ? { name: enrollment.classLevel } : null)),
      },
      today: [],
      nextDay: null,
      taught: [],
      dueSoon: [],
      scores: [],
      termLine: null,
    };
    if (!enrollment) return this.remember(studentId, empty, null);

    const { schoolId, classArmId, classId, termId } = enrollment;
    const now = new Date();
    const { dow, hhmm } = lagosNow(now);
    const since = new Date(now.getTime() - 21 * DAY_MS);
    const armOrClass = [classArmId && { classArmId }, classId && { classId }, classArmId && { classId: classArmId }].filter(Boolean) as object[];

    const [periods, deliveries, open, graded] = await Promise.all([
      this.prisma.timetablePeriod.findMany({
            where: { classArmId: classArmId ?? NONE, termId: termId ?? NONE, subjectId: { not: null } },
            select: { dayOfWeek: true, startTime: true, endTime: true, subject: { select: { name: true } } },
            orderBy: { startTime: 'asc' },
          }),
      this.prisma.schemeOfWorkWeekDelivery.findMany({
            where: { classArmId: classArmId ?? NONE, status: { in: ['DELIVERED', 'IN_PROGRESS'] }, updatedAt: { gte: since } },
            orderBy: { updatedAt: 'desc' },
            take: 8,
            select: {
              week: {
                select: {
                  topic: true,
                  studentFriendlyOutcomes: true,
                  learningOutcomes: true,
                  schemeOfWork: { select: { subjectId: true, schoolId: true } },
                },
              },
            },
          }),
      armOrClass.length
        ? this.prisma.assessment.findMany({
            where: {
              schoolId,
              status: 'PUBLISHED',
              OR: armOrClass,
              AND: [{ OR: [{ dueDate: null }, { dueDate: { gte: new Date(now.getTime() - DAY_MS) } }] }],
              submissions: { none: { studentId } },
            },
            orderBy: { dueDate: 'asc' },
            take: 6,
            select: {
              title: true,
              dueDate: true,
              subject: { select: { name: true } },
              questions: { select: { text: true }, take: 15 },
            },
          })
        : Promise.resolve([]),
      this.prisma.assessmentSubmission.findMany({
        where: { studentId, status: 'GRADED', totalScore: { not: null } },
        orderBy: { gradedAt: 'desc' },
        take: 6,
        select: { totalScore: true, assessment: { select: { title: true, maxScore: true, subject: { select: { name: true } } } } },
      }),
    ]);

    // Subject names for what was taught (the scheme stores only the id)
    const ownDeliveries = deliveries.filter((d) => d.week.schemeOfWork.schoolId === schoolId);
    const subjectIds = [...new Set(ownDeliveries.map((d) => d.week.schemeOfWork.subjectId))];
    const subjects = subjectIds.length
      ? await this.prisma.subject.findMany({ where: { id: { in: subjectIds } }, select: { id: true, name: true } })
      : [];
    const subjectName = new Map(subjects.map((s) => [s.id, s.name]));

    const lessonsOn = (day: string) =>
      periods
        .filter((p) => p.dayOfWeek === day)
        .map((p) => `${p.startTime}–${p.endTime} ${p.subject?.name ?? 'Lesson'}`);
    const today = lessonsOn(DAYS[dow]);
    let nextDay: SchoolPart['nextDay'] = null;
    for (let i = 1; i <= 7 && !nextDay; i++) {
      const day = DAYS[(dow + i) % 7];
      const lessons = lessonsOn(day);
      if (lessons.length) nextDay = { label: i === 1 ? 'Tomorrow' : day.charAt(0) + day.slice(1).toLowerCase(), lessons };
    }
    const lastEnd = today.length ? periods.filter((p) => p.dayOfWeek === DAYS[dow]).map((p) => p.endTime).sort().pop()! : null;

    const term = enrollment.term;
    const dayStr = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
    const part: SchoolPart = {
      schoolName: enrollment.school?.name ?? 'your school',
      className: enrollment.classArm ? `${enrollment.classArm.classLevel?.name ?? ''} ${enrollment.classArm.name}`.trim() : null,
      learner: empty.learner,
      today: today.length ? [...today, lastEnd && hhmm < lastEnd ? '(school is in session now)' : '(lessons are over for today)'] : [],
      nextDay,
      taught: ownDeliveries.map((d) => ({
        subject: subjectName.get(d.week.schemeOfWork.subjectId) ?? 'Subject',
        topic: d.week.topic,
        outcomes: (d.week.studentFriendlyOutcomes.length ? d.week.studentFriendlyOutcomes : d.week.learningOutcomes).slice(0, 3),
      })),
      dueSoon: open.map((a) => ({
        title: a.title,
        subject: a.subject?.name ?? 'Subject',
        due: dayStr(a.dueDate),
        questions: a.questions.map((q) => q.text).filter(Boolean),
      })),
      scores: graded.map((g) => ({
        subject: g.assessment.subject?.name ?? 'Subject',
        title: g.assessment.title,
        score: `${Number(g.totalScore)}/${Number(g.assessment.maxScore)}`,
      })),
      termLine: term
        ? `${term.name} ends ${dayStr(term.endDate)}${term.examStart ? `; exams ${dayStr(term.examStart)} to ${dayStr(term.examEnd)}` : ''}`
        : null,
    };
    return this.remember(studentId, part, schoolId);
  }

  private remember(studentId: string, part: SchoolPart, schoolId: string | null) {
    const entry = { at: Date.now(), part, schoolId };
    this.cache.set(studentId, entry);
    if (this.cache.size > 5000) this.cache.delete(this.cache.keys().next().value as string);
    return entry;
  }
}

const STAGE_LABEL: Record<LearnerStage, string> = {
  EARLY: 'nursery',
  PRIMARY: 'primary',
  JSS: 'junior secondary',
  SS: 'senior secondary',
  TERTIARY: 'university',
};

/** The pack as the compact text block the model reads. Open-work questions are left out on purpose. */
export function packToText(pack: BudContextPack): string {
  const lines: string[] = [`School: ${pack.schoolName}${pack.className ? `; class ${pack.className}` : ''}.`];
  const { age, stage } = pack.learner ?? { age: null, stage: null };
  if (age != null || stage) {
    const who = [age != null ? `${age} years old` : null, stage ? `${STAGE_LABEL[stage]} stage` : null].filter(Boolean).join(', ');
    lines.push(`Learner: ${who}.`);
    const pitch = stage ? PITCH[stage] : age != null && age <= 11 ? PITCH.PRIMARY : null;
    if (pitch) lines.push(`How to explain: ${pitch}`);
    if ((stage === 'EARLY' || stage === 'PRIMARY') || (age != null && age <= 11)) {
      lines.push(
        'This is a young child: if anything they say suggests they may be unsafe, hurt, frightened or unhappy at home or school, treat it as a safety concern, answer gently, and encourage them to tell a trusted adult.',
      );
    }
  }
  if (pack.termLine) lines.push(`Term: ${pack.termLine}.`);
  if (pack.today.length) lines.push(`Today's lessons: ${pack.today.join('; ')}.`);
  if (pack.nextDay) lines.push(`${pack.nextDay.label}: ${pack.nextDay.lessons.join('; ')}.`);
  if (pack.taught.length) {
    lines.push('Recently taught in class:');
    for (const t of pack.taught) lines.push(`- ${t.subject}: ${t.topic}${t.outcomes.length ? ` (${t.outcomes.join('; ')})` : ''}`);
  }
  if (pack.dueSoon.length) lines.push(`Graded work due: ${pack.dueSoon.map((w) => `${w.subject} "${w.title}"${w.due ? ` by ${w.due}` : ''}`).join('; ')}.`);
  if (pack.scores.length) lines.push(`Recent scores: ${pack.scores.map((s) => `${s.subject} ${s.title} ${s.score}`).join('; ')}.`);
  if (pack.memory) lines.push(`What you remember about this student:\n${pack.memory}`);
  return lines.join('\n');
}
