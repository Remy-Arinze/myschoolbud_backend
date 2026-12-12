import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PaymentsService } from './payments.service';
import { isFastSubscriptionMode } from '../subscriptions/subscription-dev.config';

/** Charges saved cards for plans that have ended, and reminds schools before. */
@Injectable()
export class PaymentsRenewalScheduler {
  private readonly logger = new Logger(PaymentsRenewalScheduler.name);

  constructor(private readonly payments: PaymentsService) {}

  // An hour after the 08:00 billing lifecycle, so failures land in a grace period that already exists
  @Cron('0 9 * * *')
  async runDaily(): Promise<void> {
    await this.run();
  }

  /** In fast-dev mode periods last a day or less; check often. */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async runFastDevTick(): Promise<void> {
    if (!isFastSubscriptionMode()) return;
    await this.run();
  }

  private async run(): Promise<void> {
    try {
      await this.payments.runAutoRenewals();
    } catch (e) {
      this.logger.error(`Auto-renew run failed: ${e}`, e instanceof Error ? e.stack : undefined);
    }
  }
}
