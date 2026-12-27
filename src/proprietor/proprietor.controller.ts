import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { OmitType } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RegisterSchoolDto } from '../schools/dto/register-school.dto';
import { UserRole } from '@prisma/client';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { ProprietorDigestService } from './proprietor-digest.service';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ProprietorService } from './proprietor.service';
import { ResponseDto } from '../common/dto/response.dto';

/** A new school from the proprietor view: its details and the person who runs it (registrantRole + owner) */
class AddSchoolDto extends OmitType(RegisterSchoolDto, ['proprietor'] as const) {}

/** The proprietor view. Read-only; the service lets in only a proprietor Schoolbud confirmed. */
@ApiTags('Proprietor')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('proprietor')
export class ProprietorController {
  constructor(private readonly svc: ProprietorService) {}

  @Get('schools')
  @ApiOperation({ summary: 'Schools I own, and whether their plan includes the proprietor view' })
  async schools(@CurrentUser() user: { id: string }) {
    return ResponseDto.ok(await this.svc.schools(user.id));
  }

  @Get('overview')
  @ApiOperation({ summary: 'All schools side by side, with totals (Pro and up only)' })
  async overview(@CurrentUser() user: { id: string }) {
    return ResponseDto.ok(await this.svc.overview(user.id));
  }

  @Post('schools')
  @Throttle({ standard: { ttl: 3_600_000, limit: 10 } })
  @ApiOperation({ summary: 'Add a school: its details and who runs it; one review covers the school and your ownership' })
  async addSchool(@Body() dto: AddSchoolDto, @CurrentUser() user: { id: string }) {
    return ResponseDto.ok(await this.svc.addSchool(user.id, dto));
  }

  @Get('schools/:schoolId/home')
  @ApiOperation({ summary: 'Home: students, money, attendance, results, against the same point last term' })
  async home(@Param('schoolId') schoolId: string, @CurrentUser() user: { id: string }) {
    return ResponseDto.ok(await this.svc.home(schoolId, user.id));
  }

  @Get('schools/:schoolId/money')
  @ApiOperation({ summary: 'Money: billed, collected and owed by fee plan, the collection curve, students owing several terms' })
  async money(@Param('schoolId') schoolId: string, @CurrentUser() user: { id: string }) {
    return ResponseDto.ok(await this.svc.money(schoolId, user.id));
  }

  @Get('schools/:schoolId/students')
  @ApiOperation({ summary: 'Students: by class level against last term; this term’s admissions, arrivals, leavers and transfers' })
  async students(@Param('schoolId') schoolId: string, @CurrentUser() user: { id: string }) {
    return ResponseDto.ok(await this.svc.students(schoolId, user.id));
  }

  @Get('schools/:schoolId/academics')
  @ApiOperation({ summary: 'Academics: release status per class; averages by level and subject; biggest rises and falls' })
  async academics(@Param('schoolId') schoolId: string, @CurrentUser() user: { id: string }) {
    return ResponseDto.ok(await this.svc.academics(schoolId, user.id));
  }

  @Get('schools/:schoolId/staff')
  @ApiOperation({ summary: 'Staff: headcount, students per teacher, classes without a teacher, subjects short of teachers' })
  async staff(@Param('schoolId') schoolId: string, @CurrentUser() user: { id: string }) {
    return ResponseDto.ok(await this.svc.staff(schoolId, user.id));
  }
}

/** Schoolbud staff: run the Monday record and email now (for one school, or without sending) */
@ApiTags('Proprietor')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@Controller('admin/proprietor')
export class ProprietorAdminController {
  constructor(private readonly digest: ProprietorDigestService) {}

  @Post('monday')
  @ApiOperation({ summary: 'Record this week’s figures and email proprietors now' })
  async monday(@Query('schoolId') schoolId?: string, @Query('send') send?: string, @Query('date') date?: string) {
    // date (YYYY-MM-DD) runs it as if it were that day: to check the first-Monday monthly email
    const now = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T07:00:00+01:00`) : undefined;
    return ResponseDto.ok(await this.digest.run({ schoolId: schoolId || undefined, send: send !== 'false', now }));
  }
}
