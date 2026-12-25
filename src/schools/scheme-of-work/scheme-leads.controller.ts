import { Body, Controller, Get, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/permission.decorator';
import { SchoolDataAccessGuard } from '../../common/guards/school-data-access.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { UserWithContext } from '../../auth/types/user-with-context.type';
import { PermissionResource, PermissionType } from '../dto/permission.dto';
import { ResponseDto } from '../../common/dto/response.dto';
import { SchemeLeadsService } from './scheme-leads.service';

class SetLeadDto {
  /** Teacher id, or null to clear */
  @ValidateIf((_, v) => v !== null)
  @IsString()
  teacherId: string | null;
}

class SuggestDto {
  @IsString()
  @MaxLength(1000)
  note: string;
}

class ResolveDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  resolution?: string;
}

/** Subject leads and teachers' week suggestions on schemes of work. */
@ApiTags('Scheme of Work')
@Controller('schools/:schoolId/scheme-leads')
@UseGuards(JwtAuthGuard, RolesGuard, SchoolDataAccessGuard)
@ApiBearerAuth()
export class SchemeLeadsController {
  constructor(private readonly leads: SchemeLeadsService) {}

  @Put(':subjectId')
  @Roles(UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN)
  @UseGuards(PermissionGuard)
  @RequirePermission(PermissionResource.SCHEME_OF_WORK, PermissionType.WRITE)
  @ApiOperation({ summary: 'Name (or clear) a subject’s lead teacher' })
  async setLead(@Param('schoolId') schoolId: string, @Param('subjectId') subjectId: string, @Body() body: SetLeadDto) {
    return ResponseDto.ok(await this.leads.setLead(schoolId, subjectId, body.teacherId ?? null));
  }

  @Get('mine')
  @Roles(UserRole.TEACHER)
  @ApiOperation({ summary: 'Subjects I lead, with this term’s schemes and open suggestions' })
  async mine(@Param('schoolId') schoolId: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.leads.mine(user, schoolId));
  }

  @Post('weeks/:weekId/suggestions')
  @Roles(UserRole.TEACHER)
  @ApiOperation({ summary: 'Suggest a change to one week of a scheme' })
  async suggest(@Param('schoolId') schoolId: string, @Param('weekId') weekId: string, @Body() body: SuggestDto, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.leads.suggest(user, schoolId, weekId, body.note), 'Suggestion sent to the subject lead');
  }

  @Get('schemes/:schemeId/suggestions')
  @Roles(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Suggestions on a scheme (all for its lead or an admin; a teacher sees their own)' })
  async list(@Param('schoolId') schoolId: string, @Param('schemeId') schemeId: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.leads.list(user, schoolId, schemeId));
  }

  @Patch('suggestions/:id/resolve')
  @Roles(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Close a suggestion (subject lead or admin)' })
  async resolve(@Param('schoolId') schoolId: string, @Param('id') id: string, @Body() body: ResolveDto, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.leads.resolve(user, schoolId, id, body.resolution));
  }
}
