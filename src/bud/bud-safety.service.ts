import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { NotificationInboxService } from '../notification/notification-inbox.service';
import { EmailService } from '../email/email.service';
import { STUDENT_SAFETY_INSIGHT } from '../ai/lois-insight-access';

export type SafetyCategory = 'SELF_HARM' | 'ABUSE' | 'OTHER_RISK';

/**
 * First-person phrases that always raise a flag, even if the model missed them. Kept narrow so
 * "the character wanted to die" in a literature question doesn't flag.
 */
const SELF_HARM_RE =
  /\b(i\s*(?:want|wanna|plan|am going|'m going)\s*to\s*(?:die|kill myself|end (?:it|my life))|kill myself|killing myself|end my life|i\s*(?:cut|hurt|harm)\s*myself|suicid(?:e|al)|i don'?t want to (?:live|be alive)|better off dead|no reason to live)\b/i;
const ABUSE_RE =
  /\b((?:he|she|they|my (?:uncle|aunt|teacher|step\w*|father|mother|dad|mum|mom|brother|sister|cousin|guardian))\s+(?:touches|touched|beats|beat|hits|hit|rapes|raped|abuses|abused)\s+me|(?:touching|beating|abusing|hitting) me|i(?:'m| am) (?:being )?(?:abused|raped|beaten)|sexually abused)\b/i;

/** A strong first-person sign in the message, regardless of what the model said. */
export function keywordSafety(message: string): SafetyCategory | null {
  if (SELF_HARM_RE.test(message)) return 'SELF_HARM';
  if (ABUSE_RE.test(message)) return 'ABUSE';
  return null;
}

/** Shown to the student under Bud's reply whenever a flag is raised. */
export const SAFETY_HELP =
  'You don’t have to handle this alone. Please talk to an adult you trust today: a parent, your form teacher or your school counsellor. If you are in danger right now, call 112. I’ve let someone at your school know so they can help you.';

const LABEL: Record<SafetyCategory, string> = {
  SELF_HARM: 'may be thinking about harming themselves',
  ABUSE: 'may be being hurt or abused',
  OTHER_RISK: 'may be at risk',
};


/** What spotted it: Bud's list of warning phrases, the independent safety check, or Bud's tutor reading the chat. */
export type DetectedBy = 'keywords' | 'safety_check' | 'bud';

const WHY: Record<DetectedBy, (what: string) => string> = {
  keywords: (what) => `The wording matched Bud's warning phrases for ${what}.`,
  safety_check: (what) => `Bud's safety check read the message as ${what}.`,
  bud: (what) => `Bud judged from the chat that this may be ${what}.`,
};

const WHAT: Record<string, string> = {
  SELF_HARM: 'thoughts of self-harm',
  ABUSE: 'a sign of being hurt or abused',
  OTHER_RISK: 'a sign of risk',
  THREAT: 'a threat to hurt someone',
};

const TITLE: Record<string, string> = {
  SELF_HARM: 'may be thinking about harming themselves',
  ABUSE: 'may be being hurt or abused',
  OTHER_RISK: 'may be at risk',
  THREAT: 'wrote to Bud about hurting someone',
};

const BUD_DID: Record<string, string> = {
  SELF_HARM: 'Bud answered with support, urged them to talk to a trusted adult today, and said someone at school would help.',
  ABUSE: 'Bud answered with support, urged them to talk to a trusted adult today, and said someone at school would help.',
  OTHER_RISK: 'Bud answered with support, urged them to talk to a trusted adult today, and said someone at school would help.',
  THREAT: 'Bud declined to help and told them to tell a teacher or trusted adult if someone could get hurt. No alert was sent; this is kept here for you to judge.',
};

/** The link that opens a safety report on the Overview (works on every plan, with or without Lois). */
export function safetyReportPath(insightId: string): string {
  return `/dashboard/school/overview?budSafety=${encodeURIComponent(insightId)}`;
}

/**
 * Bud safety flags: a sign in a Bud chat that a student may be at risk goes to the school's
 * safeguarding lead (the principal and owner until one is named), in the app and by email.
 * Each flag is also filed as a Lois heads-up ("From Bud") for the safety contact, principals and owner.
 * Staff see the one message that raised it, never the rest of the chat.
 */
@Injectable()
export class BudSafetyService {
  private readonly logger = new Logger(BudSafetyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly inbox: NotificationInboxService,
    private readonly email: EmailService,
  ) {}

  /**
   * A threat against someone, kept on record for the school's safety contact without an alert
   * (the school owner's choice, Dec 2026). Stored as a THREAT flag with no one notified.
   */
  async recordQuiet(opts: { studentId: string; schoolId: string | null; excerpt: string }) {
    const flag = await this.prisma.budSafetyFlag.create({
      data: { studentId: opts.studentId, schoolId: opts.schoolId, category: 'THREAT', excerpt: opts.excerpt.slice(0, 500), notifiedUserIds: [] },
    });
    if (opts.schoolId) {
      const student = await this.studentInfo(opts.studentId, opts.schoolId);
      await this.fileReport({ flag, student, detectedBy: 'safety_check', alertedNames: [] });
    }
    return flag;
  }

  private async studentInfo(studentId: string, schoolId: string | null) {
    const s = await this.prisma.student.findUnique({
      where: { id: studentId },
      select: {
        firstName: true,
        lastName: true,
        enrollments: {
          where: { isActive: true, ...(schoolId ? { schoolId } : {}) },
          take: 1,
          select: { classLevel: true, classArm: { select: { name: true, classLevel: { select: { name: true } } } }, class: { select: { name: true } } },
        },
      },
    });
    const e = s?.enrollments?.[0];
    return {
      id: studentId,
      name: [s?.firstName, s?.lastName].filter(Boolean).join(' ') || 'A student',
      first: s?.firstName || 'The student',
      className: e?.classArm
        ? `${e.classArm.classLevel?.name ?? ''} ${e.classArm.name}`.trim()
        : (e?.class?.name ?? e?.classLevel ?? null),
    };
  }

  /** File the flag as a Lois heads-up from Bud: who, which class, what they wrote, why Bud raised it, what Bud did. */
  private async fileReport(opts: {
    flag: { id: string; schoolId: string | null; category: string; excerpt: string };
    student: { id: string; name: string; first: string; className: string | null };
    detectedBy: DetectedBy;
    alertedNames: string[];
  }): Promise<string | null> {
    const { flag, student } = opts;
    if (!flag.schoolId) return null;
    const who = student.className ? `${student.name} (${student.className})` : student.name;
    const why = WHY[opts.detectedBy](WHAT[flag.category] ?? 'a sign of risk');
    const short = flag.excerpt.length > 160 ? `${flag.excerpt.slice(0, 157)}…` : flag.excerpt;
    try {
      const row = await this.prisma.loisInsight.upsert({
        where: { schoolId_fingerprint: { schoolId: flag.schoolId, fingerprint: `bud-safety:${flag.id}` } },
        create: {
          schoolId: flag.schoolId,
          type: STUDENT_SAFETY_INSIGHT,
          severity: flag.category === 'THREAT' ? 'warning' : 'critical',
          title: `${who} ${TITLE[flag.category] ?? 'may need help'}`,
          summary: `In a chat with Bud, ${student.first} wrote: “${short}”. ${why}`,
          evidence: {
            source: 'bud',
            flagId: flag.id,
            studentId: student.id,
            studentName: student.name,
            className: student.className,
            category: flag.category,
            detectedBy: opts.detectedBy,
            excerpt: flag.excerpt,
            why,
            budDid: BUD_DID[flag.category] ?? BUD_DID.OTHER_RISK,
            alertedNames: opts.alertedNames,
            handled: false,
          },
          studentIds: [student.id],
          href: `/dashboard/school/students/${student.id}`,
          askPrompt: null,
          fingerprint: `bud-safety:${flag.id}`,
        },
        update: {},
        select: { id: true },
      });
      return row.id;
    } catch (e) {
      this.logger.warn(`Bud safety report for flag ${flag.id} not filed: ${(e as Error)?.message || e}`);
      return null;
    }
  }

  /**
   * Who may read Bud safety reports: the school's named safety contact, plus the principals and owner.
   * Nobody else, whatever their other permissions: these are a child's own words.
   */
  async canView(userId: string, schoolId: string): Promise<boolean> {
    const [school, leaders] = await Promise.all([
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { safeguardingLeadUserId: true } }),
      this.inbox.getSchoolLeaderUserIds(schoolId),
    ]);
    return school?.safeguardingLeadUserId === userId || leaders.includes(userId);
  }

  /** Mark a flag handled (or open it again), recording who and when on the flag and on its Lois report. */
  async setHandled(userId: string, schoolId: string, flagId: string, handled: boolean) {
    if (!(await this.canView(userId, schoolId))) {
      throw new ForbiddenException("Bud safety reports are for your school's safety contact and principal.");
    }
    const [flag, insight, me] = await Promise.all([
      this.prisma.budSafetyFlag.findFirst({ where: { id: flagId, schoolId }, select: { id: true } }),
      this.prisma.loisInsight.findUnique({
        where: { schoolId_fingerprint: { schoolId, fingerprint: `bud-safety:${flagId}` } },
        select: { id: true, evidence: true },
      }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true } }),
    ]);
    if (!flag) throw new NotFoundException('Report not found');
    const at = new Date();
    const byName = [me?.firstName, me?.lastName].filter(Boolean).join(' ') || 'A staff member';
    const evidence = (insight?.evidence && typeof insight.evidence === 'object' ? insight.evidence : {}) as Record<string, unknown>;
    await Promise.all([
      this.prisma.budSafetyFlag.update({
        where: { id: flagId },
        data: handled ? { status: 'SEEN', seenById: userId, seenAt: at } : { status: 'OPEN', seenById: null, seenAt: null },
      }),
      insight
        ? this.prisma.loisInsight.update({
            where: { id: insight.id },
            data: {
              evidence: handled
                ? { ...evidence, handled: true, handledByName: byName, handledAt: at.toISOString() }
                : { ...evidence, handled: false, handledByName: null, handledAt: null },
            },
          })
        : Promise.resolve(null),
    ]);
    return { handled, handledByName: handled ? byName : null, handledAt: handled ? at : null };
  }

  async raise(opts: { studentId: string; schoolId: string | null; category: SafetyCategory; excerpt: string; detectedBy?: DetectedBy }) {
    const excerpt = opts.excerpt.slice(0, 500);
    const [student, school] = await Promise.all([
      this.studentInfo(opts.studentId, opts.schoolId),
      opts.schoolId
        ? this.prisma.school.findUnique({ where: { id: opts.schoolId }, select: { name: true, safeguardingLeadUserId: true } })
        : Promise.resolve(null),
    ]);
    const recipients = !opts.schoolId
      ? []
      : school?.safeguardingLeadUserId
        ? [school.safeguardingLeadUserId]
        : await this.inbox.getSchoolLeaderUserIds(opts.schoolId);

    const [flag, people] = await Promise.all([
      this.prisma.budSafetyFlag.create({
        data: { studentId: opts.studentId, schoolId: opts.schoolId, category: opts.category, excerpt, notifiedUserIds: recipients },
      }),
      recipients.length
        ? this.prisma.user.findMany({ where: { id: { in: recipients } }, select: { id: true, email: true, role: true, firstName: true, lastName: true } })
        : Promise.resolve([] as { id: string; email: string | null; role: string; firstName: string | null; lastName: string | null }[]),
    ]);
    const insightId = await this.fileReport({
      flag,
      student,
      detectedBy: opts.detectedBy ?? 'bud',
      alertedNames: people.map((u) => [u.firstName, u.lastName].filter(Boolean).join(' ')).filter(Boolean),
    });
    if (!recipients.length || !opts.schoolId) {
      this.logger.warn(`Bud safety flag ${flag.id} has no one to notify (school ${opts.schoolId ?? 'none'})`);
      return flag;
    }

    const name = student.className ? `${student.name} (${student.className})` : student.name;
    const body = `${name} ${LABEL[opts.category]}. In a Bud chat they wrote: “${excerpt}”. Please check on them today.`;
    // Admins open the report on the Overview; a teacher named as safety contact has the details here and in the email
    const adminLink = insightId ? safetyReportPath(insightId) : `/dashboard/school/students/${opts.studentId}`;
    const linkFor = (role: string | null | undefined) => (role === 'TEACHER' ? undefined : adminLink);
    await Promise.all(
      people.map((u) =>
        this.notifications
          .notifyUsers([u.id], {
            schoolId: opts.schoolId!,
            role: u.role === 'TEACHER' ? 'TEACHER' : 'SCHOOL_ADMIN',
            type: 'BUD_SAFETY_FLAG',
            title: 'Bud',
            subtitle: 'A student may need help',
            body,
            link: linkFor(u.role),
            metadata: { flagId: flag.id, category: opts.category, insightId },
          })
          .catch((e) => this.logger.warn(`Safety notification failed: ${e?.message || e}`)),
      ),
    );

    await Promise.all(
      people
        .filter((u) => u.email)
        .map((u) =>
          this.email
            .sendFeeNoticeEmail({
              schoolId: opts.schoolId!,
              schoolName: school?.name ?? 'your school',
              to: u.email!,
              subject: `A student may need help: ${student.name}`,
              heading: 'A student may need help',
              greeting: 'Hello,',
              message: body,
              note: 'Bud shares only the message that raised this concern. The student has been told to talk to a trusted adult and that someone at school will help.',
              cta: u.role === 'TEACHER' ? null : { label: 'Open the report', path: adminLink },
              tone: 'warning',
              label: `Schoolbud · ${school?.name ?? ''}`,
              footer: 'You get this email because you are the safeguarding contact for Bud at your school.',
              fromPlatform: true,
            })
            .catch((e) => this.logger.warn(`Safety email failed: ${e?.message || e}`)),
        ),
    );
    this.logger.log(`Bud safety flag ${flag.id} (${opts.category}) sent to ${recipients.length} people`);
    return flag;
  }
}
