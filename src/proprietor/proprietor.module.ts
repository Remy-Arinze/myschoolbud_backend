import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { BursaryModule } from '../bursary/bursary.module';
import { TimetableModule } from '../timetable/timetable.module';
import { EmailModule } from '../email/email.module';
import { SchoolsModule } from '../schools/schools.module';
import { NotificationModule } from '../notification/notification.module';
import { ProprietorReportsService } from './proprietor-reports.service';
import { ProprietorReportsAdminController, ProprietorReportsController, SchoolProprietorController } from './proprietor-reports.controller';
import { ProprietorDigestService } from './proprietor-digest.service';
import { ProprietorAdminController, ProprietorController } from './proprietor.controller';
import { ProprietorService } from './proprietor.service';

@Module({
  imports: [DatabaseModule, BursaryModule, TimetableModule, EmailModule, SchoolsModule, NotificationModule],
  controllers: [ProprietorController, ProprietorAdminController, ProprietorReportsController, SchoolProprietorController, ProprietorReportsAdminController],
  providers: [ProprietorService, ProprietorDigestService, ProprietorReportsService],
})
export class ProprietorModule {}
