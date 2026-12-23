import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsEnum, IsInt, IsObject, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { TransferPolicyMode } from '@prisma/client';

export class UpdateAdmissionsSettingsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  applicationsOpen?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  applicationDeadline?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  tacExpiryDays?: number;

  @ApiPropertyOptional({ enum: TransferPolicyMode })
  @IsOptional()
  @IsEnum(TransferPolicyMode)
  transferPolicy?: TransferPolicyMode;

  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  formFields?: unknown[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  documentRequirements?: unknown[];

  @ApiPropertyOptional({ description: 'Offer letter with {{placeholders}}; empty string goes back to the default' })
  @IsOptional()
  @IsString()
  @MaxLength(8000)
  offerLetterTemplate?: string | null;

  @ApiPropertyOptional({ description: 'Days a family has to accept an offer' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  offerValidDays?: number;

  @ApiPropertyOptional({ description: 'Naira a family pays online after applying (Pro, live payout account); null = none' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  applicationFee?: number | null;
}
