import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Query, Request, Res, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import { IsBoolean, IsDateString, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { SchoolDataAccessGuard } from '../common/guards/school-data-access.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { ResponseDto } from '../common/dto/response.dto';
import { schoolIdFrom } from '../bursary/bursary.util';
import { ProprietorReportsService } from './proprietor-reports.service';

/** Up to five quotes or attachments, 5 MB each, read into memory with tight limits */
const FILES = {
  storage: memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 5, fields: 30, fieldSize: 64 * 1024, parts: 40, headerPairs: 200 },
};

class NoteDto {
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}
class AskDto {
  @IsString() @MinLength(3) @MaxLength(140) title!: string;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
  @IsOptional() @IsDateString() dueOn?: string;
}
class SettingsDto {
  @IsOptional() @IsBoolean() spendApproval?: boolean;
  @IsOptional() @IsBoolean() termReportOn?: boolean;
  @IsOptional() @IsInt() @Min(3) @Max(60) termReportDueDays?: number;
}

type Req = { user: { id: string; currentSchoolId?: string | null; schoolId?: string | null }; schoolId?: string };

function sendFile(res: Response, f: { mimeType: string; size: number; fileName: string; data: Uint8Array }) {
  res.set({
    'Content-Type': f.mimeType,
    'Content-Length': String(f.size),
    'Content-Disposition': `inline; filename="${f.fileName.replace(/"/g, '')}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  res.end(Buffer.from(f.data));
}

/** Multipart forms send the short form's answers as one JSON field */
function answersFrom(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    throw new BadRequestException('The form didn’t arrive whole. Try again.');
  }
}

/** The proprietor's side: the Reports inbox, spend decisions, asking for a report, their choices */
@ApiTags('Proprietor')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('proprietor')
export class ProprietorReportsController {
  constructor(private readonly svc: ProprietorReportsService) {}

  @Get('reports')
  @ApiOperation({ summary: 'Reports, spend requests and reports waiting on the school, across my Pro schools' })
  async inbox(@CurrentUser() user: { id: string }, @Query('schoolId') schoolId?: string) {
    return ResponseDto.ok(await this.svc.inbox(user.id, schoolId || undefined));
  }

  @Get('reports/:id')
  async report(@CurrentUser() user: { id: string }, @Param('id') id: string) {
    return ResponseDto.ok(await this.svc.report(user.id, id));
  }

  @Get('spends/:id')
  async spend(@CurrentUser() user: { id: string }, @Param('id') id: string) {
    return ResponseDto.ok(await this.svc.spend(user.id, id));
  }

  @Post('spends/:id/approve')
  async approve(@CurrentUser() user: { id: string }, @Param('id') id: string, @Body() dto: NoteDto) {
    return ResponseDto.ok(await this.svc.decide(user.id, id, true, dto.note));
  }

  @Post('spends/:id/decline')
  async decline(@CurrentUser() user: { id: string }, @Param('id') id: string, @Body() dto: NoteDto) {
    return ResponseDto.ok(await this.svc.decide(user.id, id, false, dto.note));
  }

  @Post('schools/:schoolId/ask')
  @Throttle({ standard: { ttl: 3_600_000, limit: 20 } })
  @ApiOperation({ summary: 'Ask the school for a report that is missing; it shows as a task for the principal' })
  async ask(@CurrentUser() user: { id: string }, @Param('schoolId') schoolId: string, @Body() dto: AskDto) {
    return ResponseDto.ok(await this.svc.ask(user.id, schoolId, dto));
  }

  @Get('schools/:schoolId/settings')
  async settings(@CurrentUser() user: { id: string }, @Param('schoolId') schoolId: string) {
    return ResponseDto.ok(await this.svc.settings(user.id, schoolId));
  }

  @Patch('schools/:schoolId/settings')
  @ApiOperation({ summary: 'Spend approval on or off; the principal’s term report and when it is due' })
  async saveSettings(@CurrentUser() user: { id: string }, @Param('schoolId') schoolId: string, @Body() dto: SettingsDto) {
    return ResponseDto.ok(await this.svc.saveSettings(user.id, schoolId, dto));
  }

  @Get('files/:id')
  async file(@CurrentUser() user: { id: string }, @Param('id') id: string, @Res() res: Response) {
    sendFile(res, await this.svc.file(user.id, id));
  }
}

/** The school's side: what the proprietor asked for, sending reports and incidents, asking to spend */
@ApiTags('Proprietor')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, SchoolDataAccessGuard)
@Controller('school-admin/proprietor')
export class SchoolProprietorController {
  constructor(private readonly svc: ProprietorReportsService) {}

  @Get()
  async page(@Request() req: Req) {
    return ResponseDto.ok(await this.svc.forSchool(schoolIdFrom(req), req.user.id));
  }

  @Post('reports')
  @Throttle({ standard: { ttl: 3_600_000, limit: 30 } })
  @UseInterceptors(FilesInterceptor('files', 5, FILES))
  @ApiOperation({ summary: 'Send a report that is due, or log an incident (multipart: reportId | kind, title, answers JSON, files)' })
  async write(@Request() req: Req, @Body() body: Record<string, unknown>, @UploadedFiles() files: Express.Multer.File[] = []) {
    const dto = {
      reportId: typeof body.reportId === 'string' ? body.reportId : undefined,
      kind: typeof body.kind === 'string' ? body.kind : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      answers: answersFrom(body.answers),
    };
    return ResponseDto.ok(await this.svc.write(schoolIdFrom(req), req.user.id, dto, files));
  }

  @Post('spends')
  @Throttle({ standard: { ttl: 3_600_000, limit: 30 } })
  @UseInterceptors(FilesInterceptor('files', 5, FILES))
  @ApiOperation({ summary: 'Ask the proprietor to approve a spend (multipart: title, amount, reason, files as quotes)' })
  async askToSpend(@Request() req: Req, @Body() body: Record<string, unknown>, @UploadedFiles() files: Express.Multer.File[] = []) {
    const s = (k: string) => (typeof body[k] === 'string' ? (body[k] as string) : undefined);
    return ResponseDto.ok(await this.svc.askToSpend(schoolIdFrom(req), req.user.id, { title: s('title'), amount: s('amount'), reason: s('reason') }, files));
  }

  @Post('spends/:id/withdraw')
  async withdraw(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.svc.withdraw(schoolIdFrom(req), req.user.id, id));
  }

  @Get('files/:id')
  async file(@Request() req: Req, @Param('id') id: string, @Res() res: Response) {
    sendFile(res, await this.svc.file(req.user.id, id));
  }
}

/** Schoolbud: run the daily sweep by hand (results summaries, term-close reports, reminders) */
@ApiTags('Proprietor')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@Controller('admin/proprietor')
export class ProprietorReportsAdminController {
  constructor(private readonly svc: ProprietorReportsService) {}

  @Post('sweep')
  async sweep(@Query('schoolId') schoolId?: string, @Query('date') date?: string) {
    const now = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T18:00:00+01:00`) : undefined;
    return ResponseDto.ok(await this.svc.sweep({ schoolId: schoolId || undefined, now }));
  }
}
