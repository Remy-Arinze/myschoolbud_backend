import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { TermBillingService } from './term-billing.service';
import { isFastSubscriptionMode } from '../../subscriptions/subscription-dev.config';

/** Term bills: counted, issued, reminded and charged at 06:00 Lagos (before the 08:00 lifecycle). */
@Injectable()
export class TermBillingScheduler {
  private readonly logger = new Logger(TermBillingScheduler.name);
  private running = false;

  constructor(private readonly termBilling: TermBillingService) {}

  @Cron('0 6 * * *', { timeZone: 'Africa/Lagos' })
  async runDaily() {
    await this.run();
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async runFastDevTick() {
    if (!isFastSubscriptionMode()) return;
    await this.run();
  }

  private async run() {
    if (this.running) return;
    this.running = true;
    try {
      await this.termBilling.runDaily();
    } catch (e) {
      this.logger.error(`Term billing run failed: ${e}`, e instanceof Error ? e.stack : undefined);
    } finally {
      this.running = false;
    }
  }
}
