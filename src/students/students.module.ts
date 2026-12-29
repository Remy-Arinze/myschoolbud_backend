import { Module, forwardRef } from '@nestjs/common';
import { StudentsController, SchoolStudentAdmissionController } from './students.controller';
import { StudentMeController } from './student-me.controller';
import { CourseRegistrationController } from './course-registration.controller';
import { StudentHubService } from './student-hub.service';
import { StudentGuardiansService } from './student-guardians.service';
import { AdmissionStagesService } from './admission-stages.service';
import { ApplicationFeeService } from './application-fee.service';
import { BursaryModule } from '../bursary/bursary.module';
import { PortalsModule } from '../portals/portals.module';
import { StudentsService } from './students.service';
import { StudentAdmissionService } from './student-admission.service';
import { CourseRegistrationService } from './course-registration.service';
import { DatabaseModule } from '../database/database.module';
import { SchoolsModule } from '../schools/schools.module';
import { AuthModule } from '../auth/auth.module';
import { OnboardingModule } from '../onboarding/onboarding.module';
import { LiveStatusModule } from '../live-status/live-status.module';
import { TimetableModule } from '../timetable/timetable.module';
import { ExamTimetableModule } from '../exam-timetable/exam-timetable.module';
import { GradesModule } from '../grades/grades.module';
import { EventsModule } from '../events/events.module';
import { CloudinaryModule } from '../storage/cloudinary/cloudinary.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { NotificationModule } from '../notification/notification.module';
import { SchoolSettingsModule } from '../school-settings/school-settings.module';
import { TransfersModule } from '../transfers/transfers.module';
import { EmailModule } from '../email/email.module';

@Module({
  imports: [
    DatabaseModule,
    forwardRef(() => SchoolsModule),
    forwardRef(() => AuthModule),
    forwardRef(() => OnboardingModule),
    TimetableModule,
    ExamTimetableModule,
    LiveStatusModule,
    forwardRef(() => GradesModule),
    forwardRef(() => EventsModule),
    CloudinaryModule,
    SubscriptionsModule,
    NotificationModule,
    BursaryModule,
    PortalsModule,
    SchoolSettingsModule,
    forwardRef(() => TransfersModule),
    EmailModule,
  ],
  controllers: [
    StudentMeController,
    StudentsController,
    SchoolStudentAdmissionController,
    CourseRegistrationController,
  ],
  providers: [StudentsService, StudentAdmissionService, CourseRegistrationService, StudentHubService, AdmissionStagesService, ApplicationFeeService, StudentGuardiansService],
  exports: [StudentsService, StudentAdmissionService, CourseRegistrationService, AdmissionStagesService, ApplicationFeeService],
})
export class StudentsModule { }
