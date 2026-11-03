import { BadRequestException, Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SchoolDataAccessGuard } from '../common/guards/school-data-access.guard';
import { ResponseDto } from '../common/dto/response.dto';
import { GlobalSearchResponse, SearchService } from './search.service';

@ApiTags('search')
@Controller('school-admin/search')
@UseGuards(JwtAuthGuard, SchoolDataAccessGuard)
@ApiBearerAuth('JWT-auth')
@Throttle({ 'database-intensive': {} })
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  @Get()
  @ApiOperation({ summary: 'Search students, staff, classes and subjects in the current school' })
  @ApiQuery({ name: 'q', required: true, type: String })
  async search(
    @Req() req: any,
    @Query('q') q: string
  ): Promise<ResponseDto<GlobalSearchResponse>> {
    const user = req.user;
    if (user.role !== 'SCHOOL_ADMIN' && user.role !== 'SUPER_ADMIN') {
      throw new BadRequestException('Search is only available to school administrators');
    }
    const schoolId: string | undefined = req.schoolId || user.currentSchoolId;
    if (!schoolId) throw new BadRequestException('School context required');

    const data = await this.searchService.search(
      user.id,
      schoolId,
      typeof q === 'string' ? q : '',
      user.role === 'SUPER_ADMIN'
    );
    return ResponseDto.ok(data, 'Search completed');
  }
}
