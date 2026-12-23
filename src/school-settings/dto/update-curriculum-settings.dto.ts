import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsEnum, IsInt, IsObject, IsOptional, IsString, Max, Min, ValidateBy } from 'class-validator';
import { CurriculumSourceMode, SchemeApprovalMode } from '@prisma/client';

export class UpdateCurriculumSettingsDto {
  @ApiPropertyOptional({ enum: CurriculumSourceMode })
  @IsOptional()
  @IsEnum(CurriculumSourceMode)
  curriculumSource?: CurriculumSourceMode;

  @ApiPropertyOptional({ enum: SchemeApprovalMode, description: 'NONE: publish straight away · CHANGES: unchanged copies publish, edits wait · ALL: everything waits' })
  @IsOptional()
  @IsEnum(SchemeApprovalMode)
  schemeApprovalMode?: SchemeApprovalMode;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  schemeApproverRoles?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0, { message: 'A teacher’s AI credit limit can’t be negative' })
  @Max(10_000_000)
  aiCreditLimitPerTeacher?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  aiCreditLimitPerDepartment?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  departmentCreditOverrides?: Record<string, number>;

  @ApiPropertyOptional({ description: 'AI credits one student may use per term; null = no limit, 0 = AI off for students' })
  @IsOptional()
  @IsInt()
  @Min(0, { message: 'A student’s AI credit limit can’t be negative' })
  @Max(10_000_000)
  aiCreditLimitPerStudent?: number | null;

  @ApiPropertyOptional({ description: 'Students together may use at most this percent of the school credits per term; null = no cap' })
  @IsOptional()
  @IsInt()
  @Min(1, { message: 'The students’ share must be between 1% and 100%' })
  @Max(100, { message: 'The students’ share must be between 1% and 100%' })
  aiCreditStudentSharePercent?: number | null;

  @ApiPropertyOptional({ description: '{ [userId]: credits per term, or null for no limit }' })
  @IsOptional()
  @ValidateBy({
    name: 'personalLimits',
    validator: {
      validate: (v: unknown) =>
        !!v &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        Object.keys(v).length <= 5000 &&
        Object.entries(v as Record<string, unknown>).every(
          ([k, n]) => k.length > 0 && k.length <= 64 && (n === null || (Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 10_000_000)),
        ),
      defaultMessage: () => 'Each person’s AI credit limit must be a whole number of credits, or no limit',
    },
  })
  aiCreditPersonalLimits?: Record<string, number | null>;
}
