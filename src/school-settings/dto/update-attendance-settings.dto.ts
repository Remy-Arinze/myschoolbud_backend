import { ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayContains, IsArray, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, Min } from 'class-validator';

export const ATTENDANCE_STATUSES = ['PRESENT', 'ABSENT', 'LATE', 'EXCUSED', 'SICK'];
export const NOTIFY_CHANNELS = ['EMAIL', 'IN_APP', 'PUSH'];

export class UpdateAttendanceSettingsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0, { message: 'The marking window can’t be negative' })
  @Max(168, { message: 'The marking window can be at most 168 hours (a week)' })
  markingWindowHours?: number;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsIn(ATTENDANCE_STATUSES, { each: true, message: 'Attendance statuses must be Present, Absent, Late, Excused or Sick' })
  @ArrayContains(['PRESENT', 'ABSENT'], { message: 'Present and Absent must stay on' })
  statusOptions?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'Minimum attendance must be between 0 and 100%' })
  @Max(100, { message: 'Minimum attendance must be between 0 and 100%' })
  minAttendancePercent?: number;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsIn(NOTIFY_CHANNELS, { each: true, message: 'Channels must be email, in-app or push' })
  absenceNotifyChannels?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  editRoles?: string[];
}
