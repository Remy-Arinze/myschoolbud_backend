import { IsArray, IsBoolean, IsEnum, IsIn, IsNotEmpty, IsOptional, IsString, Matches, ValidateNested, ArrayMaxSize, ArrayMinSize } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export class CopyTermTimetablesDto {
  @ApiProperty() @IsString() @IsNotEmpty() fromTermId: string;
  @ApiProperty() @IsString() @IsNotEmpty() toTermId: string;
  @ApiPropertyOptional() @IsString() @IsOptional() schoolType?: string;
  @ApiPropertyOptional({ description: 'Replace classes that already have a timetable in the target term' })
  @IsBoolean() @IsOptional() overwrite?: boolean;
}

export class SchoolDayPeriodDto {
  @IsString() @Matches(TIME) startTime: string;
  @IsString() @Matches(TIME) endTime: string;
  @IsIn(['LESSON', 'BREAK', 'LUNCH', 'ASSEMBLY']) type: string;
  @IsString() @IsOptional() label?: string;
  /** Days this period runs; left out = every working day (e.g. Friday ends early, so late periods skip it). */
  @IsOptional() @IsArray() @ArrayMaxSize(7)
  @IsIn(['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'], { each: true })
  days?: string[];
}

export class RetimeTermDto {
  @ApiProperty() @IsString() @IsNotEmpty() termId: string;
  @ApiProperty() @IsString() @IsNotEmpty() schoolType: string;
  @ApiProperty({ type: [SchoolDayPeriodDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => SchoolDayPeriodDto)
  periods: SchoolDayPeriodDto[];
}

export class CurateTargetDto {
  @IsString() @IsOptional() classId?: string;
  @IsString() @IsOptional() classArmId?: string;
}

export class CurateApplyAllDto {
  @ApiProperty() @IsString() @IsNotEmpty() termId: string;
  @ApiPropertyOptional({ enum: ['FILL_EMPTY', 'REPLACE'], default: 'FILL_EMPTY' })
  @IsEnum(['FILL_EMPTY', 'REPLACE']) @IsOptional() mode?: 'FILL_EMPTY' | 'REPLACE';
  @ApiProperty({ type: [CurateTargetDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(80) @ValidateNested({ each: true }) @Type(() => CurateTargetDto)
  targets: CurateTargetDto[];
}
