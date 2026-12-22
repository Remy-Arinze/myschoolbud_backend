import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

/** Minutes of no activity before staff are signed out; 0 = never. */
export const SESSION_TIMEOUT_CHOICES = [0, 15, 30, 60, 120, 240, 480, 720, 1440];

export class UpdateSecuritySettingsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(SESSION_TIMEOUT_CHOICES, { message: 'Choose one of the sign-out times in the list' })
  sessionTimeoutMinutes?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(8, { message: 'Passwords must be at least 8 characters' })
  @Max(64, { message: 'The minimum password length can be at most 64' })
  passwordMinLength?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  passwordRequireSpecialChar?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  passwordResetDays?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(30)
  auditLogRetentionDays?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  alumniDataRetentionYears?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  studentPhotoConsentRequired?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  sensitiveChangesRequireEmailVerification?: boolean;
}
