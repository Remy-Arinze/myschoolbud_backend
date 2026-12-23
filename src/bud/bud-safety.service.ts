import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { NotificationInboxService } from '../notification/notification-inbox.service';
import { EmailService } from '../email/email.service';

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

/**
 * Bud safety flags: a sign in a Bud chat that a student may be at risk goes to the school's
 * safeguarding lead (the principal and owner until one is named), in the app and by email.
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
    return this.prisma.budSafetyFlag.create({
      data: { studentId: opts.studentId, schoolId: opts.schoolId, category: 'THREAT', excerpt: opts.excerpt.slice(0, 500), notifiedUserIds: [] },
    });
  }

  async raise(opts: { studentId: string; schoolId: string | null; category: SafetyCategory; excerpt: string }) {
    const excerpt = opts.excerpt.slice(0, 500);
    const [student, school] = await Promise.all([
      this.prisma.student.findUnique({ where: { id: opts.studentId }, select: { user: { select: { firstName: true, lastName: true } } } }),
      opts.schoolId
        ? this.prisma.school.findUnique({ where: { id: opts.schoolId }, select: { name: true, safeguardingLeadUserId: true } })
        : Promise.resolve(null),
    ]);
    const recipients = !opts.schoolId
      ? []
      : school?.safeguardingLeadUserId
        ? [school.safeguardingLeadUserId]
        : await this.inbox.getSchoolLeaderUserIds(opts.schoolId);

    const flag = await this.prisma.budSafetyFlag.create({
      data: { studentId: opts.studentId, schoolId: opts.schoolId, category: opts.category, excerpt, notifiedUserIds: recipients },
    });
    if (!recipients.length || !opts.schoolId) {
      this.logger.warn(`Bud safety flag ${flag.id} has no one to notify (school ${opts.schoolId ?? 'none'})`);
      return flag;
    }

    const name = [student?.user?.firstName, student?.user?.lastName].filter(Boolean).join(' ') || 'A student';
    const body = `${name} ${LABEL[opts.category]}. In a Bud chat they wrote: “${excerpt}”. Please check on them today.`;
    await this.notifications
      .notifyUsers(recipients, {
        schoolId: opts.schoolId,
        role: 'SCHOOL_ADMIN',
        type: 'BUD_SAFETY_FLAG',
        title: 'Bud',
        subtitle: 'A student may need help',
        body,
        link: `/dashboard/school/students/${opts.studentId}`,
        metadata: { flagId: flag.id, category: opts.category },
      })
      .catch((e) => this.logger.warn(`Safety notification failed: ${e?.message || e}`));

    const users = await this.prisma.user.findMany({ where: { id: { in: recipients } }, select: { email: true } });
    await Promise.all(
      users
        .filter((u) => u.email)
        .map((u) =>
          this.email
            .sendFeeNoticeEmail({
              schoolId: opts.schoolId!,
              schoolName: school?.name ?? 'your school',
              to: u.email!,
              subject: `A student may need help: ${name}`,
              heading: 'A student may need help',
              greeting: 'Hello,',
              message: body,
              note: 'Bud shares only the message that raised this concern. The student has been told to talk to a trusted adult and that someone at school will help.',
              cta: { label: 'Open the student', path: `/dashboard/school/students/${opts.studentId}` },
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
