import { TeachingLoadAlertsService } from './teaching-load-alerts.service';
import { Module, forwardRef } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { TimetableController } from './timetable.controller';
import { TimetableService } from './timetable.service';
import { ResourcesService } from './resources.service';
import { TimetableCuratorService } from './timetable-curator.service';
import { SubjectPlanService } from './subject-plan.service';
import { SubjectTracksService } from './subject-tracks.service';
import { TeachingBoardService } from './teaching-board.service';
import { SchoolsModule } from '../schools/schools.module';
import { NotificationModule } from '../notification/notification.module';
import { SchoolSettingsModule } from '../school-settings/school-settings.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';

@Module({
  imports: [DatabaseModule, forwardRef(() => SchoolsModule), NotificationModule, SchoolSettingsModule, SubscriptionsModule],
  controllers: [TimetableController],
  providers: [TimetableService, ResourcesService, TimetableCuratorService, SubjectPlanService, SubjectTracksService, TeachingBoardService, TeachingLoadAlertsService],
  exports: [TimetableService, ResourcesService, TimetableCuratorService, SubjectPlanService, SubjectTracksService, TeachingBoardService, TeachingLoadAlertsService],
})
export class TimetableModule {}
