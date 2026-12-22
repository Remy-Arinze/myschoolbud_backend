import { BadRequestException, Body, Controller, ForbiddenException, Get, Param, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AttendanceService, type AttendanceActor, type RegisterEntry } from './attendance.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SchoolDataAccessGuard } from '../common/guards/school-data-access.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { OpenTo, RequirePermission } from '../common/decorators/permission.decorator';
import { PermissionResource, PermissionType } from '../schools/dto/permission.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { ResponseDto } from '../common/dto/response.dto';
import { scopedSection } from '../common/interceptors/section-scope.interceptor';
import { lagosToday } from './school-days';
import { PrismaService } from '../database/prisma.service';

/**
 * Registers: one per class per school day. Teachers take the register for classes they teach;
 * admins with Students access see every class and can take or fix any register.
 */
@ApiTags('attendance')
@Controller('schools/:schoolId/attendance')
@UseGuards(JwtAuthGuard, SchoolDataAccessGuard, PermissionGuard)
@ApiBearerAuth()
@Throttle({ standard: {} })
export class AttendanceController {
  constructor(
    private readonly attendance: AttendanceService,
    private readonly prisma: PrismaService,
  ) {}

  @OpenTo('TEACHER')
  @Get('register')
  @RequirePermission(PermissionResource.STUDENTS, PermissionType.READ)
  @ApiOperation({ summary: "A class's register for a day" })
  async getRegister(
    @Param('schoolId') schoolId: string,
    @Query('classArmId') classArmId: string,
    @Query('date') date: string | undefined,
    @CurrentUser() user: UserWithContext,
    @Req() req: unknown,
  ) {
    if (!classArmId) throw new BadRequestException('Say which class.');
    const data = await this.attendance.getRegister(schoolId, await this.actor(schoolId, user, req), classArmId, date || lagosToday());
    return ResponseDto.ok(data);
  }

  @OpenTo('TEACHER')
  @Put('register')
  @RequirePermission(PermissionResource.STUDENTS, PermissionType.WRITE)
  @ApiOperation({ summary: "Save a class's register for a day" })
  async saveRegister(
    @Param('schoolId') schoolId: string,
    @Body() body: { classArmId?: string; date?: string; entries?: RegisterEntry[] },
    @CurrentUser() user: UserWithContext,
    @Req() req: unknown,
  ) {
    const data = await this.attendance.saveRegister(schoolId, await this.actor(schoolId, user, req), body);
    return ResponseDto.ok(data, 'Register saved');
  }

  @Get('day')
  @RequirePermission(PermissionResource.STUDENTS, PermissionType.READ)
  @ApiOperation({ summary: "Every class's register for a day, for one section" })
  async getDay(
    @Param('schoolId') schoolId: string,
    @Query('schoolType') schoolType: string | undefined,
    @Query('date') date: string | undefined,
  ) {
    if (!schoolType) throw new BadRequestException('Say which section.');
    const data = await this.attendance.getDay(schoolId, schoolType, date || lagosToday());
    return ResponseDto.ok(data);
  }

  private async actor(schoolId: string, user: UserWithContext, req: unknown): Promise<AttendanceActor> {
    if (user.role === 'SCHOOL_ADMIN' || user.role === 'SUPER_ADMIN') {
      return { userId: user.id, isAdmin: true, teacherId: null, section: scopedSection(req) };
    }
    if (user.role === 'TEACHER') {
      // Sign-in loaded this user's teacher profiles; the database only when it's not there
      const profile =
        (user as { teacherProfiles?: Array<{ id: string; schoolId: string }> }).teacherProfiles?.find((t) => t.schoolId === schoolId) ??
        (await this.prisma.teacher.findFirst({ where: { userId: user.id, schoolId }, select: { id: true } }));
      if (!profile) throw new ForbiddenException('You are not a teacher at this school');
      return { userId: user.id, isAdmin: false, teacherId: profile.id, section: null };
    }
    throw new ForbiddenException('Only staff can take registers');
  }
}
