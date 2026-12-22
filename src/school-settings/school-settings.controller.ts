import {
  Controller,
  Get,
  Patch,
  Post,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  BadRequestException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { SchoolSettingsService, SettingsSection } from './school-settings.service';
import { AiCreditLimitsService } from './ai-credit-limits.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SchoolDataAccessGuard } from '../common/guards/school-data-access.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RequirePermission } from '../common/decorators/permission.decorator';
import { PermissionResource, PermissionType } from '../schools/dto/permission.dto';
import { ResponseDto } from '../common/dto/response.dto';
import { UpdateStructureSettingsDto } from './dto/update-structure-settings.dto';
import { UpdateCalendarSettingsDto } from './dto/update-calendar-settings.dto';
import { UpdateGradingSettingsDto } from './dto/update-grading-settings.dto';
import { UpdatePermissionsSettingsDto } from './dto/update-permissions-settings.dto';
import { UpdateAdmissionsSettingsDto } from './dto/update-admissions-settings.dto';
import { UpdateTimetableSettingsDto } from './dto/update-timetable-settings.dto';
import { UpdateAttendanceSettingsDto } from './dto/update-attendance-settings.dto';
import { UpdateCommunicationsSettingsDto } from './dto/update-communications-settings.dto';
import { UpdateFinanceSettingsDto } from './dto/update-finance-settings.dto';
import { UpdateCurriculumSettingsDto } from './dto/update-curriculum-settings.dto';
import { UpdateSecuritySettingsDto } from './dto/update-security-settings.dto';
import { CreateHolidayPresetDto, UpdateHolidayPresetDto } from './dto/holiday-preset.dto';
import { CreateRoleTemplateDto, UpdateRoleTemplateDto } from './dto/role-template.dto';
import { CreateAssessmentTemplateDto, UpdateAssessmentTemplateDto } from './dto/assessment-template.dto';
import { CreateFeeCategoryDto, UpdateFeeCategoryDto } from './dto/fee-category.dto';
import { CreateFeeScheduleDto, UpdateFeeScheduleDto } from './dto/fee-schedule.dto';
import { CreateKnowledgeDocumentDto } from './dto/knowledge-document.dto';

const SECTIONS: SettingsSection[] = [
  'structure',
  'calendar',
  'grading',
  'permissions',
  'admissions',
  'timetable',
  'attendance',
  'communications',
  'finance',
  'curriculum',
  'security',
];

function isSettingsSection(value: string): value is SettingsSection {
  return SECTIONS.includes(value as SettingsSection);
}

/** The rules each section's values must meet (the body is a plain record, so the global pipe can't apply them). */
const SECTION_RULES: Record<SettingsSection, new () => object> = {
  structure: UpdateStructureSettingsDto,
  calendar: UpdateCalendarSettingsDto,
  grading: UpdateGradingSettingsDto,
  permissions: UpdatePermissionsSettingsDto,
  admissions: UpdateAdmissionsSettingsDto,
  timetable: UpdateTimetableSettingsDto,
  attendance: UpdateAttendanceSettingsDto,
  communications: UpdateCommunicationsSettingsDto,
  finance: UpdateFinanceSettingsDto,
  curriculum: UpdateCurriculumSettingsDto,
  security: UpdateSecuritySettingsDto,
};

function messages(errors: ValidationError[]): string[] {
  return errors.flatMap((e) => [...Object.values(e.constraints ?? {}), ...messages(e.children ?? [])]);
}

/**
 * Checks a section's values against its rules and keeps only the fields a school may set.
 * Screens send back the whole saved row, so its id, school and timestamps are expected and
 * dropped quietly, as is anything the server manages itself; a value that breaks a rule is refused.
 *
 * Values are stored exactly as sent: the rule object is only used to check them. (Storing the
 * converted copy turned lists of objects without a declared type, like admission form fields,
 * into lists of empty arrays.) No type conversion either, so "5" is refused where 5 is expected.
 */
export async function checkedSettings(section: SettingsSection, body: unknown): Promise<Record<string, unknown>> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('Settings must be sent as an object.');
  }
  const dto = plainToInstance(SECTION_RULES[section], body) as Record<string, unknown>;
  const errors = await validate(dto, { whitelist: true, forbidUnknownValues: false });
  if (errors.length) throw new BadRequestException(messages(errors));
  // whitelist removed every field without a rule from the checked copy; keep those, as sent
  const sent = body as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(dto)) {
    if (Object.prototype.hasOwnProperty.call(sent, key) && sent[key] !== undefined) out[key] = sent[key];
  }
  return out;
}

function schoolIdFrom(req: {
  user?: { currentSchoolId?: string | null; schoolId?: string };
  schoolId?: string;
}): string {
  const schoolId = req.user?.currentSchoolId || req.schoolId || req.user?.schoolId;
  if (!schoolId) {
    throw new BadRequestException('School context is required.');
  }
  return schoolId;
}

@ApiTags('school-admin')
@Controller('school-admin/settings')
@UseGuards(JwtAuthGuard, SchoolDataAccessGuard, PermissionGuard)
@ApiBearerAuth()
@Throttle({ standard: {} })
export class SchoolSettingsController {
  constructor(
    private readonly settingsService: SchoolSettingsService,
    private readonly creditLimits: AiCreditLimitsService,
  ) {}

  @Get()
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.READ)
  @ApiOperation({ summary: 'Get all school settings (aggregate)' })
  async getAll(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }) {
    const data = await this.settingsService.getAllSettings(schoolIdFrom(req));
    return ResponseDto.ok(data, 'Settings retrieved');
  }

  @Get('audit-logs')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.ADMIN) // principal: who did what, who used Lois
  @ApiOperation({ summary: 'Get audit logs for school' })
  async getAuditLogs(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }) {
    const data = await this.settingsService.getAuditLogs(schoolIdFrom(req));
    return ResponseDto.ok(data, 'Audit logs retrieved');
  }

  @Get('safeguarding-lead')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.ADMIN) // principal: who gets Bud safety flags
  @ApiOperation({ summary: 'Who receives Bud safety flags, and who could' })
  async getSafeguardingLead(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }) {
    return ResponseDto.ok(await this.settingsService.getSafeguardingLead(schoolIdFrom(req)));
  }

  @Patch('safeguarding-lead')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.ADMIN)
  @ApiOperation({ summary: 'Set who receives Bud safety flags (null = principal and owner)' })
  async setSafeguardingLead(
    @Request() req: { user: { currentSchoolId?: string }; schoolId?: string },
    @Body() body: { userId?: string | null },
  ) {
    return ResponseDto.ok(await this.settingsService.setSafeguardingLead(schoolIdFrom(req), body?.userId ?? null), 'Saved');
  }

  @Get('ai-credits/usage')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.ADMIN) // principal: who did what, who used Lois
  @ApiOperation({ summary: 'AI credits used this term, per person (largest first)' })
  async getAiCreditUsage(
    @Request() req: { user: { currentSchoolId?: string }; schoolId?: string },
    @Query('search') search?: string,
  ) {
    const data = await this.creditLimits.usage(schoolIdFrom(req), { search: search?.slice(0, 80) });
    return ResponseDto.ok(data, 'AI credit usage retrieved');
  }

  @Get(':section')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.READ)
  @ApiOperation({ summary: 'Get settings for a section' })
  async getSection(
    @Request() req: { user: { currentSchoolId?: string }; schoolId?: string },
    @Param('section') section: string,
  ) {
    if (!isSettingsSection(section)) {
      throw new BadRequestException(`Invalid section: ${section}`);
    }
    const data = await this.settingsService.getSection(schoolIdFrom(req), section);
    return ResponseDto.ok(data, 'Section settings retrieved');
  }

  @Patch(':section')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  @ApiOperation({ summary: 'Update settings for a section' })
  async updateSection(
    @Request() req: { user: { currentSchoolId?: string }; schoolId?: string },
    @Param('section') section: string,
    @Body() body: Record<string, unknown>,
  ) {
    if (!isSettingsSection(section)) {
      throw new BadRequestException(`Invalid section: ${section}`);
    }
    const data = await this.settingsService.updateSection(schoolIdFrom(req), section, await checkedSettings(section, body));
    return ResponseDto.ok(data, 'Section settings updated');
  }

  // Holiday presets
  @Post('calendar/holidays')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async createHoliday(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }, @Body() dto: CreateHolidayPresetDto) {
    const data = await this.settingsService.createHolidayPreset(schoolIdFrom(req), dto);
    return ResponseDto.ok(data, 'Holiday preset created');
  }

  @Patch('calendar/holidays/:id')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async updateHoliday(
    @Request() req: { user: { currentSchoolId?: string }; schoolId?: string },
    @Param('id') id: string,
    @Body() dto: UpdateHolidayPresetDto,
  ) {
    const data = await this.settingsService.updateHolidayPreset(schoolIdFrom(req), id, dto);
    return ResponseDto.ok(data, 'Holiday preset updated');
  }

  @Delete('calendar/holidays/:id')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async deleteHoliday(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }, @Param('id') id: string) {
    await this.settingsService.deleteHolidayPreset(schoolIdFrom(req), id);
    return ResponseDto.ok(null, 'Holiday preset deleted');
  }

  @Post('calendar/holidays/:id/apply')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async applyHoliday(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }, @Param('id') id: string) {
    const data = await this.settingsService.applyHolidayPresetToCalendar(schoolIdFrom(req), id);
    return ResponseDto.ok(data, 'Holiday applied to calendar');
  }

  // Role templates
  @Post('permissions/role-templates')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async createRoleTemplate(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }, @Body() dto: CreateRoleTemplateDto) {
    const data = await this.settingsService.createRoleTemplate(schoolIdFrom(req), dto);
    return ResponseDto.ok(data, 'Role template created');
  }

  @Patch('permissions/role-templates/:id')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async updateRoleTemplate(
    @Request() req: { user: { currentSchoolId?: string }; schoolId?: string },
    @Param('id') id: string,
    @Body() dto: UpdateRoleTemplateDto,
  ) {
    const data = await this.settingsService.updateRoleTemplate(schoolIdFrom(req), id, dto);
    return ResponseDto.ok(data, 'Role template updated');
  }

  @Delete('permissions/role-templates/:id')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async deleteRoleTemplate(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }, @Param('id') id: string) {
    await this.settingsService.deleteRoleTemplate(schoolIdFrom(req), id);
    return ResponseDto.ok(null, 'Role template deleted');
  }

  @Post('permissions/role-templates/:id/apply/:adminId')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.ADMIN)
  async applyRoleTemplate(
    @Request() req: { user: { currentSchoolId?: string }; schoolId?: string },
    @Param('id') id: string,
    @Param('adminId') adminId: string,
  ) {
    const data = await this.settingsService.applyRoleTemplate(schoolIdFrom(req), id, adminId);
    return ResponseDto.ok(data, 'Role template applied');
  }

  // Assessment templates
  @Post('grading/templates')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async createAssessmentTemplate(
    @Request() req: { user: { currentSchoolId?: string }; schoolId?: string },
    @Body() dto: CreateAssessmentTemplateDto,
  ) {
    const data = await this.settingsService.createAssessmentTemplate(schoolIdFrom(req), dto);
    return ResponseDto.ok(data, 'Assessment template created');
  }

  @Patch('grading/templates/:id')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async updateAssessmentTemplate(
    @Request() req: { user: { currentSchoolId?: string }; schoolId?: string },
    @Param('id') id: string,
    @Body() dto: UpdateAssessmentTemplateDto,
  ) {
    const data = await this.settingsService.updateAssessmentTemplate(schoolIdFrom(req), id, dto);
    return ResponseDto.ok(data, 'Assessment template updated');
  }

  @Delete('grading/templates/:id')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async deleteAssessmentTemplate(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }, @Param('id') id: string) {
    await this.settingsService.deleteAssessmentTemplate(schoolIdFrom(req), id);
    return ResponseDto.ok(null, 'Assessment template deactivated');
  }

  // Finance
  @Post('finance/categories')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async createFeeCategory(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }, @Body() dto: CreateFeeCategoryDto) {
    const data = await this.settingsService.createFeeCategory(schoolIdFrom(req), dto);
    return ResponseDto.ok(data, 'Fee category created');
  }

  @Patch('finance/categories/:id')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async updateFeeCategory(
    @Request() req: { user: { currentSchoolId?: string }; schoolId?: string },
    @Param('id') id: string,
    @Body() dto: UpdateFeeCategoryDto,
  ) {
    const data = await this.settingsService.updateFeeCategory(schoolIdFrom(req), id, dto);
    return ResponseDto.ok(data, 'Fee category updated');
  }

  @Post('finance/schedules')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async createFeeSchedule(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }, @Body() dto: CreateFeeScheduleDto) {
    const data = await this.settingsService.createFeeSchedule(schoolIdFrom(req), dto);
    return ResponseDto.ok(data, 'Fee schedule created');
  }

  @Patch('finance/schedules/:id')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async updateFeeSchedule(
    @Request() req: { user: { currentSchoolId?: string }; schoolId?: string },
    @Param('id') id: string,
    @Body() dto: UpdateFeeScheduleDto,
  ) {
    const data = await this.settingsService.updateFeeSchedule(schoolIdFrom(req), id, dto);
    return ResponseDto.ok(data, 'Fee schedule updated');
  }

  @Post('finance/schedules/:id/generate')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async generateFees(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }, @Param('id') id: string) {
    const data = await this.settingsService.generateFeesFromSchedule(schoolIdFrom(req), id);
    return ResponseDto.ok(data, 'Fees generated');
  }

  // Knowledge base
  @Post('curriculum/knowledge')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async createKnowledge(
    @Request() req: { user: { currentSchoolId?: string }; schoolId?: string },
    @Body() dto: CreateKnowledgeDocumentDto,
  ) {
    const data = await this.settingsService.createKnowledgeDocument(schoolIdFrom(req), dto);
    return ResponseDto.ok(data, 'Knowledge document created');
  }

  @Delete('curriculum/knowledge/:id')
  @RequirePermission(PermissionResource.SETTINGS, PermissionType.WRITE)
  async deleteKnowledge(@Request() req: { user: { currentSchoolId?: string }; schoolId?: string }, @Param('id') id: string) {
    await this.settingsService.deleteKnowledgeDocument(schoolIdFrom(req), id);
    return ResponseDto.ok(null, 'Knowledge document deleted');
  }
}
