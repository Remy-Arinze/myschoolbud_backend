import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { AiCreditLimitsService } from './ai-credit-limits.service';

/** Per-person AI credit limits, shared by the AI routes, scheme generation and settings. */
@Module({
  imports: [DatabaseModule],
  providers: [AiCreditLimitsService],
  exports: [AiCreditLimitsService],
})
export class AiCreditLimitsModule {}
