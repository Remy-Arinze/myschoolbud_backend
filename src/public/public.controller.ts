import { Controller, Get, Post, Body, Param } from '@nestjs/common';
import { hasRoomForStudents } from '../subscriptions/plan-access';
import { Throttle } from '@nestjs/throttler';
import { PrismaService } from '../database/prisma.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { PublicService, PublicSchool, PlatformStats } from './public.service';
import { ResponseDto } from '../common/dto/response.dto';
import { SubmitAdmissionApplicationDto } from '../students/dto/admission-application.dto';
import { StudentAdmissionService } from '../students/student-admission.service';
import { SchoolSettingsService } from '../school-settings/school-settings.service';

@ApiTags('public')
@Controller('public')
export class PublicController {
  constructor(
    private readonly publicService: PublicService,
    private readonly studentAdmissionService: StudentAdmissionService,
    private readonly schoolSettingsService: SchoolSettingsService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('schools')
  @ApiOperation({ summary: 'Schools that agreed to appear on the public website' })
  @ApiResponse({
    status: 200,
    description: 'Schools retrieved successfully',
  })
  async getPublicSchools(): Promise<ResponseDto<PublicSchool[]>> {
    const data = await this.publicService.getPublicSchools();
    return ResponseDto.ok(data, 'Schools retrieved successfully');
  }

  @Get('stats')
  @ApiOperation({ summary: 'Get platform statistics (public endpoint)' })
  @ApiResponse({
    status: 200,
    description: 'Statistics retrieved successfully',
  })
  async getPlatformStats(): Promise<ResponseDto<PlatformStats>> {
    const data = await this.publicService.getPlatformStats();
    return ResponseDto.ok(data, 'Statistics retrieved successfully');
  }

  @Get('schools/:id')
  @ApiOperation({ summary: 'Get public information about a school' })
  async getSchoolInfo(@Param('id') id: string): Promise<ResponseDto<any>> {
    const data = await this.publicService.getSchoolInfo(id);
    return ResponseDto.ok(data, 'School info retrieved successfully');
  }

  @Get('schools/:id/admission-config')
  @ApiOperation({ summary: 'Get public admission form configuration for a school' })
  async getAdmissionConfig(@Param('id') schoolId: string): Promise<ResponseDto<any>> {
    // The form also offers the school's real classes to choose from
    const [policy, levels, room] = await Promise.all([
      this.schoolSettingsService.getAdmissionPolicy(schoolId),
      this.prisma.classLevel.findMany({
        where: { schoolId, isActive: true },
        orderBy: [{ type: 'asc' }, { level: 'asc' }],
        select: { name: true, type: true },
      }),
      hasRoomForStudents(this.prisma, schoolId),
    ]);
    return ResponseDto.ok(
      {
        applicationsOpen: policy.applicationsOpen && room,
        applicationDeadline: policy.applicationDeadline,
        formFields: policy.formFields,
        documentRequirements: policy.documentRequirements,
        classLevels: levels,
      },
      'Admission config retrieved',
    );
  }

  @Post('schools/:id/apply')
  // Public form: at most 5 submissions a minute from one address (throttler v6 counts ttl in ms)
  @Throttle({ standard: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Submit an admission application to a school' })
  async submitApplication(
    @Param('id') schoolId: string,
    @Body() dto: SubmitAdmissionApplicationDto
  ): Promise<ResponseDto<any>> {
    const data = await this.studentAdmissionService.submitApplication(schoolId, dto);
    return ResponseDto.ok(data, 'Application submitted successfully');
  }

  @Get('applications/:token')
  @Throttle({ standard: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: "A family's view of their application (private link from the email)" })
  async applicationStatus(@Param('token') token: string): Promise<ResponseDto<any>> {
    const data = await this.studentAdmissionService.applicationStatus(token);
    return ResponseDto.ok(data, 'Application status');
  }
}
