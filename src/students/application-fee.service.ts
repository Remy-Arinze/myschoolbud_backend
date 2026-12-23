import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { AdmissionStatus, SubscriptionTier } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { PortalsService } from '../portals/portals.service';
import {
  APPLICATION_FEE_PAID_EVENT,
  APPLICATION_FEE_REF_PREFIX,
  FeeOnlineService,
  type ApplicationFeePaid,
} from '../bursary/fee-online.service';
import { AdmissionStagesService } from './admission-stages.service';

/** Plans that can charge an application fee. */
const FEE_TIERS: SubscriptionTier[] = [SubscriptionTier.PRO, SubscriptionTier.PRO_PLUS, SubscriptionTier.CUSTOM];
const CLOSED: AdmissionStatus[] = [AdmissionStatus.ACCEPTED, AdmissionStatus.DECLINED, AdmissionStatus.WITHDRAWN];

/**
 * An optional fee a family pays online after applying. The money settles to the school's own
 * payout account through Bursary online payments; Schoolbud only adds its usual processing fee,
 * which the family pays on top. Pro plans only, and only while the school's payout account is live.
 */
@Injectable()
export class ApplicationFeeService {
  private readonly logger = new Logger(ApplicationFeeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly online: FeeOnlineService,
    private readonly portals: PortalsService,
    private readonly notifications: NotificationService,
  ) {}

  /** Can this school charge a fee now, and how much it is set to. */
  async availability(schoolId: string) {
    const [sub, policy, online] = await Promise.all([
      this.prisma.subscription.findUnique({ where: { schoolId }, select: { tier: true, billingPhase: true } }),
      this.prisma.admissionPolicy.findUnique({ where: { schoolId }, select: { applicationFee: true } }),
      this.online.isEnabled(schoolId),
    ]);
    const pro = !!sub && FEE_TIERS.includes(sub.tier) && sub.billingPhase !== 'ADMIN_ACTION_REQUIRED';
    const reason = !pro ? 'PLAN' : !online ? 'PAYOUT' : null;
    return { available: !reason, reason, amount: policy?.applicationFee ?? null };
  }

  /** The fee a new application is asked for, or null. */
  async feeForNewApplication(schoolId: string) {
    const a = await this.availability(schoolId);
    return a.available && a.amount && a.amount > 0 ? a.amount : null;
  }

  private async byToken(token: string) {
    const a = await this.prisma.admissionApplication.findUnique({ where: { statusToken: token } });
    if (!a) throw new NotFoundException('We could not find that application. Check the link in your email.');
    return a;
  }

  /** The family starts paying from their status page. */
  async start(token: string) {
    const a = await this.byToken(token);
    if (!a.feeAmount) throw new BadRequestException('There is no application fee to pay.');
    if (a.feePaidAt) throw new BadRequestException('The application fee is already paid.');
    if (CLOSED.includes(a.status)) throw new BadRequestException('This application is closed.');
    const base = await this.portals.getSchoolFrontendUrl(a.schoolId);
    const started = await this.online.startApplicationFee(a.schoolId, {
      applicationId: a.id,
      amount: a.feeAmount,
      email: a.parentEmail || a.email || `admissions+${a.id}@myschoolbud.com`,
      payer: `${a.firstName} ${a.lastName}`,
      // Paystack adds ?reference=… on the way back
      callbackUrl: `${base}/admission/status/${encodeURIComponent(token)}`,
    });
    return { authorizationUrl: started.authorizationUrl, amount: started.amount, fee: started.fee, total: started.total };
  }

  /** Back from Paystack: check with Paystack (never the browser) and record it. */
  async verify(token: string, reference: string) {
    const a = await this.byToken(token);
    if (!a.feePaidAt && typeof reference === 'string' && reference.startsWith(APPLICATION_FEE_REF_PREFIX)) {
      const paid = await this.online.confirmApplicationFee(reference);
      if (paid && paid.applicationId !== a.id) throw new BadRequestException('That payment is for another application.');
    }
    const after = await this.prisma.admissionApplication.findUnique({ where: { id: a.id }, select: { feePaidAt: true } });
    return { paid: !!after?.feePaidAt, paidAt: after?.feePaidAt ?? null };
  }

  /** From the webhook or the return page; only the first one counts. */
  @OnEvent(APPLICATION_FEE_PAID_EVENT, { async: true, promisify: true })
  async onPaid(e: ApplicationFeePaid) {
    const a = await this.prisma.admissionApplication.findUnique({ where: { id: e.applicationId } });
    if (!a || a.feePaidAt) return;
    const done = await this.prisma.admissionApplication.updateMany({
      where: { id: a.id, feePaidAt: null },
      data: {
        feePaidAt: e.paidAt,
        feeReference: e.reference,
        timeline: AdmissionStagesService.add(a.timeline, { stage: 'FEE_PAID', by: a.parentName || null, note: `₦${(e.paidKobo / 100).toLocaleString('en-NG')}` }),
      },
    });
    if (!done.count) return;
    this.logger.log(`Application fee paid for ${a.id} (${e.reference})`);
    void this.notifications
      .notifySchoolAdmins(a.schoolId, {
        type: 'ADMISSION_FEE_PAID',
        title: `${a.firstName} ${a.lastName} paid the application fee`,
        subtitle: 'Admissions',
        body: `₦${(e.paidKobo / 100).toLocaleString('en-NG')}, settling to your payout account.`,
        link: '/dashboard/school/applications',
        metadata: { applicationId: a.id },
      })
      .catch(() => undefined);
  }
}
