import { queueDashboardAuth } from './common/security/queue-dashboard-auth';
import { Module, NestModule, MiddlewareConsumer, RequestMethod } from '@nestjs/common';
import { ViewOnlyAdminInterceptor } from './common/interceptors/view-only-admin.interceptor';
import { SectionScopeInterceptor } from './common/interceptors/section-scope.interceptor';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ThrottlerModule, ThrottlerStorage } from '@nestjs/throttler';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Reflector } from '@nestjs/core';
import { ThrottlerWithHeadersGuard, GLOBAL_THROTTLER, GLOBAL_LIMIT_ANONYMOUS } from './common/guards/throttler-with-headers.guard';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { DatabaseModule } from './database/database.module';
import { AuthModule } from './auth/auth.module';
import { OnboardingModule } from './onboarding/onboarding.module';
import { StudentsModule } from './students/students.module';
import { SearchModule } from './search/search.module';
import { SchoolsModule } from './schools/schools.module';
import { TransfersModule } from './transfers/transfers.module';
import { NotificationModule } from './notification/notification.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { EmailModule } from './email/email.module';
import { TenantModule } from './tenant/tenant.module';
import { TenantMiddleware } from './tenant/tenant.middleware';
import { SessionsModule } from './sessions/sessions.module';
import { TimetableModule } from './timetable/timetable.module';
import { ExamTimetableModule } from './exam-timetable/exam-timetable.module';
import { EventsModule } from './events/events.module';
import { GradesModule } from './grades/grades.module';
import { ResultsModule } from './results/results.module';
import { OverviewModule } from './overview/overview.module';
import { PeopleModule } from './people/people.module';
import { GoogleCalendarModule } from './integrations/google-calendar/google-calendar.module';
import { CloudinaryModule } from './storage/cloudinary/cloudinary.module';
import { PublicModule } from './public/public.module';
import { SubscriptionsModule } from './subscriptions/subscriptions.module';
import { AiModule } from './ai/ai.module';
import { PaymentsModule } from './payments/payments.module';
import { ErrorsModule } from './operations/errors/errors.module';
import { AssessmentsModule } from './assessments/assessments.module';
import { AttendanceModule } from './attendance/attendance.module';
import { APP_FILTER } from '@nestjs/core';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { AgoraCurriculumModule } from './agora-curriculum/agora-curriculum.module';
import { BullBoardModule } from '@bull-board/nestjs';
import { ExpressAdapter } from '@bull-board/express';
import { MetricsModule } from './common/metrics/metrics.module';
import { HttpMetricsInterceptor } from './common/metrics/http-metrics.interceptor';
import { EngagementModule } from './engagement/engagement.module';
import { LoggerModule } from './common/logger/logger.module';
import { RedisModule } from './common/redis/redis.module';
import { SchoolSettingsModule } from './school-settings/school-settings.module';
import { ExportModule } from './export/export.module';
import { BackupModule } from './backup/backup.module';
import { PortalsModule } from './portals/portals.module';
import { BudModule } from './bud/bud.module';
import { BursaryModule } from './bursary/bursary.module';
import { ProprietorModule } from './proprietor/proprietor.module';

@Module({
  imports: [
    BullBoardModule.forRoot({
      route: '/admin/queues',
      adapter: ExpressAdapter,
      // Closed unless QUEUE_DASHBOARD_USER/PASSWORD are set (and QUEUE_DASHBOARD_ENABLED in production)
      middleware: queueDashboardAuth,
    }),
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
    }),
    ScheduleModule.forRoot(),
    EventEmitterModule.forRoot(),
    // ---------------------------------------------------------
    // RATE LIMITING (see ThrottlerWithHeadersGuard). ttl is in MILLISECONDS.
    // default: the app-wide budget on every route, per signed-in user (600/min) or per
    //   IP (300/min); the numbers live in the guard and can be tuned by env.
    // standard / heavy-ai / database-intensive: only on routes that ask with @Throttle,
    //   counted per route. A route's own { limit, ttl } overrides these defaults.
    // ---------------------------------------------------------
    ThrottlerModule.forRoot({
      throttlers: [
        { name: GLOBAL_THROTTLER, ttl: 60_000, limit: GLOBAL_LIMIT_ANONYMOUS },
        { name: 'standard', ttl: 60_000, limit: 300 },
        { name: 'heavy-ai', ttl: 60_000, limit: 100 },
        { name: 'database-intensive', ttl: 60_000, limit: 100 },
      ],
      errorMessage: 'Too many requests. Please wait a moment and try again.',
    }),
    DatabaseModule,
    TenantModule,
    AuthModule,
    OnboardingModule,
    StudentsModule,
    SchoolsModule,
    TransfersModule,
    NotificationModule,
    AnalyticsModule,
    EmailModule,
    SessionsModule,
    TimetableModule,
    ExamTimetableModule,
    EventsModule,
    GradesModule,
    ResultsModule,
    OverviewModule,
    PeopleModule,
    GoogleCalendarModule,
    CloudinaryModule,
    PublicModule,
    PortalsModule,
    SubscriptionsModule,
    AiModule,
    PaymentsModule,
    ErrorsModule,
    AssessmentsModule,
    AttendanceModule,
    AgoraCurriculumModule,
    MetricsModule,
    EngagementModule,
    LoggerModule,
    RedisModule,
    SchoolSettingsModule,
    ExportModule,
    BackupModule,
    BudModule,
    BursaryModule,
    ProprietorModule,
    SearchModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Rate limiting on every route; the library sets the X-RateLimit-* headers itself
    {
      provide: APP_GUARD,
      useClass: ThrottlerWithHeadersGuard,
    },
    // HTTP Metrics Interceptor
    {
      provide: APP_INTERCEPTOR,
      useClass: HttpMetricsInterceptor,
    },
    // Admins assigned to one section stay in it, whatever the request asks for
    {
      provide: APP_INTERCEPTOR,
      useClass: SectionScopeInterceptor,
    },
    // Admins beyond Free's seats can look, not change, until the school renews
    {
      provide: APP_INTERCEPTOR,
      useClass: ViewOnlyAdminInterceptor,
    },
    // Register exception filter as provider to enable dependency injection
    {
      provide: APP_FILTER,
      useClass: HttpExceptionFilter,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(TenantMiddleware)
      .exclude(
        { path: '/', method: RequestMethod.ALL },
        { path: '/api', method: RequestMethod.ALL },
        { path: '/public', method: RequestMethod.ALL },
        { path: '/public/*path', method: RequestMethod.ALL },
        { path: '/auth', method: RequestMethod.ALL },
        { path: '/auth/*path', method: RequestMethod.ALL },
        { path: '/teachers/me', method: RequestMethod.ALL },
        { path: '/teachers/me/*path', method: RequestMethod.ALL },
        { path: '/students/me', method: RequestMethod.ALL },
        { path: '/students/me/*path', method: RequestMethod.ALL },
        { path: '/swagger', method: RequestMethod.ALL },
        { path: '/swagger/*path', method: RequestMethod.ALL },
        { path: '/swagger-json', method: RequestMethod.ALL },
        { path: '/metrics', method: RequestMethod.ALL },
      )
      .forRoutes('*');
  }
}
