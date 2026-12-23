import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/permission.decorator';
import { SchoolDataAccessGuard } from '../../common/guards/school-data-access.guard';
import { PermissionResource, PermissionType } from '../dto/permission.dto';
import { ResponseDto } from '../../common/dto/response.dto';
import { SchemeCoverageService } from './scheme-coverage.service';

/** Its own path: `scheme-of-work/:id` would otherwise catch "coverage" as a scheme id. */
@ApiTags('Scheme of Work')
@Controller('schools/:schoolId/scheme-coverage')
@UseGuards(JwtAuthGuard, RolesGuard, SchoolDataAccessGuard)
@ApiBearerAuth()
export class SchemeCoverageController {
  constructor(private readonly coverage: SchemeCoverageService) {}

  @Get()
  @Roles(UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN)
  @UseGuards(PermissionGuard)
  @RequirePermission(PermissionResource.SCHEME_OF_WORK, PermissionType.READ)
  @ApiOperation({ summary: 'How far every class is through its scheme of work this term' })
  async get(@Param('schoolId') schoolId: string, @Query('schoolType') schoolType?: string, @Query('termId') termId?: string) {
    return ResponseDto.ok(await this.coverage.coverage(schoolId, { schoolType, termId }));
  }
}
