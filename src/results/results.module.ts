import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { SchoolSettingsModule } from '../school-settings/school-settings.module';
import { NotificationModule } from '../notification/notification.module';
import { ResultsService } from './results.service';
import { ReportCardPdfService } from './report-card-pdf.service';
import { ResultsController, StudentResultsController } from './results.controller';

@Module({
  imports: [DatabaseModule, SchoolSettingsModule, NotificationModule],
  controllers: [ResultsController, StudentResultsController],
  providers: [ResultsService, ReportCardPdfService],
  exports: [ResultsService, ReportCardPdfService],
})
export class ResultsModule {}
