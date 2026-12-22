import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ResultsModule } from '../results/results.module';
import { BursaryModule } from '../bursary/bursary.module';
import { AttendanceModule } from '../attendance/attendance.module';
import { OverviewController } from './overview.controller';
import { OverviewTodoService } from './overview-todo.service';
import { OverviewInsightsService } from './overview-insights.service';

@Module({
  imports: [DatabaseModule, ResultsModule, BursaryModule, AttendanceModule],
  controllers: [OverviewController],
  providers: [OverviewTodoService, OverviewInsightsService],
})
export class OverviewModule {}
