import { Body, Controller, Delete, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsIn, IsOptional, IsString } from 'class-validator';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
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
import { SchemePrepareService } from './scheme-prepare.service';

class PrepareRunDto {
  @IsString()
  termId: string;

  /** Only these rows ("classLevelId:subjectId"); may include a checked library match */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  only?: string[];

  /** Rows to fill from the nearby level's template, as drafts to adapt */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  adapt?: string[];
}

class BlankSchemeDto {
  @IsString()
  termId: string;

  @IsString()
  classLevelId: string;

  @IsString()
  subjectId: string;
}

class SchemesStatusDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  ids: string[];

  @IsIn(['APPROVED', 'PUBLISHED'])
  status: 'APPROVED' | 'PUBLISHED';
}

/** Prepare a term's schemes of work from last year's and the Schoolbud library, in one go. */
@ApiTags('Scheme of Work')
@Controller('schools/:schoolId/scheme-prepare')
@UseGuards(JwtAuthGuard, RolesGuard, SchoolDataAccessGuard, PermissionGuard)
@Roles(UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN)
@ApiBearerAuth()
export class SchemePrepareController {
  constructor(private readonly prepare: SchemePrepareService) {}

  @Get()
  @RequirePermission(PermissionResource.SCHEME_OF_WORK, PermissionType.READ)
  @ApiOperation({ summary: 'What Prepare schemes would make for a term (writes nothing). No termId: the current or next term.' })
  async preview(@Param('schoolId') schoolId: string, @Query('termId') termId?: string, @Query('schoolType') schoolType?: string) {
    return ResponseDto.ok(await this.prepare.preview(schoolId, { termId: termId || undefined, section: schoolType }));
  }

  @Post()
  @RequirePermission(PermissionResource.SCHEME_OF_WORK, PermissionType.WRITE)
  @ApiOperation({ summary: 'Make the schemes the preview lists: last year’s first, then the Schoolbud library' })
  async run(
    @Param('schoolId') schoolId: string,
    @Body() body: PrepareRunDto,
    @CurrentUser() user: UserWithContext,
    @Query('schoolType') schoolType?: string,
  ) {
    const result = await this.prepare.run(schoolId, { termId: body.termId, section: schoolType, only: body.only, adapt: body.adapt }, user.id);
    return ResponseDto.ok(result, `${result.created} scheme${result.created === 1 ? '' : 's'} prepared`);
  }

  @Post('blank')
  @RequirePermission(PermissionResource.SCHEME_OF_WORK, PermissionType.WRITE)
  @ApiOperation({ summary: 'A blank draft to write by hand: one row per teaching week' })
  async blank(@Param('schoolId') schoolId: string, @Body() body: BlankSchemeDto) {
    return ResponseDto.ok(await this.prepare.blank(schoolId, body), 'Blank scheme ready to write');
  }

  @Post('status')
  @RequirePermission(PermissionResource.SCHEME_OF_WORK, PermissionType.WRITE)
  @ApiOperation({ summary: 'Approve or publish many schemes at once; ones that can’t move are skipped with a reason' })
  async setStatuses(@Param('schoolId') schoolId: string, @Body() body: SchemesStatusDto, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.prepare.setStatuses(schoolId, body.ids, body.status, user.id));
  }

  @Delete(':runId')
  @RequirePermission(PermissionResource.SCHEME_OF_WORK, PermissionType.WRITE)
  @ApiOperation({ summary: 'Undo a Prepare run: removes its schemes that have no weeks marked yet' })
  async undo(@Param('schoolId') schoolId: string, @Param('runId') runId: string) {
    return ResponseDto.ok(await this.prepare.undo(schoolId, runId));
  }
}
