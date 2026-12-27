import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { BursaryModule } from '../bursary/bursary.module';
import { TimetableModule } from '../timetable/timetable.module';
import { EmailModule } from '../email/email.module';
import { SchoolsModule } from '../schools/schools.module';
import { ProprietorDigestService } from './proprietor-digest.service';
import { ProprietorAdminController, ProprietorController } from './proprietor.controller';
import { ProprietorService } from './proprietor.service';

@Module({
  imports: [DatabaseModule, BursaryModule, TimetableModule, EmailModule, SchoolsModule],
  controllers: [ProprietorController, ProprietorAdminController],
  providers: [ProprietorService, ProprietorDigestService],
})
export class ProprietorModule {}
