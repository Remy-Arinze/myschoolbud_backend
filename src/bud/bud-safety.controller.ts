import { Body, Controller, ForbiddenException, Param, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { ResponseDto } from '../common/dto/response.dto';
import { BudSafetyService } from './bud-safety.service';

/**
 * Marking a Bud safety report handled (the report itself is a Lois heads-up). Open to staff roles; the service
 * then allows only the named safety contact and the principals/owner of this school.
 */
@ApiTags('Bud safety')
@ApiBearerAuth()
@Controller('schools/:schoolId/bud-safety')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SCHOOL_ADMIN, UserRole.TEACHER)
export class BudSafetyController {
  constructor(private readonly safety: BudSafetyService) {}

  private sameSchool(user: UserWithContext, schoolId: string) {
    const mine = user.currentSchoolId;
    if (mine && mine !== schoolId) throw new ForbiddenException('This is not your school.');
  }

  @Patch('flags/:flagId')
  async setHandled(
    @CurrentUser() user: UserWithContext,
    @Param('schoolId') schoolId: string,
    @Param('flagId') flagId: string,
    @Body() body: { handled?: unknown },
  ) {
    this.sameSchool(user, schoolId);
    return ResponseDto.ok(await this.safety.setHandled(user.id, schoolId, flagId, body?.handled !== false));
  }
}
