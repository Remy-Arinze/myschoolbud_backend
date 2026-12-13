import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SchoolDataAccessGuard } from '../common/guards/school-data-access.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RequirePermission } from '../common/decorators/permission.decorator';
import { PermissionResource, PermissionType } from '../schools/dto/permission.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { ResponseDto } from '../common/dto/response.dto';
import { OverviewTodoService } from './overview-todo.service';
import { OverviewInsightsService } from './overview-insights.service';

@ApiTags('overview')
@ApiBearerAuth()
@Controller('schools/:schoolId/overview')
@UseGuards(JwtAuthGuard, SchoolDataAccessGuard, PermissionGuard)
export class OverviewController {
  constructor(
    private readonly todos: OverviewTodoService,
    private readonly insightsService: OverviewInsightsService,
  ) {}

  /** The admin's to-do list across areas, trimmed to what they may see */
  @Get('todo')
  @RequirePermission(PermissionResource.OVERVIEW, PermissionType.READ)
  async todo(@Param('schoolId') schoolId: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.todos.todo(schoolId, user));
  }

  /** How a section is doing: students, results, staffing, and fees for those allowed */
  @Get('insights')
  @RequirePermission(PermissionResource.OVERVIEW, PermissionType.READ)
  async insights(
    @Param('schoolId') schoolId: string,
    @CurrentUser() user: UserWithContext,
    @Query('section') section?: string,
  ) {
    return ResponseDto.ok(await this.insightsService.insights(schoolId, user, section));
  }
}
