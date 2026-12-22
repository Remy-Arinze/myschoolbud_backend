import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsIn, IsObject, IsOptional, IsString, IsTimeZone, Matches, MaxLength } from 'class-validator';

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class UpdateCommunicationsSettingsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(80, { message: 'The sender name can be at most 80 characters' })
  emailSenderName?: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsIn(['EMAIL', 'IN_APP', 'PUSH'], { each: true, message: 'Channels must be email, in-app or push' })
  enabledChannels?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  eventTriggers?: Record<string, boolean>;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(HH_MM, { message: 'Quiet hours start must be a time like 20:00' })
  quietHoursStart?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(HH_MM, { message: 'Quiet hours end must be a time like 07:00' })
  quietHoursEnd?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsTimeZone({ message: 'Choose a real time zone, like Africa/Lagos' })
  quietHoursTimezone?: string;
}
