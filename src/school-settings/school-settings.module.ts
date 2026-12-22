import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { VectorQueueModule } from '../ai/vector-queue.module';
import { SchoolSettingsController } from './school-settings.controller';
import { SchoolSettingsService } from './school-settings.service';
import { AiCreditLimitsModule } from './ai-credit-limits.module';

@Module({
  imports: [DatabaseModule, VectorQueueModule, AiCreditLimitsModule],
  controllers: [SchoolSettingsController],
  providers: [SchoolSettingsService],
  exports: [SchoolSettingsService],
})
export class SchoolSettingsModule {}
