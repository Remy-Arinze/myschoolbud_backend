import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsEnum, IsInt, IsNumber, IsObject, IsOptional, Max, Min } from 'class-validator';
import { GradeScaleType, ReportCardReleaseMode, ResultsReleaser, TemplatesMode } from '@prisma/client';

export class UpdateGradingSettingsDto {
  @ApiPropertyOptional({ enum: GradeScaleType })
  @IsOptional()
  @IsEnum(GradeScaleType)
  gradeScaleType?: GradeScaleType;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  gradeScaleBands?: Record<string, unknown>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'The pass mark must be between 0 and 100' })
  @Max(100, { message: 'The pass mark must be between 0 and 100' })
  passMark?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'The CA weight must be between 0 and 100' })
  @Max(100, { message: 'The CA weight must be between 0 and 100' })
  defaultCaWeight?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'The exam weight must be between 0 and 100' })
  @Max(100, { message: 'The exam weight must be between 0 and 100' })
  defaultExamWeight?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  defaultLateDuePenalty?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  defaultLateTimerPenalty?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  defaultIntegrityEnabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  defaultViolationThreshold?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  defaultPointsPerViolation?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  defaultAllowLateSubmissionAfterDue?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  defaultAllowLateSubmissionAfterTimer?: boolean;

  @ApiPropertyOptional({ enum: TemplatesMode })
  @IsOptional()
  @IsEnum(TemplatesMode)
  templatesMode?: TemplatesMode;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  gradeLockDaysAfterTermEnd?: number;

  @ApiPropertyOptional({ enum: ReportCardReleaseMode })
  @IsOptional()
  @IsEnum(ReportCardReleaseMode)
  reportCardReleaseMode?: ReportCardReleaseMode;

  @ApiPropertyOptional({ enum: ResultsReleaser, description: 'Who releases Primary results' })
  @IsOptional()
  @IsEnum(ResultsReleaser)
  primaryResultsReleaser?: ResultsReleaser;

  @ApiPropertyOptional({ enum: ResultsReleaser, description: 'Who releases Secondary results' })
  @IsOptional()
  @IsEnum(ResultsReleaser)
  secondaryResultsReleaser?: ResultsReleaser;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  minAttendancePercentForExam?: number;

  @ApiPropertyOptional({ description: 'Show class positions on report cards' })
  @IsOptional()
  @IsBoolean()
  showPositions?: boolean;

  @ApiPropertyOptional({ description: 'Principal comment by average: [{ min, comment }]' })
  @IsOptional()
  @IsArray()
  principalCommentBands?: { min: number; comment: string }[] | null;

  @ApiPropertyOptional()
  @IsOptional()
  templates?: unknown[];
}
