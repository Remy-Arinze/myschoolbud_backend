import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { OwnershipStatus, Prisma, VerificationKind, VerificationStatus } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from '../../database/prisma.service';
import { EmailService } from '../../email/email.service';
import { NotificationInboxService } from '../../notification/notification-inbox.service';
import { SuperAdminSchoolsService } from '../super-admin/super-admin-schools.service';
import { hasPrincipalAccess } from '../dto/permission.dto';
import {
  CheckEntry,
  DOC_MIMES,
  DOC_TYPES,
  DocType,
  MAX_DOCS,
  MAX_DOC_MB,
  OWNER_PRIVATE,
  checklist,
  isDocType,
} from './verification-docs';

const INVITE_DAYS = 14;
const OPEN_STATUSES: OwnershipStatus[] = ['INVITED', 'IN_REVIEW', 'ACTIVE'];
const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const fullName = (p: { firstName: string; lastName: string }) => `${p.firstName} ${p.lastName}`.trim();

type Viewer = { id: string; role: string };

/**
 * Who owns each school, and the review Schoolbud runs before anyone gets the proprietor seat or a new school
 * goes live. One review flow serves both: documents in, "In review", a call or visit, then approve or send back.
 */
@Injectable()
export class OwnershipService {
  private readonly logger = new Logger(OwnershipService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService,
    private readonly inbox: NotificationInboxService,
    private readonly superSchools: SuperAdminSchoolsService,
  ) {}

  // ─── School side ──────────────────────────────────────────────────────────

  private async principalSeat(schoolId: string, userId: string) {
    const admin = await this.prisma.schoolAdmin.findFirst({
      where: { schoolId, userId },
      select: { id: true, accessTier: true, role: true, isOwner: true, firstName: true, lastName: true },
    });
    return admin && hasPrincipalAccess(admin as never) ? admin : null;
  }

  /** The school's Ownership page: the proprietor (or the open claim), and the school's own review while unverified. */
  async forSchool(schoolId: string, viewer: Viewer) {
    const [school, seat, owners] = await Promise.all([
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { id: true, name: true, registrationStatus: true } }),
      viewer.role === 'SUPER_ADMIN' ? Promise.resolve(null) : this.principalSeat(schoolId, viewer.id),
      this.prisma.schoolOwnership.findMany({
        where: { schoolId, status: { in: OPEN_STATUSES } },
        orderBy: { createdAt: 'desc' },
        include: { verification: { select: { status: true, submittedAt: true } } },
      }),
    ]);
    if (!school) throw new NotFoundException('School not found');
    const canManage = viewer.role === 'SUPER_ADMIN' || !!seat;
    const active = owners.find((o) => o.status === 'ACTIVE');
    const claim = owners.find((o) => o.status !== 'ACTIVE');
    const review = school.registrationStatus === 'VERIFIED' ? null : await this.schoolReview(schoolId, viewer, !!seat);
    return {
      schoolName: school.name,
      registrationStatus: school.registrationStatus,
      canManage,
      proprietor: active
        ? { name: fullName(active), email: active.email, phone: active.phone, since: active.approvedAt ?? active.createdAt, isYou: active.userId === viewer.id }
        : null,
      claim: claim
        ? {
            name: fullName(claim),
            email: claim.email,
            status: claim.status,
            invitedAt: claim.createdAt,
            inviteExpiresAt: claim.inviteExpiresAt,
            accepted: !!claim.acceptedAt,
            /** False for a proprietor named at registration: their invitation goes out once the school is verified */
            inviteSent: !!claim.inviteExpiresAt,
            isYou: !!claim.userId && claim.userId === viewer.id,
            submittedAt: claim.verification?.submittedAt ?? null,
          }
        : null,
      review,
    };
  }

  /** The new school's own review (school documents only), made on first look */
  private async schoolReview(schoolId: string, viewer: Viewer, isPrincipal: boolean) {
    let review = await this.prisma.verificationReview.findFirst({
      where: { schoolId, kind: { in: ['SCHOOL', 'SCHOOL_AND_OWNERSHIP'] } },
      orderBy: { createdAt: 'desc' },
      include: { ownership: { select: { userId: true } } },
    });
    if (!review && isPrincipal) {
      review = await this.prisma.verificationReview.create({
        data: { schoolId, kind: 'SCHOOL' },
        include: { ownership: { select: { userId: true } } },
      });
    }
    if (!review) return null;
    return this.presentReview(review.id, viewer);
  }

  async invite(schoolId: string, viewer: Viewer, dto: { firstName: string; lastName: string; email: string; phone?: string }) {
    const seat = await this.principalSeat(schoolId, viewer.id);
    if (!seat) throw new ForbiddenException('Only the principal can invite the proprietor.');
    const email = dto.email.trim().toLowerCase();
    const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } });
    if (!school) throw new NotFoundException('School not found');
    const token = randomBytes(32).toString('hex');
    try {
      await this.prisma.schoolOwnership.create({
        data: {
          schoolId,
          status: 'INVITED',
          activeKey: schoolId,
          firstName: dto.firstName.trim(),
          lastName: dto.lastName.trim(),
          email,
          phone: dto.phone?.trim() || null,
          source: 'INVITE',
          invitedById: viewer.id,
          inviteTokenHash: hashToken(token),
          inviteExpiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000),
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
        throw new ConflictException('This school already has a proprietor or an open invitation.');
      throw e;
    }
    await this.sendInvite(schoolId, school.name, email, dto.firstName.trim(), fullName(seat), token);
    return this.forSchool(schoolId, viewer);
  }

  async resendInvite(schoolId: string, viewer: Viewer) {
    const seat = await this.principalSeat(schoolId, viewer.id);
    if (!seat) throw new ForbiddenException('Only the principal can do this.');
    const claim = await this.prisma.schoolOwnership.findFirst({ where: { schoolId, status: 'INVITED' }, include: { school: { select: { name: true } } } });
    if (!claim) throw new NotFoundException('There is no invitation waiting.');
    if (claim.acceptedAt) throw new BadRequestException('They have already accepted. Their documents are the next step.');
    const token = randomBytes(32).toString('hex');
    await this.prisma.schoolOwnership.update({
      where: { id: claim.id },
      data: { inviteTokenHash: hashToken(token), inviteExpiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000) },
    });
    await this.sendInvite(schoolId, claim.school.name, claim.email, claim.firstName, fullName(seat), token);
    return this.forSchool(schoolId, viewer);
  }

  /** The principal can withdraw an invitation, but not a claim Schoolbud is already checking */
  async cancelInvite(schoolId: string, viewer: Viewer) {
    const seat = await this.principalSeat(schoolId, viewer.id);
    if (!seat) throw new ForbiddenException('Only the principal can do this.');
    const claim = await this.prisma.schoolOwnership.findFirst({ where: { schoolId, status: 'INVITED' } });
    if (!claim) throw new NotFoundException('There is no invitation to withdraw.');
    // Once they accept, the claim is theirs: only Schoolbud can close it
    if (claim.acceptedAt) throw new BadRequestException('They have accepted the invitation. If this claim is wrong, contact Schoolbud support.');
    await this.prisma.$transaction([
      this.prisma.verificationReview.deleteMany({ where: { ownershipId: claim.id } }),
      this.prisma.schoolOwnership.update({
        where: { id: claim.id },
        data: { status: 'ENDED', activeKey: null, inviteTokenHash: null, endedAt: new Date(), endReason: 'Invitation withdrawn' },
      }),
    ]);
    return this.forSchool(schoolId, viewer);
  }

  private async sendInvite(schoolId: string, schoolName: string, to: string, firstName: string, inviter: string, token: string) {
    try {
      await this.email.sendFeeNoticeEmail({
        schoolId,
        schoolName,
        to,
        fromPlatform: true,
        label: `Schoolbud · ${schoolName}`,
        subject: `Confirm you own ${schoolName} on Schoolbud`,
        heading: `You’re invited as proprietor of ${schoolName}`,
        greeting: `Hello ${firstName},`,
        message: `${inviter} invited you to take the proprietor seat for ${schoolName} on Schoolbud. It shows you the school’s numbers, reports and requests in one place.\n\nTo confirm you own the school, accept the invitation and send two documents: your ID and a document naming you as proprietor. Schoolbud checks them, calls or visits the school, and opens your view once that’s done.`,
        cta: { label: 'Accept the invitation', path: `/proprietor/invite?token=${token}` },
        note: `This link works for ${INVITE_DAYS} days. If you don’t own this school, ignore this email.`,
        footer: 'Sent by Schoolbud because a school named you as its proprietor.',
      });
    } catch (e) {
      this.logger.warn(`Proprietor invite email failed for school ${schoolId}: ${(e as Error).message}`);
    }
  }

  // ─── Invitee side ─────────────────────────────────────────────────────────

  private async claimByToken(token: string) {
    const claim = await this.prisma.schoolOwnership.findUnique({
      where: { inviteTokenHash: hashToken(token) },
      include: { school: { select: { id: true, name: true } } },
    });
    if (!claim || claim.status !== 'INVITED' || !claim.inviteExpiresAt || claim.inviteExpiresAt < new Date())
      throw new NotFoundException('This invitation has expired or was withdrawn. Ask the school to send a new one.');
    return claim;
  }

  async invitation(token: string) {
    const claim = await this.claimByToken(token);
    const user = await this.prisma.user.findFirst({ where: { email: { equals: claim.email, mode: 'insensitive' } }, select: { id: true } });
    return { schoolName: claim.school.name, firstName: claim.firstName, email: claim.email, hasAccount: !!user };
  }

  /** Someone already on Schoolbud accepts while signed in with the invited email */
  async accept(token: string, viewer: Viewer) {
    const claim = await this.claimByToken(token);
    const user = await this.prisma.user.findUnique({ where: { id: viewer.id }, select: { email: true } });
    if (!user?.email || user.email.toLowerCase() !== claim.email.toLowerCase())
      throw new ForbiddenException(`This invitation is for ${claim.email}. Sign in with that email to accept it.`);
    await this.link(claim.id, claim.schoolId, viewer.id);
    return { ownershipId: claim.id };
  }

  /** Someone new makes their login from the invitation: the emailed link proves the address is theirs */
  async register(token: string, password: string) {
    const claim = await this.claimByToken(token);
    const taken = await this.prisma.user.findFirst({ where: { email: { equals: claim.email, mode: 'insensitive' } }, select: { id: true } });
    if (taken) throw new ConflictException('You already have a Schoolbud login. Sign in, then open the invitation again.');
    const user = await this.prisma.user.create({
      data: {
        email: claim.email,
        phone: null,
        passwordHash: await bcrypt.hash(password, 10),
        role: 'PROPRIETOR',
        accountStatus: 'ACTIVE',
        firstName: claim.firstName,
        lastName: claim.lastName,
      } as Prisma.UserUncheckedCreateInput,
    });
    await this.link(claim.id, claim.schoolId, user.id);
    return { email: claim.email };
  }

  private async link(ownershipId: string, schoolId: string, userId: string) {
    await this.prisma.$transaction([
      this.prisma.schoolOwnership.update({ where: { id: ownershipId }, data: { userId, acceptedAt: new Date(), inviteTokenHash: null } }),
      this.prisma.verificationReview.upsert({
        where: { ownershipId },
        create: { schoolId, kind: 'OWNERSHIP', ownershipId },
        update: {},
      }),
    ]);
  }

  /** Every school this person owns or is claiming, with where each claim stands */
  async mine(viewer: Viewer) {
    const rows = await this.prisma.schoolOwnership.findMany({
      where: { userId: viewer.id, status: { in: [...OPEN_STATUSES, 'REJECTED'] } },
      orderBy: { createdAt: 'asc' },
      include: { school: { select: { id: true, name: true, logo: true, registrationStatus: true } }, verification: { select: { id: true } } },
    });
    const reviews = await Promise.all(rows.map((r) => (r.verification && r.status !== 'ACTIVE' ? this.presentReview(r.verification.id, viewer) : null)));
    return rows.map((r, i) => ({
      id: r.id,
      status: r.status,
      school: r.school,
      since: r.approvedAt,
      endReason: r.status === 'REJECTED' ? r.endReason : null,
      review: reviews[i],
    }));
  }

  // ─── Documents (both sides) ───────────────────────────────────────────────

  /** What this viewer may do with a review: see it, which documents, and whether they can change it */
  private async access(reviewId: string, viewer: Viewer) {
    const review = await this.prisma.verificationReview.findUnique({
      where: { id: reviewId },
      include: { ownership: { select: { userId: true, status: true } } },
    });
    if (!review) throw new NotFoundException('Review not found');
    if (viewer.role === 'SUPER_ADMIN') return { review, privateToo: true, schoolDocs: true, canEdit: false };
    const isClaimant = !!review.ownership?.userId && review.ownership.userId === viewer.id;
    const isPrincipal = review.kind !== 'OWNERSHIP' && !!(await this.principalSeat(review.schoolId, viewer.id));
    if (!isClaimant && !isPrincipal) throw new ForbiddenException('You can’t see this review.');
    return { review, privateToo: isClaimant, schoolDocs: review.kind !== 'OWNERSHIP' && (isPrincipal || isClaimant), canEdit: true };
  }

  private visibleTypes(kind: VerificationKind, a: { privateToo: boolean; schoolDocs: boolean }): DocType[] {
    return checklist(kind)
      .concat('OTHER')
      .filter((t) => (OWNER_PRIVATE.includes(t) ? a.privateToo : a.schoolDocs || t === 'OTHER'));
  }

  async presentReview(reviewId: string, viewer: Viewer) {
    const a = await this.access(reviewId, viewer);
    const types = this.visibleTypes(a.review.kind, a);
    const docs = await this.prisma.verificationDocument.findMany({
      where: { reviewId, type: { in: types } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, type: true, fileName: true, mimeType: true, size: true, createdAt: true, recheckOn: true },
    });
    const need = checklist(a.review.kind).filter((t) => types.includes(t));
    return {
      id: a.review.id,
      kind: a.review.kind,
      status: a.review.status,
      submittedAt: a.review.submittedAt,
      decidedAt: a.review.decidedAt,
      decisionNote: a.review.status === 'REJECTED' ? a.review.decisionNote : null,
      checklist: need.map((t) => ({ type: t, label: DOC_TYPES[t], done: docs.some((d) => d.type === t) })),
      documents: docs.map((d) => ({ ...d, label: DOC_TYPES[d.type as DocType] ?? d.type })),
      canEdit: a.canEdit && a.review.status !== 'APPROVED' && a.review.status !== 'IN_REVIEW',
    };
  }

  async upload(reviewId: string, viewer: Viewer, type: string, file: Express.Multer.File | undefined) {
    if (!file) throw new BadRequestException('Choose a file to upload.');
    if (!isDocType(type)) throw new BadRequestException('Unknown document type.');
    const a = await this.access(reviewId, viewer);
    if (!a.canEdit) throw new ForbiddenException('Schoolbud reviews documents; it doesn’t upload them.');
    if (a.review.status === 'IN_REVIEW' || a.review.status === 'APPROVED')
      throw new BadRequestException('These documents are with Schoolbud now. You can add more if they send the review back.');
    if (!this.visibleTypes(a.review.kind, a).includes(type)) throw new ForbiddenException('That document belongs to the owner.');
    if (file.size > MAX_DOC_MB * 1024 * 1024) throw new BadRequestException(`Files can be up to ${MAX_DOC_MB} MB.`);
    const { fileTypeFromBuffer } = await (eval('import("file-type")') as Promise<any>);
    const detected = await fileTypeFromBuffer(file.buffer);
    if (!detected || !DOC_MIMES.includes(detected.mime)) throw new BadRequestException('Upload a PDF or a photo (JPG, PNG or WebP).');
    const count = await this.prisma.verificationDocument.count({ where: { reviewId } });
    if (count >= MAX_DOCS) throw new BadRequestException(`A review holds up to ${MAX_DOCS} files. Remove one first.`);
    const name = (file.originalname || 'document').replace(/[^\w.\- ()]/g, '_').slice(0, 120);
    await this.prisma.$transaction([
      this.prisma.verificationDocument.create({
        data: { reviewId, type, fileName: name, mimeType: detected.mime, size: file.size, data: file.buffer, uploadedById: viewer.id },
        select: { id: true },
      }),
      // A review that was sent back opens again with new papers
      this.prisma.verificationReview.update({ where: { id: reviewId }, data: { status: 'OPEN' } }),
    ]);
    return this.presentReview(reviewId, viewer);
  }

  async removeDocument(reviewId: string, docId: string, viewer: Viewer) {
    const a = await this.access(reviewId, viewer);
    if (!a.canEdit || a.review.status === 'IN_REVIEW' || a.review.status === 'APPROVED')
      throw new BadRequestException('These documents are with Schoolbud now.');
    const doc = await this.prisma.verificationDocument.findFirst({ where: { id: docId, reviewId }, select: { type: true } });
    if (!doc || !this.visibleTypes(a.review.kind, a).includes(doc.type as DocType)) throw new NotFoundException('Document not found');
    await this.prisma.verificationDocument.delete({ where: { id: docId } });
    return this.presentReview(reviewId, viewer);
  }

  async file(reviewId: string, docId: string, viewer: Viewer) {
    const a = await this.access(reviewId, viewer);
    const doc = await this.prisma.verificationDocument.findFirst({ where: { id: docId, reviewId } });
    if (!doc || !this.visibleTypes(a.review.kind, a).includes(doc.type as DocType)) throw new NotFoundException('Document not found');
    return doc;
  }

  /** Send for review: every item on the checklist must be there */
  async submit(reviewId: string, viewer: Viewer) {
    const a = await this.access(reviewId, viewer);
    if (!a.canEdit) throw new ForbiddenException();
    if (a.review.status === 'IN_REVIEW') return this.presentReview(reviewId, viewer);
    if (a.review.status === 'APPROVED') throw new BadRequestException('This was approved already.');
    const have = new Set((await this.prisma.verificationDocument.findMany({ where: { reviewId }, select: { type: true } })).map((d) => d.type));
    const missing = checklist(a.review.kind).filter((t) => !have.has(t));
    if (missing.length) throw new BadRequestException(`Still needed: ${missing.map((t) => DOC_TYPES[t]).join(', ')}.`);
    await this.prisma.$transaction([
      this.prisma.verificationReview.update({ where: { id: reviewId }, data: { status: 'IN_REVIEW', submittedAt: new Date(), decisionNote: null } }),
      ...(a.review.ownershipId
        ? [this.prisma.schoolOwnership.update({ where: { id: a.review.ownershipId }, data: { status: 'IN_REVIEW' } })]
        : []),
    ]);
    await this.afterSubmit(reviewId);
    return this.presentReview(reviewId, viewer);
  }

  /** Schoolbud hears of every submission; for an ownership claim the principal does too, so nobody claims a school quietly */
  private async afterSubmit(reviewId: string) {
    const r = await this.prisma.verificationReview.findUnique({
      where: { id: reviewId },
      include: { school: { select: { id: true, name: true } }, ownership: true },
    });
    if (!r) return;
    const supers = await this.prisma.user.findMany({ where: { role: 'SUPER_ADMIN', accountStatus: 'ACTIVE' }, select: { id: true } });
    const what = r.kind === 'SCHOOL' ? 'School documents' : r.kind === 'OWNERSHIP' ? 'Ownership claim' : 'School and ownership documents';
    const notes = supers.map((s) => ({
      userId: s.id,
      type: 'VERIFICATION_SUBMITTED',
      title: `${what} to review`,
      subtitle: r.school.name,
      body: `${r.school.name} sent ${what.toLowerCase()} for review.`,
      link: `/dashboard/super-admin/verifications/${r.id}`,
    }));
    if (r.kind === 'OWNERSHIP' && r.ownership) {
      const leaders = await this.inbox.getSchoolLeaderUserIds(r.schoolId);
      for (const id of leaders.filter((x) => x !== r.ownership!.userId))
        notes.push({
          userId: id,
          type: 'OWNERSHIP_CLAIM',
          title: 'Ownership claim sent to Schoolbud',
          subtitle: r.school.name,
          body: `${fullName(r.ownership)} sent documents to confirm they own ${r.school.name}. Schoolbud will check with the school before approving. If this isn’t right, contact Schoolbud support.`,
          link: '/dashboard/school/settings/profile?tab=ownership',
        });
    }
    try {
      if (notes.length) await this.inbox.createAndFanOut(notes.map((n) => ({ ...n, schoolId: n.type === 'OWNERSHIP_CLAIM' ? r.schoolId : null })));
    } catch (e) {
      this.logger.warn(`Review submitted notices failed: ${(e as Error).message}`);
    }
  }

  // ─── Schoolbud side ───────────────────────────────────────────────────────

  async queue(status?: string) {
    const st = (['OPEN', 'IN_REVIEW', 'APPROVED', 'REJECTED'] as const).find((s) => s === status) ?? 'IN_REVIEW';
    const [reviews, lightChecks, rechecks] = await Promise.all([
      this.prisma.verificationReview.findMany({
        where: { status: st },
        orderBy: st === 'IN_REVIEW' ? { submittedAt: 'asc' } : { updatedAt: 'desc' },
        take: 200,
        include: {
          school: { select: { id: true, name: true, city: true, state: true, registrationStatus: true } },
          ownership: { select: { firstName: true, lastName: true, email: true } },
          _count: { select: { documents: true } },
        },
      }),
      this.prisma.schoolOwnership.findMany({
        where: { needsLightCheck: true, status: 'ACTIVE' },
        orderBy: { createdAt: 'asc' },
        take: 200,
        include: { school: { select: { id: true, name: true, phone: true } } },
      }),
      this.prisma.verificationDocument.findMany({
        where: { recheckOn: { lte: new Date() } },
        orderBy: { recheckOn: 'asc' },
        take: 100,
        select: { id: true, type: true, fileName: true, recheckOn: true, review: { select: { id: true, school: { select: { name: true } } } } },
      }),
    ]);
    const waitingOnDocuments = await this.waitingOnDocuments();
    return {
      status: st,
      reviews: reviews.map((r) => ({
        id: r.id,
        kind: r.kind,
        status: r.status,
        submittedAt: r.submittedAt,
        updatedAt: r.updatedAt,
        school: r.school,
        claimant: r.ownership ? { name: fullName(r.ownership), email: r.ownership.email } : null,
        documents: r._count.documents,
        checks: (r.checks as unknown as CheckEntry[]).length,
      })),
      lightChecks: lightChecks.map((o) => ({ id: o.id, name: fullName(o), email: o.email, phone: o.phone, school: o.school, since: o.createdAt })),
      rechecks: rechecks.map((d) => ({ id: d.id, label: DOC_TYPES[d.type as DocType] ?? d.type, fileName: d.fileName, recheckOn: d.recheckOn, reviewId: d.review.id, schoolName: d.review.school.name })),
      waitingOnDocuments,
    };
  }

  /** Schools still under review whose own documents haven't been sent (no review, or one still OPEN) */
  private notYetSent(): Prisma.SchoolWhereInput {
    return {
      registrationStatus: 'UNAPPROVED',
      isActive: true,
      verifications: { none: { kind: { in: ['SCHOOL', 'SCHOOL_AND_OWNERSHIP'] }, status: { not: 'OPEN' } } },
    };
  }

  /** Signed up but never sent their documents: how many, and the longest-waiting few */
  private async waitingOnDocuments() {
    const where = this.notYetSent();
    const [count, oldest] = await Promise.all([
      this.prisma.school.count({ where }),
      this.prisma.school.findMany({ where, orderBy: { createdAt: 'asc' }, take: 20, select: { id: true, name: true, phone: true, createdAt: true } }),
    ]);
    return { count, schools: oldest.map((x) => ({ id: x.id, name: x.name, phone: x.phone, since: x.createdAt })) };
  }

  /**
   * Each morning: a nudge to schools that signed up 3 or 7 days ago and still haven't sent their documents.
   * Matching the exact day means each school hears at most twice, with nothing to store.
   */
  @Cron('0 9 * * *', { timeZone: 'Africa/Lagos' })
  async documentsReminders() {
    const lagosDay = (d: Date) => new Date(d.getTime() + 3_600_000).toISOString().slice(0, 10);
    const today = Date.now();
    const days = [3, 7];
    const windows = days.map((n) => {
      const day = lagosDay(new Date(today - n * 86_400_000));
      // Lagos midnight to midnight, in UTC
      const from = new Date(`${day}T00:00:00+01:00`);
      return { n, from, to: new Date(from.getTime() + 86_400_000) };
    });
    const schools = await this.prisma.school.findMany({
      where: { ...this.notYetSent(), OR: windows.map((w) => ({ createdAt: { gte: w.from, lt: w.to } })) },
      select: {
        id: true,
        name: true,
        createdAt: true,
        admins: { select: { accessTier: true, role: true, isOwner: true, firstName: true, user: { select: { email: true, accountStatus: true } } } },
      },
    });
    for (const school of schools) {
      const week = school.createdAt.getTime() < windows[0].from.getTime();
      const to = school.admins.filter((a) => hasPrincipalAccess(a as never) && a.user?.email && a.user.accountStatus === 'ACTIVE');
      const title = week ? 'Your school’s documents are still to come' : 'Send your school’s documents';
      const message = week
        ? 'It’s been a week since you joined Schoolbud. Your public page, admissions, online fees and bulk imports open once we’ve checked your documents. It takes a few minutes to upload them.'
        : 'We check every school before its public page, admissions, online fees and bulk imports open. Upload your documents and we can start.';
      await Promise.all(
        to.map((a) =>
          this.email
            .sendFeeNoticeEmail({
              schoolId: school.id,
              schoolName: school.name,
              to: a.user!.email!,
              fromPlatform: true,
              label: `Schoolbud · ${school.name}`,
              subject: title,
              heading: title,
              greeting: `Hello ${a.firstName},`,
              message,
              tone: 'info',
              cta: { label: 'Upload documents', path: '/dashboard/school/settings/profile?tab=ownership' },
              footer: 'Sent by Schoolbud while your school is under review.',
            })
            .catch((e) => this.logger.warn(`Documents reminder to ${school.id} failed: ${(e as Error).message}`)),
        ),
      );
    }
    if (schools.length) this.logger.log(`Documents reminders sent to ${schools.length} school(s)`);
  }

  async detail(reviewId: string) {
    const r = await this.prisma.verificationReview.findUnique({
      where: { id: reviewId },
      include: {
        school: {
          select: { id: true, name: true, email: true, phone: true, address: true, city: true, state: true, registrationStatus: true, registrationNote: true, createdAt: true },
        },
        ownership: true,
        documents: { orderBy: { createdAt: 'asc' }, select: { id: true, type: true, fileName: true, mimeType: true, size: true, createdAt: true, recheckOn: true } },
      },
    });
    if (!r) throw new NotFoundException('Review not found');
    const [registrant, otherOwner] = await Promise.all([
      this.prisma.schoolAdmin.findFirst({
        where: { schoolId: r.schoolId },
        orderBy: { createdAt: 'asc' },
        select: { firstName: true, lastName: true, phone: true, role: true, user: { select: { email: true } } },
      }),
      r.ownershipId
        ? this.prisma.schoolOwnership.findFirst({ where: { schoolId: r.schoolId, status: 'ACTIVE', id: { not: r.ownershipId } }, select: { firstName: true, lastName: true } })
        : null,
    ]);
    return {
      id: r.id,
      kind: r.kind,
      status: r.status,
      submittedAt: r.submittedAt,
      decidedAt: r.decidedAt,
      decisionNote: r.decisionNote,
      school: r.school,
      registrant: registrant
        ? { name: fullName(registrant), title: registrant.role, phone: registrant.phone, email: registrant.user?.email ?? null }
        : null,
      claimant: r.ownership
        ? { id: r.ownership.id, name: fullName(r.ownership), email: r.ownership.email, phone: r.ownership.phone, status: r.ownership.status, source: r.ownership.source }
        : null,
      /** A claim against a school that already has an approved owner is a dispute, not a check */
      dispute: otherOwner ? fullName(otherOwner) : null,
      checklist: checklist(r.kind).map((t) => ({ type: t, label: DOC_TYPES[t], done: r.documents.some((d) => d.type === t) })),
      documents: r.documents.map((d) => ({ ...d, label: DOC_TYPES[d.type as DocType] ?? d.type })),
      checks: r.checks as unknown as CheckEntry[],
    };
  }

  async addCheck(reviewId: string, viewer: Viewer, dto: { method: CheckEntry['method']; who: string; result: CheckEntry['result']; note?: string }) {
    const r = await this.prisma.verificationReview.findUnique({ where: { id: reviewId }, select: { checks: true } });
    if (!r) throw new NotFoundException('Review not found');
    const me = await this.prisma.user.findUnique({ where: { id: viewer.id }, select: { firstName: true, lastName: true, email: true } });
    const entry: CheckEntry = {
      at: new Date().toISOString(),
      by: viewer.id,
      byName: [me?.firstName, me?.lastName].filter(Boolean).join(' ') || me?.email || 'Schoolbud',
      method: dto.method,
      who: dto.who.trim().slice(0, 120),
      result: dto.result,
      note: dto.note?.trim().slice(0, 1000) || undefined,
    };
    await this.prisma.verificationReview.update({
      where: { id: reviewId },
      data: { checks: [...((r.checks as unknown as CheckEntry[]) ?? []), entry] as unknown as Prisma.InputJsonValue },
    });
    return this.detail(reviewId);
  }

  async setRecheck(reviewId: string, docId: string, recheckOn: string | null) {
    const doc = await this.prisma.verificationDocument.findFirst({ where: { id: docId, reviewId }, select: { id: true } });
    if (!doc) throw new NotFoundException('Document not found');
    await this.prisma.verificationDocument.update({ where: { id: docId }, data: { recheckOn: recheckOn ? new Date(recheckOn) : null } });
    return this.detail(reviewId);
  }

  /** Approve: needs a call or visit that confirmed it. Opens the school, the proprietor seat, or both. */
  async approve(reviewId: string, viewer: Viewer) {
    const d = await this.detail(reviewId);
    if (d.status === 'APPROVED') return d;
    if (d.status !== 'IN_REVIEW') throw new BadRequestException('Only a review that was sent in can be approved.');
    if (d.dispute) throw new BadRequestException(`${d.school.name} already has an approved proprietor (${d.dispute}). Handle this through support.`);
    if (d.checklist.some((c) => !c.done)) throw new BadRequestException('Some documents on the checklist are missing.');
    if (!d.checks.some((c) => c.result === 'CONFIRMED')) throw new BadRequestException('Log a call or visit that confirmed it before approving.');

    if (d.kind !== 'OWNERSHIP' && d.school.registrationStatus !== 'VERIFIED') {
      await this.superSchools.verifySchool(d.school.id, viewer.id);
      await this.sendWaitingInvite(d.school.id);
    }
    if (d.claimant) await this.activateOwner(d.claimant.id);
    await this.prisma.verificationReview.update({
      where: { id: reviewId },
      data: { status: 'APPROVED', decidedAt: new Date(), decidedById: viewer.id, decisionNote: null },
    });
    if (d.claimant) await this.tellClaimant(reviewId, 'approved');
    return this.detail(reviewId);
  }

  /** Send back with a reason; they can upload again. Closing a school or a claim for good is separate. */
  async sendBack(reviewId: string, viewer: Viewer, note: string) {
    const d = await this.detail(reviewId);
    if (d.status !== 'IN_REVIEW') throw new BadRequestException('Only a review that was sent in can be sent back.');
    await this.prisma.$transaction([
      this.prisma.verificationReview.update({
        where: { id: reviewId },
        data: { status: 'REJECTED', decidedAt: new Date(), decidedById: viewer.id, decisionNote: note.trim().slice(0, 1000) },
      }),
      ...(d.claimant ? [this.prisma.schoolOwnership.update({ where: { id: d.claimant.id }, data: { status: 'INVITED' } })] : []),
    ]);
    await this.tellClaimant(reviewId, 'sent back', note);
    return this.detail(reviewId);
  }

  /** Close an ownership claim for good (a false claim, or one handled by support) */
  async closeClaim(ownershipId: string, reason: string) {
    const o = await this.prisma.schoolOwnership.findUnique({ where: { id: ownershipId } });
    if (!o || (o.status !== 'INVITED' && o.status !== 'IN_REVIEW')) throw new BadRequestException('Only an open claim can be closed.');
    await this.prisma.$transaction([
      this.prisma.schoolOwnership.update({
        where: { id: ownershipId },
        data: { status: 'REJECTED', activeKey: null, inviteTokenHash: null, endedAt: new Date(), endReason: reason.trim().slice(0, 500) },
      }),
      this.prisma.verificationReview.updateMany({ where: { ownershipId, status: { not: 'APPROVED' } }, data: { status: 'REJECTED', decisionNote: reason.trim().slice(0, 1000), decidedAt: new Date() } }),
    ]);
    return { closed: true };
  }

  /** A moved-over owner Schoolbud has now checked */
  async clearLightCheck(ownershipId: string) {
    await this.prisma.schoolOwnership.update({ where: { id: ownershipId }, data: { needsLightCheck: false } });
    return { ok: true };
  }

  /** A proprietor named at registration is invited once the school is verified */
  private async sendWaitingInvite(schoolId: string) {
    const claim = await this.prisma.schoolOwnership.findFirst({
      where: { schoolId, status: 'INVITED', userId: null, inviteExpiresAt: null, acceptedAt: null },
      include: { school: { select: { name: true } } },
    });
    if (!claim) return;
    const inviter = claim.invitedById
      ? await this.prisma.user.findUnique({ where: { id: claim.invitedById }, select: { firstName: true, lastName: true } })
      : null;
    const token = randomBytes(32).toString('hex');
    await this.prisma.schoolOwnership.update({
      where: { id: claim.id },
      data: { inviteTokenHash: hashToken(token), inviteExpiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000) },
    });
    await this.sendInvite(schoolId, claim.school.name, claim.email, claim.firstName, [inviter?.firstName, inviter?.lastName].filter(Boolean).join(' ') || claim.school.name, token);
  }

  private async activateOwner(ownershipId: string) {
    const o = await this.prisma.schoolOwnership.update({
      where: { id: ownershipId },
      data: { status: 'ACTIVE', approvedAt: new Date(), needsLightCheck: false },
    });
    // Keep the old owner flag in step: the owner's admin seat, if they have one, is the owner's
    if (o.userId) {
      const seat = await this.prisma.schoolAdmin.findFirst({ where: { schoolId: o.schoolId, userId: o.userId }, select: { id: true } });
      if (seat)
        await this.prisma.$transaction([
          this.prisma.schoolAdmin.updateMany({ where: { schoolId: o.schoolId, isOwner: true, id: { not: seat.id } }, data: { isOwner: false } }),
          this.prisma.schoolAdmin.update({ where: { id: seat.id }, data: { isOwner: true } }),
        ]);
    }
  }

  private async tellClaimant(reviewId: string, outcome: 'approved' | 'sent back', note?: string) {
    const r = await this.prisma.verificationReview.findUnique({
      where: { id: reviewId },
      include: { school: { select: { id: true, name: true } }, ownership: true },
    });
    if (!r) return;
    const school = r.school;
    // Who hears: the claimant for a claim; the school's leaders for the school's own documents
    const to: Array<{ userId: string; email: string | null; firstName: string }> = [];
    if (r.ownership?.userId) to.push({ userId: r.ownership.userId, email: r.ownership.email, firstName: r.ownership.firstName });
    if (r.kind === 'SCHOOL') {
      const leaders = await this.prisma.schoolAdmin.findMany({
        where: { schoolId: school.id, OR: [{ accessTier: 'PRINCIPAL' }, { isOwner: true }] },
        select: { userId: true, firstName: true, user: { select: { email: true } } },
      });
      for (const l of leaders) to.push({ userId: l.userId, email: l.user?.email ?? null, firstName: l.firstName });
    }
    const isClaim = r.kind !== 'SCHOOL';
    const link = isClaim ? '/dashboard/proprietor' : '/dashboard/school/settings/profile?tab=ownership';
    const title =
      outcome === 'approved'
        ? isClaim
          ? `You’re confirmed as proprietor of ${school.name}`
          : `${school.name} is verified`
        : 'Schoolbud needs more from you';
    const body =
      outcome === 'approved'
        ? isClaim
          ? 'Schoolbud checked your documents with the school. Your proprietor view is open.'
          : 'Schoolbud checked your documents. Everything on Schoolbud is open for your school.'
        : `Schoolbud looked at your documents and sent them back: ${note}. Upload what’s asked and send them again.`;
    try {
      await this.inbox.createAndFanOut(to.map((p) => ({ userId: p.userId, schoolId: isClaim ? null : school.id, type: 'VERIFICATION_DECIDED', title, subtitle: school.name, body, link })));
      // The school's own verified email already goes out from verifySchool; claims and send-backs get one here
      if (isClaim || outcome !== 'approved')
        await Promise.all(
          to
            .filter((p) => p.email)
            .map((p) =>
              this.email.sendFeeNoticeEmail({
                schoolId: school.id,
                schoolName: school.name,
                to: p.email!,
                fromPlatform: true,
                label: `Schoolbud · ${school.name}`,
                subject: title,
                heading: title,
                greeting: `Hello ${p.firstName},`,
                message: body,
                tone: outcome === 'approved' ? 'success' : 'warning',
                cta: { label: outcome === 'approved' ? 'Open Schoolbud' : 'Upload documents', path: link },
                footer: 'Sent by Schoolbud about your review.',
              }),
            ),
        );
    } catch (e) {
      this.logger.warn(`Review outcome notice failed for ${reviewId}: ${(e as Error).message}`);
    }
  }

  /** Each morning: tell Schoolbud which documents are due another look (an approval letter's expiry). Nothing locks. */
  @Cron('0 8 * * *', { timeZone: 'Africa/Lagos' })
  async recheckReminders() {
    const due = await this.prisma.verificationDocument.count({
      where: { recheckOn: { gte: new Date(Date.now() - 86_400_000), lte: new Date() } },
    });
    if (!due) return;
    const supers = await this.prisma.user.findMany({ where: { role: 'SUPER_ADMIN', accountStatus: 'ACTIVE' }, select: { id: true } });
    try {
      await this.inbox.createAndFanOut(
        supers.map((s) => ({
          userId: s.id,
          type: 'VERIFICATION_RECHECK',
          title: `${due} school document${due === 1 ? '' : 's'} due a re-check`,
          body: 'Open the review queue to see which.',
          link: '/dashboard/super-admin/verifications',
        })),
      );
    } catch (e) {
      this.logger.warn(`Re-check reminder failed: ${(e as Error).message}`);
    }
  }
}

export type { VerificationStatus };
