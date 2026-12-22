import { Injectable, Logger, BadRequestException, ForbiddenException, OnModuleInit } from '@nestjs/common';
import { Prisma, SchoolBillingPhase, SubscriptionTier } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { SubscriptionsService } from './subscriptions.service';
import { SubscriptionAuditService } from './subscription-audit.service';
import { SubscriptionTier as SubTierDto } from './dto/subscription.dto';
import { operationalEnrollmentWhere } from './enrollment-operational';
import { NotificationService } from '../notification/notification.service';
import { EmailService } from '../email/email.service';
import {
  describeFastSubscriptionMode,
  getSubscriptionGraceDays,
  addGracePeriod,
  addActionPeriod,
  getSubscriptionGraceReminderDays,
  isFastSubscriptionMode,
} from './subscription-dev.config';
import { FREE_LIMITS, forgetPlanAccess, freeStudentLimit, planAccess } from './plan-access';

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function calendarDaysAfter(from: Date, to: Date): number {
  const a = startOfUtcDay(from).getTime();
  const b = startOfUtcDay(to).getTime();
  return Math.floor((b - a) / 86400000);
}

function day(d: Date): string {
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });
}

const PAID_TIERS: SubscriptionTier[] = [
  SubscriptionTier.CORE,
  SubscriptionTier.PRO,
  SubscriptionTier.PRO_PLUS,
  SubscriptionTier.CUSTOM,
];

@Injectable()
export class SubscriptionBillingService implements OnModuleInit {
  private readonly logger = new Logger(SubscriptionBillingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly subscriptions: SubscriptionsService,
    private readonly notifications: NotificationService,
    private readonly audit: SubscriptionAuditService,
    private readonly email: EmailService,
  ) {}

  /** "Remind the principal" presses, so one admin can't send more than one a day. */
  private readonly principalNudges = new Map<string, number>();

  /** On startup, reconcile any stale billing phases (e.g. if the cron job failed or the server
   *  was down during a phase transition). This ensures the DB is the source of truth and the
   *  system self-heals after a restart.
   */
  async onModuleInit() {
    if (isFastSubscriptionMode()) {
      this.logger.warn(describeFastSubscriptionMode());
    }
    try {
      this.logger.log('Running startup billing phase reconciliation...');
      await this.runDailyBillingLifecycle();
      this.logger.log('Startup billing phase reconciliation complete');
    } catch (error) {
      this.logger.error(`Startup billing phase reconciliation failed: ${error}`);
      // Don't throw — allow the app to start even if reconciliation fails
    }
  }

  private caps(tier: SubscriptionTier) {
    return this.subscriptions.getTierLimitCaps(tier as SubTierDto);
  }

  async appendAuditLog(schoolId: string, action: string, actorUserId?: string | null, payload?: Record<string, unknown>) {
    await this.audit.logChange({
      schoolId,
      action,
      actorUserId: actorUserId ?? undefined,
      payload,
    });
  }

  /** After successful Paystack payment — atomically update subscription fields, clear grace,
   *  unlock billing-locked enrollments, and unsuspend staff in a single transaction.
   *
   *  @param schoolId  The school whose subscription was just paid.
   *  @param subscriptionUpdate  Optional subscription field overrides (tier, endDate, limits, credits).
   *                             When provided the subscription row is updated inside the same transaction
   *                             so there is never a window where endDate is updated but billingPhase is stale.
   */
  async onSuccessfulPaidRenewal(
    schoolId: string,
    subscriptionUpdate?: {
      tier?: SubscriptionTier;
      planId?: string;
      endDate?: Date;
      isActive?: boolean;
      maxStudents?: number;
      maxTeachers?: number;
      maxAdmins?: number;
      aiCredits?: number;
      aiCreditsUsed?: number;
      lastCreditReset?: Date;
      paystackSubscriptionCode?: string;
      paystackEmailToken?: string;
      paystackCustomerId?: string;
      isRecurring?: boolean;
      billingYearly?: boolean;
      lastAutoChargeAt?: Date | null;
      autoChargeFailures?: number;
      autoRenew?: boolean;
      cardAuthorizationCode?: string | null;
      cardEmail?: string | null;
      cardLast4?: string | null;
      cardBrand?: string | null;
      cardBank?: string | null;
      cardExpMonth?: string | null;
      cardExpYear?: string | null;
      cardSavedAt?: Date | null;
      billingModel?: 'FLAT_PERIOD' | 'PER_STUDENT_TERM';
      termBillingSince?: Date | null;
    },
    actorUserId?: string,
  ): Promise<void> {
    const currentSub = await this.prisma.subscription.findUnique({
      where: { schoolId },
    });

    await this.prisma.$transaction([
      this.prisma.subscription.update({
        where: { schoolId },
        data: {
          // Apply any subscription field updates first, then always reset billing phase
          ...(subscriptionUpdate ?? {}),
          billingPhase: SchoolBillingPhase.OK,
          gracePeriodEndsAt: null,
          billingGraceReminderLastAt: null,
          movedToFreeAt: null,
          movedToFreeReason: null,
        },
      }),
      this.prisma.enrollment.updateMany({
        where: { schoolId, billingLocked: true },
        data: { billingLocked: false, isActive: true },
      }),
      this.prisma.teacher.updateMany({
        where: { schoolId, billingSuspended: true },
        data: { billingSuspended: false },
      }),
      this.prisma.schoolAdmin.updateMany({
        where: { schoolId, billingSuspended: true },
        data: { billingSuspended: false },
      }),
    ]);

    await this.audit.logChange({
      schoolId,
      action: 'RENEWAL_SUCCESS',
      actorUserId,
      previousTier: currentSub?.tier,
      newTier: subscriptionUpdate?.tier ?? currentSub?.tier,
      previousEndDate: currentSub?.endDate ?? undefined,
      newEndDate: subscriptionUpdate?.endDate ?? currentSub?.endDate ?? undefined,
      payload: { ...subscriptionUpdate },
    });
    
    forgetPlanAccess(schoolId);
    this.logger.log(`Billing: renewal cleared billing locks for school ${schoolId}`);
  }

  /**
   * Every paid school, daily: paid → grace (14 days, everything on) → admin action required
   * (30 days: paid extras pause, the principal is asked to renew or move to Free) → Free, by itself.
   * Nobody is locked out at any step.
   */
  async runDailyBillingLifecycle(): Promise<void> {
    const now = new Date();
    const subs = await this.prisma.subscription.findMany({
      where: {
        tier: { in: PAID_TIERS },
        endDate: { not: null },
      },
      include: { school: { select: { id: true, name: true } } },
    });

    for (const sub of subs) {
      try {
        await this.lifecycleFor(sub, now);
      } catch (e) {
        this.logger.error(`Billing lifecycle failed for school ${sub.schoolId}: ${e}`);
      }
    }
  }

  private async lifecycleFor(
    sub: Prisma.SubscriptionGetPayload<{ include: { school: { select: { id: true; name: true } } } }>,
    now: Date,
  ) {
    const end = sub.endDate!;
    const schoolName = sub.school?.name ?? 'Your school';
    if (now.getTime() <= end.getTime()) {
      if (sub.billingPhase !== SchoolBillingPhase.OK) {
        await this.prisma.subscription.update({
          where: { id: sub.id },
          data: { billingPhase: SchoolBillingPhase.OK, gracePeriodEndsAt: null },
        });
        forgetPlanAccess(sub.schoolId);
      }
      return;
    }

    const graceEnd = addGracePeriod(end);
    const actionEnd = addActionPeriod(graceEnd);

    if (now.getTime() <= graceEnd.getTime()) {
      const graceDay = calendarDaysAfter(end, now) + 1;
      // Only write when something changed: this runs for every paid school, often
      if (sub.billingPhase !== SchoolBillingPhase.GRACE_PERIOD || sub.gracePeriodEndsAt?.getTime() !== graceEnd.getTime()) {
        await this.prisma.subscription.update({
          where: { id: sub.id },
          data: { billingPhase: SchoolBillingPhase.GRACE_PERIOD, gracePeriodEndsAt: graceEnd },
        });
        forgetPlanAccess(sub.schoolId);
      }

      const graceDays = getSubscriptionGraceDays();
      if (getSubscriptionGraceReminderDays().includes(graceDay) && this.notRemindedToday(sub.billingGraceReminderLastAt, now)) {
        this.notifications.emitSubscriptionBillingReminder({
          schoolId: sub.schoolId,
          schoolName,
          kind: 'GRACE_PERIOD',
          graceEndsAt: graceEnd.toISOString(),
          graceDay,
          timestamp: now.toISOString(),
        });
        // Email the first day and three days before the end; the bell covers the rest
        if (graceDay === 1 || graceDay === Math.max(1, graceDays - 3)) {
          void this.emailPayers(sub.schoolId, schoolName, {
            subject: graceDay === 1 ? 'Your Schoolbud plan has ended' : `Renew by ${day(graceEnd)} to keep Lois and your extras`,
            heading: graceDay === 1 ? 'Your plan has ended' : 'A few days left',
            message:
              `Your paid plan ended on ${day(end)}. Everything keeps working, Lois included, until ${day(graceEnd)}. ` +
              'Renew before then and nothing changes for your school.',
            tone: 'warning',
          });
        }
        await this.prisma.subscription.update({ where: { id: sub.id }, data: { billingGraceReminderLastAt: now } });
      }
      return;
    }

    if (now.getTime() <= actionEnd.getTime()) {
      if (sub.billingPhase !== SchoolBillingPhase.ADMIN_ACTION_REQUIRED) {
        await this.prisma.subscription.update({
          where: { id: sub.id },
          data: { billingPhase: SchoolBillingPhase.ADMIN_ACTION_REQUIRED, billingGraceReminderLastAt: now },
        });
        forgetPlanAccess(sub.schoolId);
        this.notifications.emitSubscriptionBillingReminder({
          schoolId: sub.schoolId,
          schoolName,
          kind: 'ADMIN_ACTION_REQUIRED',
          graceEndsAt: actionEnd.toISOString(),
          graceDay: getSubscriptionGraceDays() + 1,
          timestamp: now.toISOString(),
        });
        void this.emailPayers(sub.schoolId, schoolName, {
          subject: 'Lois and your paid extras are paused',
          heading: 'Please renew or choose Free',
          message:
            'Your grace period has ended, so Lois, Insights, auto-arrange and Bursary’s extras are paused. ' +
            'Everyone at your school can still sign in and work as normal. ' +
            `Renew to turn everything back on. If nothing is chosen by ${day(actionEnd)}, your school moves to the Free plan by itself.`,
          tone: 'warning',
        });
        await this.appendAuditLog(sub.schoolId, 'billing_phase_admin_action_required', null, { previousPhase: sub.billingPhase });
        this.logger.warn(`Billing: school ${sub.schoolId} requires admin renewal or downgrade`);
        return;
      }
      // One last nudge a week before the school moves to Free by itself
      const daysLeft = Math.ceil((actionEnd.getTime() - now.getTime()) / 86_400_000);
      if (daysLeft === 7 && this.notRemindedToday(sub.billingGraceReminderLastAt, now)) {
        this.notifications.emitSubscriptionBillingReminder({
          schoolId: sub.schoolId,
          schoolName,
          kind: 'ADMIN_ACTION_REQUIRED',
          graceEndsAt: actionEnd.toISOString(),
          graceDay: getSubscriptionGraceDays() + 1,
          timestamp: now.toISOString(),
        });
        void this.emailPayers(sub.schoolId, schoolName, {
          subject: `Your school moves to Free on ${day(actionEnd)}`,
          heading: 'One week left',
          message: `Renew before ${day(actionEnd)} to keep your plan. After that your school moves to the Free plan; nobody loses access.`,
          tone: 'warning',
        });
        await this.prisma.subscription.update({ where: { id: sub.id }, data: { billingGraceReminderLastAt: now } });
      }
      return;
    }

    await this.moveToFree(sub.schoolId, null, 'LAPSED');
  }

  private notRemindedToday(last: Date | null, now: Date) {
    return !last || startOfUtcDay(last).getTime() < startOfUtcDay(now).getTime();
  }

  /** The principals and the owner: the people who can pay. */
  private async payerEmails(schoolId: string): Promise<string[]> {
    const [admins, school] = await Promise.all([
      this.prisma.schoolAdmin.findMany({
        where: { schoolId, OR: [{ accessTier: 'PRINCIPAL' }, { isOwner: true }] },
        select: { user: { select: { email: true } } },
      }),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { email: true } }),
    ]);
    const all = [...admins.map((a) => a.user?.email), school?.email];
    return [...new Set(all.filter((e): e is string => !!e))];
  }

  private async emailPayers(
    schoolId: string,
    schoolName: string,
    o: { subject: string; heading: string; message: string; tone?: 'info' | 'success' | 'warning' },
  ) {
    try {
      for (const to of await this.payerEmails(schoolId)) {
        await this.email.sendBillingEmail({ schoolId, schoolName, to, ...o });
      }
    } catch (e) {
      this.logger.warn(`Billing email failed for school ${schoolId}: ${e}`);
    }
  }

  async getAdminBillingState(schoolId: string) {
    const sub = await this.subscriptions.getOrCreateSubscription(schoolId);
    const row = await this.prisma.subscription.findUnique({
      where: { schoolId },
      select: {
        billingPhase: true,
        gracePeriodEndsAt: true,
        endDate: true,
        tier: true,
        movedToFreeAt: true,
      },
    });

    const opStudentCount = await this.prisma.student.count({
      where: {
        enrollments: { some: { schoolId, ...operationalEnrollmentWhere } },
      },
    });
    const freeCap = this.caps(SubscriptionTier.FREE).maxStudents;

    return {
      phase: row?.billingPhase ?? SchoolBillingPhase.OK,
      tier: sub.tier,
      paidEndDate: row?.endDate ?? null,
      graceEndsAt: row?.gracePeriodEndsAt ?? null,
      operationalStudentCount: opStudentCount,
      freeTierStudentCap: freeCap,
      graceDaysTotal: getSubscriptionGraceDays(),
      /** When the school moves to Free by itself if nobody renews */
      movesToFreeAt: row?.endDate && row.billingPhase !== SchoolBillingPhase.OK ? addActionPeriod(addGracePeriod(row.endDate)) : null,
      movedToFreeAt: row?.movedToFreeAt ?? null,
    };
  }

  async getUiBillingFlags(
    schoolId: string,
    role: string,
    profileId: string | null | undefined,
    adminIsPrincipal: boolean,
  ) {
    const row = await this.prisma.subscription.findUnique({
      where: { schoolId },
      select: { billingPhase: true, endDate: true, tier: true, movedToFreeAt: true },
    });

    // Self-heal: if the DB phase says blocked/grace but endDate is in the future (e.g. payment
    // succeeded but the cron hasn't run yet, or the phase was never reset after renewal), treat
    // the subscription as OK so the blocking modal doesn't persist after a successful payment.
    let phase = row?.billingPhase ?? SchoolBillingPhase.OK;
    if (phase !== SchoolBillingPhase.OK && row?.endDate && row.endDate.getTime() > Date.now()) {
      phase = SchoolBillingPhase.OK;
      forgetPlanAccess(schoolId);
      this.prisma.subscription
        .update({
          where: { schoolId },
          data: { billingPhase: SchoolBillingPhase.OK, gracePeriodEndsAt: null, billingGraceReminderLastAt: null },
        })
        .catch((err) => this.logger.error(`Failed to self-heal stale billingPhase for school ${schoolId}: ${err}`));
    }

    const lapsed = phase === SchoolBillingPhase.ADMIN_ACTION_REQUIRED || (row?.tier === SubscriptionTier.FREE && !!row?.movedToFreeAt);
    const access = lapsed ? await planAccess(this.prisma, schoolId) : null;
    let viewOnly = false;
    if (role === 'SCHOOL_ADMIN' && profileId && !adminIsPrincipal) {
      const a = await this.prisma.schoolAdmin.findFirst({ where: { id: profileId, schoolId }, select: { billingSuspended: true } });
      viewOnly = !!a?.billingSuspended;
    }
    /**
     * For everyone who isn't the principal: a calm note that the plan has ended, so staff know why
     * Lois or an extra is missing and can nudge whoever pays. Students get none (only a short note
     * where a paused feature would be), so a school isn't embarrassed in front of children.
     */
    const staffNotice =
      (role === 'TEACHER' || (role === 'SCHOOL_ADMIN' && !adminIsPrincipal)) && (lapsed || viewOnly)
        ? {
            kind: phase === SchoolBillingPhase.ADMIN_ACTION_REQUIRED ? ('PLAN_ENDED' as const) : ('ON_FREE' as const),
            viewOnly,
            overFreeLimits: !!access?.overFreeLimits,
            canRemind: role === 'SCHOOL_ADMIN',
          }
        : null;

    if (role === 'SCHOOL_ADMIN' && adminIsPrincipal) {
      return {
        showGraceBanner: phase === SchoolBillingPhase.GRACE_PERIOD,
        blockAdminDashboard: phase === SchoolBillingPhase.ADMIN_ACTION_REQUIRED,
        teacherBillingLimited: false,
        staffNotice: null,
      };
    }
    return { showGraceBanner: false, blockAdminDashboard: false, teacherBillingLimited: false, staffNotice };
  }

  /** An admin asks the principal to sort out the plan. In-app, at most once a day per admin. */
  async remindPrincipal(schoolId: string, userId: string, senderName: string) {
    const key = `${schoolId}:${userId}`;
    const last = this.principalNudges.get(key) ?? 0;
    if (Date.now() - last < 86_400_000) return { sent: false, alreadyToday: true };
    this.principalNudges.set(key, Date.now());
    const principals = await this.prisma.schoolAdmin.findMany({
      where: { schoolId, OR: [{ accessTier: 'PRINCIPAL' }, { isOwner: true }] },
      select: { userId: true },
    });
    await this.notifications.notifyUsers(
      principals.map((p) => p.userId),
      {
        schoolId,
        role: 'SCHOOL_ADMIN',
        type: 'SUBSCRIPTION_BILLING_REMINDER',
        title: 'Subscription',
        subtitle: 'From your team',
        body: `${senderName} is asking you to renew the school’s Schoolbud plan, so Lois and the paid extras come back.`,
        link: '/dashboard/school/subscription',
        metadata: { kind: 'STAFF_NUDGE' },
      },
    );
    return { sent: true, alreadyToday: false };
  }

  async getDowngradePreview(schoolId: string) {
    const subRow = await this.prisma.subscription.findUnique({
      where: { schoolId },
      select: { billingPhase: true, tier: true, endDate: true },
    });
    if (subRow?.billingPhase !== SchoolBillingPhase.ADMIN_ACTION_REQUIRED) {
      throw new BadRequestException('Downgrade is only available after your grace period ends.');
    }

    const [students, teachers, viewOnlyAdmins] = await Promise.all([
      this.prisma.student.count({ where: { enrollments: { some: { schoolId, ...operationalEnrollmentWhere } } } }),
      this.prisma.teacher.count({ where: { schoolId } }),
      this.adminsBeyondFree(this.prisma, schoolId),
    ]);
    const freeMaxStudents = freeStudentLimit();
    return {
      operationalStudentCount: students,
      teacherCount: teachers,
      freeMaxStudents,
      freeMaxTeachers: FREE_LIMITS.teachers,
      freeMaxAdmins: FREE_LIMITS.admins,
      overFreeLimits: students > freeMaxStudents || teachers > FREE_LIMITS.teachers,
      /** Admins who become view-only: they can still look things up, not change them */
      adminsToViewOnly: viewOnlyAdmins.map((a) => ({ id: a.id, name: `${a.firstName} ${a.lastName}`.trim(), role: a.role })),
      movesToFreeAt: subRow.endDate ? addActionPeriod(addGracePeriod(subRow.endDate)) : null,
      // Old screens asked the principal to pick students to keep. Nobody is locked out any more.
      requiresStudentPick: false,
      pickExactly: 0,
      enrollments: [],
      staffToPause: [],
      studentsToLockIfNoSelection: 0,
      teachersToSuspendIfNoAction: 0,
      adminsToSuspendIfNoAction: viewOnlyAdmins.length,
    };
  }

  /** The principal moves the school to Free instead of renewing. Nobody loses access. */
  async executeDowngradeToFree(schoolId: string, _keepEnrollmentIds: string[], actorUserId: string) {
    const subRow = await this.prisma.subscription.findUnique({ where: { schoolId }, select: { billingPhase: true } });
    if (subRow?.billingPhase !== SchoolBillingPhase.ADMIN_ACTION_REQUIRED) {
      throw new BadRequestException('Downgrade is only available when billing requires admin action.');
    }
    await this.moveToFree(schoolId, actorUserId, 'CHOSEN');
  }

  /**
   * The school leaves its paid plan for Free. Every student, teacher and admin keeps signing in.
   * Paid extras switch off with the plan; admins beyond Free's seats (never a principal or the
   * owner) become view-only; and while the school has more people than Free covers it can't add
   * people or start a new term. Paying again restores everything at once.
   */
  async moveToFree(schoolId: string, actorUserId: string | null, reason: 'LAPSED' | 'CHOSEN') {
    const free = this.caps(SubscriptionTier.FREE);
    const freePlan = await this.prisma.subscriptionPlan.findFirst({ where: { tierCode: SubscriptionTier.FREE, isPublic: true } });
    const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } });

    let viewOnly = 0;
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.subscription.update({
        where: { schoolId },
        data: {
          tier: SubscriptionTier.FREE,
          planId: freePlan?.id,
          endDate: null,
          billingPhase: SchoolBillingPhase.OK,
          gracePeriodEndsAt: null,
          billingGraceReminderLastAt: null,
          maxStudents: free.maxStudents,
          maxTeachers: free.maxTeachers,
          maxAdmins: free.maxAdmins,
          aiCredits: free.aiCredits,
          aiCreditsUsed: 0,
          lastCreditReset: new Date(),
          // Free has no term bills: unpaid ones stop counting
          billingModel: 'FLAT_PERIOD',
          pendingTier: null,
          termBillingSince: null,
          movedToFreeAt: new Date(),
          movedToFreeReason: reason,
        },
      });
      // Unpaid term bills stop counting. Keep this note: a late payment on one of these bills restores the plan.
      // Bud lines stay linked to a voided bill; the next bill picks them up (BudBundleService), so nothing is charged twice.
      await tx.schoolTermBill.updateMany({ where: { schoolId, status: 'OPEN' }, data: { status: 'VOID', note: 'Moved to Free' } });
      // Fee plans stop adding the Bud line on Free
      await tx.feePocket.updateMany({ where: { schoolId, includesBud: true }, data: { includesBud: false } });
      const extra = await this.adminsBeyondFree(tx, schoolId);
      if (extra.length) {
        await tx.schoolAdmin.updateMany({ where: { id: { in: extra.map((a) => a.id) } }, data: { billingSuspended: true } });
      }
      viewOnly = extra.length;
    });
    forgetPlanAccess(schoolId);

    const sub = await this.prisma.subscription.findUnique({ where: { schoolId } });
    if (sub) await this.subscriptions.syncToolAccessForTier(schoolId, sub.id, SubTierDto.FREE);

    await this.appendAuditLog(schoolId, reason === 'LAPSED' ? 'moved_to_free_after_lapse' : 'downgrade_to_free', actorUserId, {
      viewOnlyAdmins: viewOnly,
    });
    if (reason === 'LAPSED') {
      void this.emailPayers(schoolId, school?.name ?? 'Your school', {
        subject: 'Your school is now on the Free plan',
        heading: 'Moved to Free',
        message:
          'Your Schoolbud plan wasn’t renewed, so your school is now on the Free plan. Everyone can still sign in, ' +
          'and nothing has been deleted. Renew any time to turn Lois and your paid extras back on.',
        tone: 'info',
      });
    }
    this.logger.warn(`Billing: school ${schoolId} moved to Free (${reason})`);
  }

  /** Admins past Free's seats, newest first. Principals and the owner always keep their seat. */
  private async adminsBeyondFree(db: Prisma.TransactionClient | PrismaService, schoolId: string) {
    const admins = await db.schoolAdmin.findMany({
      where: { schoolId },
      orderBy: { createdAt: 'asc' },
      select: { id: true, firstName: true, lastName: true, role: true, accessTier: true, isOwner: true },
    });
    const keep = admins.filter((a) => a.accessTier === 'PRINCIPAL' || a.isOwner);
    const rest = admins.filter((a) => !(a.accessTier === 'PRINCIPAL' || a.isOwner));
    const seatsLeft = Math.max(0, FREE_LIMITS.admins - keep.length);
    // The longest-serving admins keep their seats
    return rest.slice(seatsLeft);
  }

  async assertTeacherMayWrite(schoolId: string, teacherId: string): Promise<void> {
    const t = await this.prisma.teacher.findFirst({
      where: { id: teacherId, schoolId },
      select: { billingSuspended: true },
    });
    if (t?.billingSuspended) {
      throw new ForbiddenException(
        'Your staff access is limited until your school completes a subscription update. Please contact your administrator.',
      );
    }
  }

  async assertSchoolAdminNotBillingSuspended(schoolId: string, schoolAdminId: string): Promise<void> {
    const a = await this.prisma.schoolAdmin.findFirst({
      where: { id: schoolAdminId, schoolId },
      select: { billingSuspended: true },
    });
    if (a?.billingSuspended) {
      throw new ForbiddenException(
        'Your staff access is limited until your school completes a subscription update. Please contact your administrator.',
      );
    }
  }

  async assertStudentEnrollmentOperational(studentId: string, schoolId: string): Promise<void> {
    const ok = await this.prisma.enrollment.findFirst({
      where: { studentId, schoolId, ...operationalEnrollmentWhere },
    });
    if (!ok) {
      const locked = await this.prisma.enrollment.findFirst({
        where: { studentId, schoolId, billingLocked: true },
      });
      if (locked) {
        throw new ForbiddenException('Your account is temporarily unavailable. Please contact your school.');
      }
      throw new ForbiddenException('No active enrollment for this school.');
    }
  }

  /**
   * Paystack says a recurring charge failed. Before the paid-through date that changes nothing
   * yet (we retry, and the daily run starts grace when the date passes); after it, grace counts
   * from the paid-through date like any other lapse.
   */
  async handleFailedRenewal(schoolId: string, reason?: string) {
    const sub = await this.prisma.subscription.findUnique({ where: { schoolId } });
    if (!sub) return;
    await this.audit.logChange({ schoolId, action: 'PAYMENT_FAILED', payload: { reason } });
    if (sub.billingPhase !== SchoolBillingPhase.OK) return;
    if (!sub.endDate || sub.endDate.getTime() > Date.now()) return;
    const graceEnd = addGracePeriod(sub.endDate);
    await this.prisma.subscription.update({
      where: { schoolId },
      data: { billingPhase: SchoolBillingPhase.GRACE_PERIOD, gracePeriodEndsAt: graceEnd },
    });
    forgetPlanAccess(schoolId);
    this.notifications.emitSubscriptionBillingReminder({
      schoolId,
      schoolName: await this.schoolName(schoolId),
      kind: 'GRACE_PERIOD',
      graceEndsAt: graceEnd.toISOString(),
      graceDay: calendarDaysAfter(sub.endDate, new Date()) + 1,
      timestamp: new Date().toISOString(),
    });
  }

  private async schoolName(schoolId: string): Promise<string> {
    const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } });
    return school?.name ?? 'Your school';
  }

  /**
   * Paystack turned off the school's recurring subscription (cancelled, or the card kept failing).
   * That only stops future charges: the school keeps what it paid for, and the daily run takes it
   * through grace and the rest when the paid-through date passes. It no longer locks anyone.
   */
  async lockSchoolDueToPayment(schoolId: string, reason?: string) {
    await this.prisma.subscription.update({ where: { schoolId }, data: { isRecurring: false } });
    await this.audit.logChange({ schoolId, action: 'RECURRING_DISABLED', payload: { reason } });
  }
}
