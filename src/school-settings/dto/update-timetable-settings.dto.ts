import { ArrayMaxSize, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { SchoolDayPeriodDto } from '../../timetable/dto/timetable-term-ops.dto';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsInt, IsOptional, IsString, Min, Max } from 'class-validator';

export class BellScheduleTemplateInput {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  id?: string;

  @ApiPropertyOptional()
  @IsString()
  schoolType!: string;

  @ApiPropertyOptional({ type: [SchoolDayPeriodDto] })
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => SchoolDayPeriodDto)
  periods!: SchoolDayPeriodDto[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}

export class UpdateTimetableSettingsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  defaultPeriodLengthMinutes?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  maxPeriodsPerTeacherPerDay?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  maxPeriodsPerTeacherPerWeek?: number;

  @ApiPropertyOptional({ description: 'Below this many lessons a week a teacher counts as under-used' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(60)
  minPeriodsPerTeacherPerWeek?: number;

  @ApiPropertyOptional({ description: 'Percent of the max at which a teacher counts as near full' })
  @IsOptional()
  @IsInt()
  @Min(50)
  @Max(100)
  nearFullPercent?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  roomCapacityWarningEnabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  examBlackoutEnabled?: boolean;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  substituteNotifyRoles?: string[];

  @ApiPropertyOptional({ type: [BellScheduleTemplateInput] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BellScheduleTemplateInput)
  bellScheduleTemplates?: BellScheduleTemplateInput[];
}
