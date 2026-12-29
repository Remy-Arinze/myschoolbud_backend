import { Body, Controller, Get, Param, Post, Put, Query, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsNumber, IsOptional, IsString, Matches, MaxLength, ValidateNested } from 'class-validator';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SchoolDataAccessGuard } from '../common/guards/school-data-access.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RequirePermission, OpenTo } from '../common/decorators/permission.decorator';
import { PermissionResource, PermissionType } from '../schools/dto/permission.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { ResponseDto } from '../common/dto/response.dto';
import { ResultsService } from './results.service';
import { sanitizeString } from '../common/utils/sanitize.util';

/** Comments print on report cards: plain text only, tags stripped */
const plainComment = ({ value }: { value: unknown }) => (typeof value === 'string' ? sanitizeString(value, 600) : value);
import { ReportCardPdfService } from './report-card-pdf.service';

class SaveCellDto {
  @IsString() enrollmentId: string;
  @IsString() columnKey: string;
  @IsOptional() @IsNumber() score: number | null;
  @IsOptional() @IsBoolean() absent?: boolean;
}

class SaveCellsDto {
  @IsArray() @ArrayMaxSize(2000) @ValidateNested({ each: true }) @Type(() => SaveCellDto) items: SaveCellDto[];
}

class ReasonDto {
  // Optional here so the service can say what is missing in plain words
  @IsOptional() @Transform(plainComment) @IsString() @MaxLength(500) reason?: string;
}

class CommentItemDto {
  @IsString() enrollmentId: string;
  @IsOptional() @Transform(plainComment) @IsString() @MaxLength(600) formTeacherComment?: string | null;
  @IsOptional() @Transform(plainComment) @IsString() @MaxLength(600) principalComment?: string | null;
}

class CommentsDto {
  @IsArray() @ValidateNested({ each: true }) @Type(() => CommentItemDto) items: CommentItemDto[];
}

class PlaceAssessmentDto {
  @IsOptional() @IsString() columnKey: string | null;
}

class ReleaseDateDto {
  /** YYYY-MM-DD, or null to send waiting classes now */
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Pick a date' }) date?: string | null;
}

class FillDto {
  @IsOptional() @IsBoolean() overwrite?: boolean;
}

/**
 * Term results: score sheets, the form teacher's check, release and report cards.
 * Teachers pass the permission guard; the service checks what each teacher may touch.
 */
@ApiTags('results')
@OpenTo('TEACHER')
@Controller('schools/:schoolId/results')
@UseGuards(JwtAuthGuard, SchoolDataAccessGuard, PermissionGuard)
@ApiBearerAuth()
@Throttle({ 'database-intensive': { limit: 120, ttl: 60000 } })
export class ResultsController {
  constructor(
    private readonly results: ResultsService,
    private readonly pdf: ReportCardPdfService,
  ) {}

  @Get('terms/:termId')
  @RequirePermission(PermissionResource.GRADES, PermissionType.READ)
  async overview(@Param('schoolId') schoolId: string, @Param('termId') termId: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.results.overview(schoolId, termId, user));
  }

  @Get('terms/:termId/mine')
  async mine(@Param('schoolId') schoolId: string, @Param('termId') termId: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.results.myClasses(schoolId, termId, user));
  }

  @Get('terms/:termId/arms/:armId')
  @RequirePermission(PermissionResource.GRADES, PermissionType.READ)
  async classView(@Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.results.classView(s, t, a, user));
  }

  @Get('terms/:termId/arms/:armId/sheets/:subjectId')
  @RequirePermission(PermissionResource.GRADES, PermissionType.READ)
  async sheet(
    @Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string, @Param('subjectId') sub: string,
    @CurrentUser() user: UserWithContext,
  ) {
    return ResponseDto.ok(await this.results.sheet(s, t, a, sub, user));
  }

  @Put('terms/:termId/arms/:armId/sheets/:subjectId/cells')
  @RequirePermission(PermissionResource.GRADES, PermissionType.WRITE)
  async saveCell(
    @Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string, @Param('subjectId') sub: string,
    @Body() dto: SaveCellDto, @CurrentUser() user: UserWithContext,
  ) {
    return ResponseDto.ok(await this.results.saveCell(s, t, a, sub, { ...dto, score: dto.score ?? null }, user));
  }

  @Put('terms/:termId/arms/:armId/sheets/:subjectId/cells/bulk')
  @RequirePermission(PermissionResource.GRADES, PermissionType.WRITE)
  async saveCells(
    @Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string, @Param('subjectId') sub: string,
    @Body() dto: SaveCellsDto, @CurrentUser() user: UserWithContext,
  ) {
    return ResponseDto.ok(await this.results.saveCells(s, t, a, sub, dto.items.map((i) => ({ ...i, score: i.score ?? null })), user));
  }

  /** The sheet as an Excel file, names filled in, to fill offline. */
  @Get('terms/:termId/arms/:armId/sheets/:subjectId/template.xlsx')
  @RequirePermission(PermissionResource.GRADES, PermissionType.READ)
  async template(
    @Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string, @Param('subjectId') sub: string,
    @Res() res: Response, @CurrentUser() user: UserWithContext,
  ) {
    const { buffer, filename } = await this.results.sheetTemplate(s, t, a, sub, user);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  }

  /** Read a filled template and list what it would change. Saves nothing. */
  @Post('terms/:termId/arms/:armId/sheets/:subjectId/template')
  @RequirePermission(PermissionResource.GRADES, PermissionType.WRITE)
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }))
  async readTemplate(
    @Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string, @Param('subjectId') sub: string,
    @UploadedFile() file: Express.Multer.File, @CurrentUser() user: UserWithContext,
  ) {
    return ResponseDto.ok(await this.results.readTemplate(s, t, a, sub, file, user));
  }

  @Post('terms/:termId/arms/:armId/sheets/:subjectId/submit')
  @RequirePermission(PermissionResource.GRADES, PermissionType.WRITE)
  async submit(
    @Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string, @Param('subjectId') sub: string,
    @CurrentUser() user: UserWithContext,
  ) {
    return ResponseDto.ok(await this.results.submitSheet(s, t, a, sub, user), 'Sheet submitted');
  }

  @Post('terms/:termId/arms/:armId/sheets/:subjectId/return')
  @RequirePermission(PermissionResource.GRADES, PermissionType.WRITE)
  async returnSheet(
    @Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string, @Param('subjectId') sub: string,
    @Body() dto: ReasonDto, @CurrentUser() user: UserWithContext,
  ) {
    return ResponseDto.ok(await this.results.returnSheet(s, t, a, sub, dto.reason ?? '', user), 'Sheet returned');
  }

  @Put('assessments/:assessmentId/column')
  @RequirePermission(PermissionResource.GRADES, PermissionType.WRITE)
  async place(@Param('schoolId') s: string, @Param('assessmentId') id: string, @Body() dto: PlaceAssessmentDto, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.results.placeAssessment(s, id, dto.columnKey ?? null, user));
  }

  @Put('terms/:termId/arms/:armId/comments')
  @RequirePermission(PermissionResource.GRADES, PermissionType.WRITE)
  async comments(
    @Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string,
    @Body() dto: CommentsDto, @CurrentUser() user: UserWithContext,
  ) {
    return ResponseDto.ok(await this.results.saveComments(s, t, a, dto.items, user));
  }

  @Post('terms/:termId/arms/:armId/principal-comments/fill')
  @RequirePermission(PermissionResource.GRADES, PermissionType.ADMIN)
  async fill(
    @Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string,
    @Body() dto: FillDto, @CurrentUser() user: UserWithContext,
  ) {
    return ResponseDto.ok(await this.results.fillPrincipalComments(s, t, a, user, !!dto.overwrite));
  }

  @Post('terms/:termId/arms/:armId/check')
  @RequirePermission(PermissionResource.GRADES, PermissionType.WRITE)
  async check(@Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.results.markChecked(s, t, a, user), 'Class checked');
  }

  @Post('terms/:termId/arms/:armId/release')
  @RequirePermission(PermissionResource.GRADES, PermissionType.ADMIN)
  async release(@Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.results.release(s, t, a, user), 'Results released');
  }

  @Post('terms/:termId/release-checked')
  @RequirePermission(PermissionResource.GRADES, PermissionType.ADMIN)
  async releaseChecked(@Param('schoolId') s: string, @Param('termId') t: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.results.releaseChecked(s, t, user));
  }

  @Put('terms/:termId/release-date')
  @RequirePermission(PermissionResource.GRADES, PermissionType.ADMIN)
  async releaseDate(@Param('schoolId') s: string, @Param('termId') t: string, @Body() dto: ReleaseDateDto, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.results.setReleaseDate(s, t, dto.date ?? null, user), 'Release date saved');
  }

  @Post('terms/:termId/arms/:armId/reopen')
  @RequirePermission(PermissionResource.GRADES, PermissionType.ADMIN)
  async reopen(
    @Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string,
    @Body() dto: ReasonDto, @CurrentUser() user: UserWithContext,
  ) {
    return ResponseDto.ok(await this.results.reopen(s, t, a, dto.reason ?? '', user), 'Class reopened');
  }

  /** Every released card in the arm, one PDF. */
  @Get('terms/:termId/arms/:armId/cards.pdf')
  @RequirePermission(PermissionResource.GRADES, PermissionType.READ)
  async cards(
    @Param('schoolId') s: string, @Param('termId') t: string, @Param('armId') a: string,
    @Res() res: Response, @CurrentUser() user: UserWithContext,
  ) {
    const reports = await this.results.releasedReports(s, t, a, user);
    const buffer = await this.pdf.render(reports);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="report-cards-${a}-${t}.pdf"`);
    res.send(buffer);
  }
}

/** A student's own released report cards. */
@ApiTags('results')
@Controller('students/me/results')
@UseGuards(JwtAuthGuard)
@Throttle({ 'database-intensive': { limit: 60, ttl: 60000 } })
export class StudentResultsController {
  constructor(
    private readonly results: ResultsService,
    private readonly pdf: ReportCardPdfService,
  ) {}

  @Get()
  async list(@CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.results.myReports(user.id));
  }

  @Get(':termId/card.pdf')
  async card(@Param('termId') termId: string, @Query('x') _x: string, @Res() res: Response, @CurrentUser() user: UserWithContext) {
    const report = await this.results.myReport(user.id, termId);
    const buffer = await this.pdf.render([report]);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="report-card-${termId}.pdf"`);
    res.send(buffer);
  }
}
