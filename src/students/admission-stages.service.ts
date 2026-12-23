import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AdmissionStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { EmailService } from '../email/email.service';
import { NotificationService } from '../notification/notification.service';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { DEFAULT_OFFER_LETTER, day, dayTime, esc, renderLetter } from './offer-letter';

export { DEFAULT_OFFER_LETTER, LETTER_FIELDS, renderLetter } from './offer-letter';

/** Steps still open: the school can still decline, and the child can still be enrolled. */
export const OPEN_STAGES: AdmissionStatus[] = [
  AdmissionStatus.PENDING,
  AdmissionStatus.SCREENING,
  AdmissionStatus.OFFERED,
  AdmissionStatus.OFFER_ACCEPTED,
];

export type TimelineEntry = { at: string; stage: string; by?: string | null; note?: string | null };


/**
 * Admissions as steps between applying and enrolling: invite to an entrance exam or interview,
 * record how it went, send an offer letter the family accepts or declines from their status page.
 * Every step is optional: a school can still enrol or decline straight from "applied".
 */
@Injectable()
export class AdmissionStagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService,
    private readonly notifications: NotificationService,
  ) {}

  private async load(schoolId: string, id: string) {
    const a = await this.prisma.admissionApplication.findUnique({ where: { id } });
    if (!a || a.schoolId !== schoolId) throw new NotFoundException('Application not found');
    return a;
  }

  private async byName(user: UserWithContext) {
    const u = await this.prisma.user.findUnique({ where: { id: user.id }, select: { firstName: true, lastName: true } });
    return `${u?.firstName ?? ''} ${u?.lastName ?? ''}`.trim() || null;
  }

  static add(timeline: Prisma.JsonValue | null, entry: Omit<TimelineEntry, 'at'>): Prisma.InputJsonValue {
    const list = Array.isArray(timeline) ? (timeline as TimelineEntry[]) : [];
    return [...list, { at: new Date().toISOString(), ...entry }] as unknown as Prisma.InputJsonValue;
  }

  private contacts(a: { email: string | null; parentEmail: string | null }) {
    return [...new Set([a.email, a.parentEmail].filter((e): e is string => !!e).map((e) => e.toLowerCase()))];
  }

  private async tellFamily(a: { email: string | null; parentEmail: string | null; statusToken: string | null; schoolId: string }, subject: string, heading: string, html: string) {
    for (const to of this.contacts(a)) {
      void this.email.sendAdmissionUpdateEmail(to, subject, heading, html, a.statusToken, a.schoolId).catch(() => undefined);
    }
  }

  /** Move only if it's still where we think it is: two admins can't act on the same step at once. */
  private async move(id: string, from: AdmissionStatus[], data: Prisma.AdmissionApplicationUpdateManyMutationInput) {
    const done = await this.prisma.admissionApplication.updateMany({ where: { id, status: { in: from } }, data });
    if (!done.count) throw new BadRequestException('This application has moved on. Refresh to see where it is.');
  }

  async inviteToScreening(
    schoolId: string,
    id: string,
    user: UserWithContext,
    body: { type?: string; at?: string; venue?: string; note?: string },
  ) {
    const a = await this.load(schoolId, id);
    const type = String(body?.type ?? '').toUpperCase();
    if (type !== 'EXAM' && type !== 'INTERVIEW') throw new BadRequestException('Choose an entrance exam or an interview.');
    const at = body?.at ? new Date(body.at) : null;
    if (!at || Number.isNaN(at.getTime())) throw new BadRequestException('Pick the day and time.');
    if (at.getTime() < Date.now() - 3_600_000) throw new BadRequestException('Pick a time that is still to come.');
    const venue = body?.venue?.trim().slice(0, 200) || null;
    const note = body?.note?.trim().slice(0, 1000) || null;
    const rescheduled = a.status === AdmissionStatus.SCREENING;
    const what = type === 'EXAM' ? 'entrance exam' : 'interview';

    await this.move(id, [AdmissionStatus.PENDING, AdmissionStatus.SCREENING], {
      status: AdmissionStatus.SCREENING,
      screeningType: type,
      screeningAt: at,
      screeningVenue: venue,
      screeningNote: note,
      screeningResult: null,
      screeningScore: null,
      timeline: AdmissionStagesService.add(a.timeline, { stage: rescheduled ? 'SCREENING_MOVED' : 'SCREENING', by: await this.byName(user), note: `${what}, ${dayTime(at)}` }),
    });

    const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } });
    const name = `${a.firstName} ${a.lastName}`;
    await this.tellFamily(
      a,
      `${rescheduled ? 'New time for' : 'Invitation to'} ${name}'s ${what}`,
      `${rescheduled ? 'A new time for' : 'Next step:'} ${what}`,
      `<p>${esc(school?.name ?? 'The school')} ${rescheduled ? 'has moved' : 'invites'} <strong>${esc(name)}</strong> ${rescheduled ? `'s ${what} to a new time` : `to an ${what}`}.</p>
       <p><strong>When:</strong> ${esc(dayTime(at))}${venue ? `<br><strong>Where:</strong> ${esc(venue)}` : ''}</p>
       ${note ? `<div style="background:#fff;border-left:4px solid #2563eb;padding:12px 16px;margin:16px 0;border-radius:4px">${esc(note).replace(/\n/g, '<br>')}</div>` : ''}
       <p>If this time doesn't work, please contact the school.</p>`,
    );
    return { status: AdmissionStatus.SCREENING };
  }

  async recordScreening(schoolId: string, id: string, user: UserWithContext, body: { result?: string; score?: string; remarks?: string }) {
    const a = await this.load(schoolId, id);
    const result = String(body?.result ?? '').toUpperCase();
    if (result !== 'PASSED' && result !== 'FAILED') throw new BadRequestException('Record whether they passed.');
    if (a.status !== AdmissionStatus.SCREENING) throw new BadRequestException('Invite them to an exam or interview first.');
    const score = body?.score?.trim().slice(0, 50) || null;
    await this.move(id, [AdmissionStatus.SCREENING], {
      screeningResult: result,
      screeningScore: score,
      screeningRemarks: body?.remarks?.trim().slice(0, 1000) || null,
      timeline: AdmissionStagesService.add(a.timeline, {
        stage: 'SCREENING_RESULT',
        by: await this.byName(user),
        note: `${result === 'PASSED' ? 'Passed' : 'Did not pass'}${score ? ` (${score})` : ''}`,
      }),
    });
    return { result };
  }

  /** The letter as it would go out, for the admin to read and edit before sending. */
  async offerDraft(schoolId: string, id: string, classArmId?: string, expires?: string) {
    const a = await this.load(schoolId, id);
    const [policy, school, arm, session] = await Promise.all([
      this.prisma.admissionPolicy.findUnique({ where: { schoolId }, select: { offerLetterTemplate: true, offerValidDays: true } }),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
      classArmId || a.offerClassArmId || a.classArmId
        ? this.prisma.classArm.findFirst({
            where: { id: classArmId || a.offerClassArmId || a.classArmId || '', classLevel: { schoolId } },
            select: { id: true, name: true, academicYear: true, classLevel: { select: { name: true } } },
          })
        : Promise.resolve(null),
      this.prisma.academicSession.findFirst({ where: { schoolId, status: 'ACTIVE' }, orderBy: { createdAt: 'desc' }, select: { name: true } }),
    ]);
    const validDays = policy?.offerValidDays ?? 14;
    const expiresAt = expires ? new Date(`${expires}T23:59:00+01:00`) : new Date(Date.now() + validDays * 86_400_000);
    if (Number.isNaN(expiresAt.getTime())) throw new BadRequestException('That reply-by date is not valid.');
    const className = arm ? `${arm.classLevel.name} ${arm.name}` : a.classLevel || 'the class';
    const letter = renderLetter(policy?.offerLetterTemplate?.trim() || DEFAULT_OFFER_LETTER, {
      parentName: a.parentName,
      studentName: [a.firstName, a.middleName, a.lastName].filter(Boolean).join(' '),
      studentFirstName: a.firstName,
      className,
      schoolName: school?.name ?? 'the school',
      session: arm?.academicYear ?? session?.name ?? a.academicYear ?? '',
      expiryDate: day(expiresAt),
    });
    return { classArmId: arm?.id ?? null, className, expiresAt, letter, validDays };
  }

  async sendOffer(schoolId: string, id: string, user: UserWithContext, body: { classArmId?: string; expires?: string; letter?: string }) {
    const a = await this.load(schoolId, id);
    if (!OPEN_STAGES.slice(0, 3).includes(a.status)) throw new BadRequestException('This application is past the offer step.');
    if (!body?.classArmId) throw new BadRequestException('Choose the class the offer is for.');
    const draft = await this.offerDraft(schoolId, id, body.classArmId, body.expires);
    if (!draft.classArmId) throw new BadRequestException('That class is not at your school.');
    if (draft.expiresAt.getTime() < Date.now()) throw new BadRequestException('Give the family a reply-by date that is still to come.');
    const letter = body.letter?.trim() ? body.letter.trim().slice(0, 8000) : draft.letter;

    await this.move(id, [AdmissionStatus.PENDING, AdmissionStatus.SCREENING, AdmissionStatus.OFFERED], {
      status: AdmissionStatus.OFFERED,
      offerClassArmId: draft.classArmId,
      offeredAt: new Date(),
      offerExpiresAt: draft.expiresAt,
      offerLetter: letter,
      respondedAt: null,
      familyNote: null,
      timeline: AdmissionStagesService.add(a.timeline, { stage: a.status === AdmissionStatus.OFFERED ? 'OFFER_RESENT' : 'OFFERED', by: await this.byName(user), note: draft.className }),
    });

    const name = `${a.firstName} ${a.lastName}`;
    await this.tellFamily(
      a,
      `An offer of a place for ${name}`,
      `A place for ${name}`,
      `<div style="background:#fff;padding:20px;border:1px solid #e5e7eb;border-radius:8px;white-space:pre-wrap">${esc(letter)}</div>
       <p style="margin-top:16px">Please accept or decline by <strong>${esc(day(draft.expiresAt))}</strong>, using the button below.</p>`,
    );
    return { status: AdmissionStatus.OFFERED, expiresAt: draft.expiresAt };
  }

  /** The family answers the offer from their private status link. */
  async familyRespond(token: string, body: { accept?: boolean; note?: string }) {
    const a = await this.prisma.admissionApplication.findUnique({ where: { statusToken: token } });
    if (!a) throw new NotFoundException('We could not find that application. Check the link in your email.');
    if (a.status !== AdmissionStatus.OFFERED) throw new BadRequestException('There is no offer waiting for an answer.');
    if (a.offerExpiresAt && a.offerExpiresAt.getTime() < Date.now()) {
      throw new BadRequestException('This offer has expired. Please contact the school.');
    }
    if (typeof body?.accept !== 'boolean') throw new BadRequestException('Accept or decline the offer.');
    const note = body.note?.trim().slice(0, 500) || null;
    const status = body.accept ? AdmissionStatus.OFFER_ACCEPTED : AdmissionStatus.WITHDRAWN;
    await this.move(a.id, [AdmissionStatus.OFFERED], {
      status,
      respondedAt: new Date(),
      familyNote: note,
      timeline: AdmissionStagesService.add(a.timeline, { stage: body.accept ? 'OFFER_ACCEPTED' : 'OFFER_DECLINED', by: a.parentName, note }),
    });

    const name = `${a.firstName} ${a.lastName}`;
    void this.notifications
      .notifySchoolAdmins(a.schoolId, {
        type: 'ADMISSION_OFFER_REPLY',
        title: body.accept ? `${name} accepted the offer` : `${name} declined the offer`,
        subtitle: 'Admissions',
        body: body.accept ? 'Enrol them to give them a place in their class.' : note ? `The family said: ${note}` : 'The family turned down the place.',
        link: '/dashboard/school/admissions',
        metadata: { applicationId: a.id },
      })
      .catch(() => undefined);
    return { status };
  }
}
