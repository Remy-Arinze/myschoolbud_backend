import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiParam,
  ApiQuery,
} from '@nestjs/swagger';
import { CurriculumService } from './curriculum.service';
import { NerdcCurriculumService } from './nerdc-curriculum.service';
import {
  CreateCurriculumDto,
  GenerateCurriculumDto,
  BulkGenerateCurriculumDto,
  UpdateCurriculumDto,
  RejectCurriculumDto,
  MarkWeekCompleteDto,
  MarkWeekInProgressDto,
  SkipWeekDto,
} from './dto/create-curriculum.dto';
import { CreateSchoolCurriculumDocDto } from './dto/school-curriculum-doc.dto';
import { SetupSchemeOfWorkDto, SetupBulkSchemesDto, ReplaceSchemeWeeksDto } from './dto/scheme-of-work.dto';
import { CurriculumDto, CurriculumSummaryDto, TimetableSubjectDto } from './dto/curriculum.dto';
import {
  AgoraSubjectDto,
  AgoraCurriculumTemplateDto,
  GetAgoraSubjectsQueryDto,
} from './dto/nerdc-curriculum.dto';
import { ResponseDto } from '../../common/dto/response.dto';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { SchoolDataAccessGuard } from '../../common/guards/school-data-access.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/permission.decorator';
import { PermissionResource, PermissionType } from '../dto/permission.dto';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { UserWithContext } from '../../auth/types/user-with-context.type';
import { Throttle } from '@nestjs/throttler';
import { FileInterceptor } from '@nestjs/platform-express';
import { UploadedFile, UseInterceptors } from '@nestjs/common';
import { singleUpload } from '../../common/uploads/upload-limits';

@ApiTags('curriculum')
@Controller('schools/:schoolId/curriculum')
@UseGuards(JwtAuthGuard, SchoolDataAccessGuard, PermissionGuard)
@ApiBearerAuth()
export class CurriculumController {
  constructor(
    private readonly curriculumService: CurriculumService,
    private readonly nerdcService: NerdcCurriculumService
  ) { }

  // ============================================
  // NERDC Template Endpoints
  // ============================================

  @Get('agora/subjects')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: 'Get global Agora subjects list' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiQuery({
    name: 'schoolType',
    required: false,
    description: 'Filter by school type (PRIMARY, SECONDARY)',
  })
  @ApiQuery({
    name: 'category',
    required: false,
    description: 'Filter by category (CORE, ELECTIVE)',
  })
  @ApiResponse({ status: 200, description: 'Agora subjects retrieved successfully' })
  async getAgoraSubjects(
    @Query() query: GetAgoraSubjectsQueryDto
  ): Promise<ResponseDto<AgoraSubjectDto[]>> {
    const data = await this.nerdcService.getSubjects(query);
    return ResponseDto.ok(data, 'Schoolbud subjects retrieved successfully');
  }

  @Get('agora/template')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: 'Get global Agora curriculum template' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiQuery({ name: 'subjectCode', description: 'Subject code (e.g., MTH, ENG)' })
  @ApiQuery({ name: 'classLevel', description: 'Class level name (e.g., Primary 1, JSS 1)' })
  @ApiQuery({ name: 'schoolType', description: 'School type (PRIMARY, SECONDARY)' })
  @ApiQuery({ name: 'term', description: 'Term number (1, 2, or 3)' })
  @ApiResponse({ status: 200, description: 'Agora template retrieved successfully' })
  async getAgoraTemplate(
    @Query('subjectCode') subjectCode: string,
    @Query('classLevel') classLevel: string,
    @Query('schoolType') schoolType: string,
    @Query('term') term: string
  ): Promise<ResponseDto<AgoraCurriculumTemplateDto | null>> {
    const data = await this.nerdcService.getCurriculumTemplate(
      subjectCode,
      classLevel,
      schoolType,
      parseInt(term, 10)
    );
    return ResponseDto.ok(
      data,
      data ? 'Schoolbud template retrieved successfully' : 'No Schoolbud template found'
    );
  }

  // ============================================
  // Timetable-Driven Subjects
  // ============================================

  @Get('class-level/:classLevelId/subjects')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: 'Get subjects from timetable for a class level' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'classLevelId', description: 'Class Level ID' })
  @ApiQuery({ name: 'termId', description: 'Term ID' })
  @ApiResponse({ status: 200, description: 'Timetable subjects retrieved successfully' })
  async getSubjectsFromTimetable(
    @Param('schoolId') schoolId: string,
    @Param('classLevelId') classLevelId: string,
    @Query('termId') termId: string
  ): Promise<ResponseDto<TimetableSubjectDto[]>> {
    const data = await this.curriculumService.getSubjectsFromTimetable(
      schoolId,
      classLevelId,
      termId
    );
    return ResponseDto.ok(data, 'Timetable subjects retrieved successfully');
  }

  @Get('class-level/:classLevelId/summary')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: 'Get curriculum summary for all subjects in a class level' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'classLevelId', description: 'Class Level ID' })
  @ApiQuery({ name: 'termId', description: 'Term ID' })
  @ApiResponse({ status: 200, description: 'Curriculum summary retrieved successfully' })
  async getCurriculaSummary(
    @Param('schoolId') schoolId: string,
    @Param('classLevelId') classLevelId: string,
    @Query('termId') termId: string
  ): Promise<ResponseDto<CurriculumSummaryDto[]>> {
    const data = await this.curriculumService.getCurriculaSummary(schoolId, classLevelId, termId);
    return ResponseDto.ok(data, 'Curriculum summary retrieved successfully');
  }

  @Get('class-level/:classLevelId/schemes-summary')
  @SkipThrottle()
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: 'Get per-subject schemes summary' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'classLevelId', description: 'Class Level ID' })
  @ApiQuery({ name: 'termId', description: 'Term ID' })
  @ApiResponse({ status: 200, description: 'Schemes summary retrieved successfully' })
  async getSchemesSummary(
    @Param('schoolId') schoolId: string,
    @Param('classLevelId') classLevelId: string,
    @Query('termId') termId: string
  ): Promise<ResponseDto<any[]>> {
    const data = await this.curriculumService.getSchemesSummary(schoolId, classLevelId, termId);
    return ResponseDto.ok(data, 'Schemes summary retrieved successfully');
  }

  @Get('schemes/:schemeId')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: 'Get Scheme of Work by ID' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'schemeId', description: 'Scheme ID' })
  @ApiResponse({ status: 200, description: 'Scheme retrieved successfully' })
  async getSchemeOfWorkById(
    @Param('schoolId') schoolId: string,
    @Param('schemeId') schemeId: string,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<any>> {
    const data = await this.curriculumService.getSchemeOfWorkById(schoolId, schemeId, user);
    return ResponseDto.ok(data, 'Scheme retrieved successfully');
  }

  @Put('schemes/:schemeId/weeks')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Replace ordered content weeks on a scheme (restamp onto the term calendar)' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'schemeId', description: 'Scheme ID' })
  @ApiResponse({ status: 200, description: 'Scheme weeks updated' })
  async replaceSchemeWeeks(
    @Param('schoolId') schoolId: string,
    @Param('schemeId') schemeId: string,
    @Body() dto: ReplaceSchemeWeeksDto,
    @CurrentUser() user: UserWithContext,
  ): Promise<ResponseDto<CurriculumDto>> {
    const data = await this.curriculumService.replaceSchemeWeeks(schoolId, schemeId, dto, user);
    return ResponseDto.ok(data, 'Scheme weeks updated');
  }

  @Delete('schemes/:schemeId')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.ADMIN)
  @ApiOperation({ summary: 'Delete a Scheme of Work' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'schemeId', description: 'Scheme ID' })
  @ApiResponse({ status: 200, description: 'Scheme deleted successfully' })
  async deleteSchemeOfWork(
    @Param('schoolId') schoolId: string,
    @Param('schemeId') schemeId: string,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<void>> {
    await this.curriculumService.deleteSchemeOfWork(schoolId, schemeId, user);
    return ResponseDto.ok(undefined, 'Scheme deleted successfully');
  }

  // ============================================
  // Curriculum CRUD
  // ============================================

  @Post()
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Create a new curriculum (manual)' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiResponse({ status: 201, description: 'Curriculum created successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 403, description: 'Forbidden - Teacher not assigned to class' })
  async createCurriculum(
    @Param('schoolId') schoolId: string,
    @Body() createDto: CreateCurriculumDto,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<CurriculumDto>> {
    const data = await this.curriculumService.createCurriculum(schoolId, createDto, user);
    return ResponseDto.ok(data, 'Curriculum created successfully');
  }

  @Post('generate')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Generate curriculum from NERDC template' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiResponse({ status: 201, description: 'Curriculum generated successfully' })
  async generateCurriculum(
    @Param('schoolId') schoolId: string,
    @Body() dto: GenerateCurriculumDto,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<CurriculumDto>> {
    const data = await this.curriculumService.generateFromNerdc(schoolId, dto, user);
    return ResponseDto.ok(data, 'Curriculum generated successfully');
  }

  @Post('schemes/setup')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Set up a new Scheme of Work' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiResponse({ status: 201, description: 'Scheme of Work setup initiated' })
  async setupSchemeOfWork(
    @Param('schoolId') schoolId: string,
    @Body() dto: SetupSchemeOfWorkDto,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<any>> {
    const data = await this.curriculumService.setupSchemeOfWork(schoolId, dto, user);
    return ResponseDto.ok(data, 'Scheme of Work setup initiated');
  }

  @Post('schemes/setup-bulk')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Import one or more Bud library templates as schemes for this class' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiResponse({ status: 201, description: 'Bulk scheme setup completed' })
  async setupSchemesBulk(
    @Param('schoolId') schoolId: string,
    @Body() dto: SetupBulkSchemesDto,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<{ added: number; replaced: number; failed: { subjectId: string; error: string }[] }>> {
    const data = await this.curriculumService.setupSchemesBulk(schoolId, dto, user);
    return ResponseDto.ok(data, 'Bulk scheme setup completed');
  }

  @Get('schemes/:schemeId/library-diff')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: 'Diff a live scheme against the current Bud library version' })
  async libraryDiff(
    @Param('schoolId') schoolId: string,
    @Param('schemeId') schemeId: string,
  ) {
    const data = await this.curriculumService.diffSchemeLibrary(schoolId, schemeId);
    return ResponseDto.ok(data, 'Library diff');
  }

  @Post('generate-bulk')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Bulk generate curricula from NERDC templates' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiResponse({ status: 201, description: 'Curricula generated successfully' })
  async bulkGenerateCurriculum(
    @Param('schoolId') schoolId: string,
    @Body() dto: BulkGenerateCurriculumDto,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<{ created: string[]; failed: { subjectId: string; error: string }[] }>> {
    const data = await this.curriculumService.bulkGenerateFromNerdc(schoolId, dto, user);
    return ResponseDto.ok(data, 'Bulk curriculum generation completed');
  }

  @Get('agora-catalog')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: 'Class-scoped Bud library catalog for timetable subjects' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiQuery({ name: 'classLevelId', description: 'Class level ID' })
  @ApiQuery({ name: 'termId', description: 'Term ID' })
  async getAgoraCatalog(
    @Param('schoolId') schoolId: string,
    @Query('classLevelId') classLevelId: string,
    @Query('termId') termId: string,
  ): Promise<ResponseDto<any>> {
    const data = await this.curriculumService.getAgoraCatalog(schoolId, classLevelId, termId);
    return ResponseDto.ok(data, 'Bud library catalog retrieved successfully');
  }

  @Get('agora-library')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: 'Get published Agora master curricula filtered by subject and grade' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiQuery({ name: 'subjectId', description: 'NERDC Subject ID' })
  @ApiQuery({ name: 'gradeLevel', description: 'Grade level (e.g., JSS_1)' })
  async getAgoraLibrary(
    @Query('subjectId') subjectId: string,
    @Query('gradeLevel') gradeLevel: string
  ): Promise<ResponseDto<any[]>> {
    const data = await this.curriculumService.getAgoraLibraryCurricula(subjectId, gradeLevel);
    return ResponseDto.ok(data, 'Schoolbud curricula retrieved successfully');
  }

  @Get('agora/:curriculumId/preview')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: 'Get a detailed preview of an Agora curriculum including term groupings' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'curriculumId', description: 'Curriculum ID' })
  async getAgoraCurriculumPreview(
    @Param('curriculumId') curriculumId: string
  ): Promise<ResponseDto<any>> {
    const data = await this.curriculumService.getAgoraCurriculumPreview(curriculumId);
    return ResponseDto.ok(data, 'Curriculum preview retrieved successfully');
  }

  @Get(':curriculumId')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: 'Get curriculum by ID' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'curriculumId', description: 'Curriculum ID' })
  @ApiResponse({ status: 200, description: 'Curriculum retrieved successfully' })
  async getCurriculumById(
    @Param('schoolId') schoolId: string,
    @Param('curriculumId') curriculumId: string,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<CurriculumDto>> {
    const data = await this.curriculumService.getCurriculumById(schoolId, curriculumId, user);
    return ResponseDto.ok(data, 'Curriculum retrieved successfully');
  }

  @Get('classes/:classId')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: 'Get curriculum for a class (legacy)' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'classId', description: 'Class ID' })
  @ApiQuery({ name: 'subject', required: false, description: 'Subject name' })
  @ApiQuery({ name: 'academicYear', required: false, description: 'Academic year' })
  @ApiQuery({ name: 'termId', required: false, description: 'Term ID' })
  @ApiResponse({ status: 200, description: 'Curriculum retrieved successfully' })
  async getCurriculumForClass(
    @Param('schoolId') schoolId: string,
    @Param('classId') classId: string,
    @Query('subject') subject?: string,
    @Query('academicYear') academicYear?: string,
    @Query('termId') termId?: string,
    @CurrentUser() user?: UserWithContext
  ): Promise<ResponseDto<CurriculumDto | null>> {
    const data = await this.curriculumService.getCurriculumForClass(
      schoolId,
      classId,
      subject,
      academicYear,
      termId,
      user
    );
    return ResponseDto.ok(data, 'Curriculum retrieved successfully');
  }

  @Patch(':curriculumId')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Update curriculum' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'curriculumId', description: 'Curriculum ID' })
  @ApiResponse({ status: 200, description: 'Curriculum updated successfully' })
  @ApiResponse({ status: 403, description: 'Forbidden - Not authorized' })
  async updateCurriculum(
    @Param('schoolId') schoolId: string,
    @Param('curriculumId') curriculumId: string,
    @Body() updateDto: UpdateCurriculumDto,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<CurriculumDto>> {
    const data = await this.curriculumService.updateCurriculum(
      schoolId,
      curriculumId,
      updateDto,
      user
    );
    return ResponseDto.ok(data, 'Curriculum updated successfully');
  }

  @Delete(':curriculumId')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.ADMIN)
  @ApiOperation({ summary: 'Delete curriculum' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'curriculumId', description: 'Curriculum ID' })
  @ApiResponse({ status: 200, description: 'Curriculum deleted successfully' })
  @ApiResponse({ status: 403, description: 'Forbidden - Not curriculum owner' })
  async deleteCurriculum(
    @Param('schoolId') schoolId: string,
    @Param('curriculumId') curriculumId: string,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<void>> {
    await this.curriculumService.deleteCurriculum(schoolId, curriculumId, user);
    return ResponseDto.ok(undefined, 'Curriculum deleted successfully');
  }

  // ============================================
  // Status Management
  // ============================================

  @Post(':curriculumId/submit')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Submit curriculum for admin approval' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'curriculumId', description: 'Curriculum ID' })
  @ApiResponse({ status: 200, description: 'Curriculum submitted successfully' })
  async submitForApproval(
    @Param('schoolId') schoolId: string,
    @Param('curriculumId') curriculumId: string,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<CurriculumDto>> {
    const data = await this.curriculumService.submitForApproval(schoolId, curriculumId, user);
    return ResponseDto.ok(data, 'Curriculum submitted for approval');
  }

  @Post(':curriculumId/approve')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.ADMIN)
  @ApiOperation({ summary: 'Approve curriculum (admin only)' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'curriculumId', description: 'Curriculum ID' })
  @ApiResponse({ status: 200, description: 'Curriculum approved successfully' })
  async approveCurriculum(
    @Param('schoolId') schoolId: string,
    @Param('curriculumId') curriculumId: string,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<CurriculumDto>> {
    const data = await this.curriculumService.approveCurriculum(schoolId, curriculumId, user);
    return ResponseDto.ok(data, 'Curriculum approved successfully');
  }

  @Post(':curriculumId/reject')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.ADMIN)
  @ApiOperation({ summary: 'Reject curriculum (admin only)' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'curriculumId', description: 'Curriculum ID' })
  @ApiResponse({ status: 200, description: 'Curriculum rejected' })
  async rejectCurriculum(
    @Param('schoolId') schoolId: string,
    @Param('curriculumId') curriculumId: string,
    @Body() dto: RejectCurriculumDto,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<CurriculumDto>> {
    const data = await this.curriculumService.rejectCurriculum(
      schoolId,
      curriculumId,
      dto.reason,
      user
    );
    return ResponseDto.ok(data, 'Curriculum rejected');
  }

  @Post(':curriculumId/activate')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Activate curriculum (start teaching)' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'curriculumId', description: 'Curriculum ID' })
  @ApiResponse({ status: 200, description: 'Curriculum activated' })
  async activateCurriculum(
    @Param('schoolId') schoolId: string,
    @Param('curriculumId') curriculumId: string,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<CurriculumDto>> {
    const data = await this.curriculumService.activateCurriculum(schoolId, curriculumId, user);
    return ResponseDto.ok(data, 'Curriculum activated');
  }

  // ============================================
  // Progress Tracking
  // ============================================

  @Post(':curriculumId/weeks/:weekNumber/complete')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Mark a week as complete' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'curriculumId', description: 'Curriculum ID' })
  @ApiParam({ name: 'weekNumber', description: 'Week number (1-13)' })
  @ApiResponse({ status: 200, description: 'Week marked as complete' })
  async markWeekComplete(
    @Param('schoolId') schoolId: string,
    @Param('curriculumId') curriculumId: string,
    @Param('weekNumber') weekNumber: string,
    @Body() dto: MarkWeekCompleteDto,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<any>> {
    const data = await this.curriculumService.markWeekComplete(
      schoolId,
      curriculumId,
      parseInt(weekNumber, 10),
      dto.notes,
      dto.classId,
      user
    );
    return ResponseDto.ok(data, 'Week marked as complete');
  }

  @Post(':curriculumId/weeks/:weekNumber/in-progress')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Mark a week as in progress' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'curriculumId', description: 'Curriculum ID' })
  @ApiParam({ name: 'weekNumber', description: 'Week number (1-13)' })
  @ApiResponse({ status: 200, description: 'Week marked as in progress' })
  async markWeekInProgress(
    @Param('schoolId') schoolId: string,
    @Param('curriculumId') curriculumId: string,
    @Param('weekNumber') weekNumber: string,
    @Body() dto: MarkWeekInProgressDto,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<any>> {
    const data = await this.curriculumService.markWeekInProgress(
      schoolId,
      curriculumId,
      parseInt(weekNumber, 10),
      dto.classId,
      user
    );
    return ResponseDto.ok(data, 'Week marked as in progress');
  }

  @Post(':curriculumId/weeks/:weekNumber/skip')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Skip a week with reason' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'curriculumId', description: 'Curriculum ID' })
  @ApiParam({ name: 'weekNumber', description: 'Week number (1-13)' })
  @ApiResponse({ status: 200, description: 'Week skipped' })
  async skipWeek(
    @Param('schoolId') schoolId: string,
    @Param('curriculumId') curriculumId: string,
    @Param('weekNumber') weekNumber: string,
    @Body() dto: SkipWeekDto,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<any>> {
    const data = await this.curriculumService.skipWeek(
      schoolId,
      curriculumId,
      parseInt(weekNumber, 10),
      dto.reason,
      dto.classId,
      user
    );
    return ResponseDto.ok(data, 'Week skipped');
  }

  @Post('schemes/:schemeId/cancel')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: 'Cancel an active scheme generation and refund credits' })
  @ApiParam({ name: 'schoolId', description: 'School ID' })
  @ApiParam({ name: 'schemeId', description: 'Scheme ID' })
  @ApiResponse({ status: 200, description: 'Generation cancelled and credits refunded' })
  async cancelSchemeGeneration(
    @Param('schoolId') schoolId: string,
    @Param('schemeId') schemeId: string,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<any>> {
    const data = await this.curriculumService.cancelSchemeGeneration(schoolId, schemeId, user);
    return ResponseDto.ok(data, 'Generation cancelled successfully');
  }

  // ============================================
  // School Private Source Library
  // ============================================

  @Post('documents/upload')
  @Throttle({ 'heavy-ai': { limit: 5, ttl: 60000 } })
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @UseInterceptors(FileInterceptor('file', singleUpload(20)))
  @ApiOperation({ summary: "Upload a school's own curriculum document for Lois to parse" })
  @ApiResponse({ status: 201, description: 'Document uploaded and parsing initiated' })
  async uploadDocument(
    @Param('schoolId') schoolId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: CreateSchoolCurriculumDocDto,
    @CurrentUser() user: UserWithContext
  ) {
    const data = await this.curriculumService.uploadSchoolCurriculumDoc(
      schoolId,
      file,
      dto,
      user.id
    );
    return ResponseDto.ok(data, 'Document uploaded and parsing initiated');
  }

  @Get('documents')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.READ)
  @ApiOperation({ summary: "Get all uploaded curriculum documents for the school" })
  async getDocuments(
    @Param('schoolId') schoolId: string,
    @Query('subjectId') subjectId?: string
  ): Promise<ResponseDto<any[]>> {
    const data = await this.curriculumService.getSchoolCurriculumDocs(schoolId, subjectId);
    return ResponseDto.ok(data, 'School curriculum documents retrieved successfully');
  }
  @Delete('documents/:docId')
  @RequirePermission(PermissionResource.CURRICULUM, PermissionType.WRITE)
  @ApiOperation({ summary: "Delete a curriculum document" })
  @ApiResponse({ status: 200, description: 'Document deleted successfully' })
  async deleteDocument(
    @Param('schoolId') schoolId: string,
    @Param('docId') docId: string,
    @CurrentUser() user: UserWithContext
  ): Promise<ResponseDto<void>> {
    await this.curriculumService.deleteSchoolCurriculumDoc(schoolId, docId, user.id);
    return ResponseDto.ok(undefined, 'Document deleted successfully');
  }
}
