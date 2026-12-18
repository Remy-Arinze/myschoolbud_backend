import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsEnum, IsInt, IsNumber, IsObject, IsOptional, Min } from 'class-validator';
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
  passMark?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  defaultCaWeight?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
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
