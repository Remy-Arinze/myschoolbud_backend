import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SchoolDataAccessGuard } from '../common/guards/school-data-access.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { ResponseDto } from '../common/dto/response.dto';
import { PersonCardService } from './person-card.service';

@ApiTags('people')
@ApiBearerAuth()
@Controller('schools/:schoolId/people')
@UseGuards(JwtAuthGuard, SchoolDataAccessGuard, PermissionGuard)
export class PeopleController {
  constructor(private readonly cards: PersonCardService) {}

  /**
   * The hover card for a teacher, student or admin. What it shows depends on who is asking:
   * the service checks staff/student access for admins and class links for teachers and students.
   */
  @Get(':kind/:id/card')
  async card(
    @Param('schoolId') schoolId: string,
    @Param('kind') kind: string,
    @Param('id') id: string,
    @CurrentUser() user: UserWithContext,
  ) {
    return ResponseDto.ok(await this.cards.card(schoolId, kind, id, user));
  }
}
