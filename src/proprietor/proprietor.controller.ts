import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ProprietorService } from './proprietor.service';
import { ResponseDto } from '../common/dto/response.dto';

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
}
