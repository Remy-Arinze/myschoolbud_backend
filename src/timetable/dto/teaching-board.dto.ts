import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';

export class TeachingChangeDto {
  @ApiProperty() @IsString() classArmId: string;
  @ApiProperty() @IsString() subjectId: string;
  @ApiProperty({ nullable: true, description: 'null takes the teacher off that class' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  teacherId: string | null;

  @ApiProperty({ required: false, enum: ['MANUAL', 'AUTO'], description: 'AUTO when the system proposed it' })
  @IsOptional()
  @IsIn(['MANUAL', 'AUTO'])
  origin?: 'MANUAL' | 'AUTO';
}

/** A teacher's own range and accepted overload; null clears back to the school default. */
export class TeacherLoadSettingsDto {
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsInt() @Min(1) @Max(60)
  maxPeriodsPerWeek?: number | null;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsInt() @Min(0) @Max(60)
  minPeriodsPerWeek?: number | null;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(200)
  loadNote?: string | null;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsInt() @Min(1) @Max(80)
  overloadApprovedUpTo?: number | null;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(200)
  overloadReason?: string | null;
}

export class ClassTeacherChangeDto {
  @ApiProperty() @IsString() classArmId: string;
  @ApiProperty({ nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() teacherId: string | null;
}

export class ApplyTeachingChangesDto {
  @ApiProperty({ enum: ['PRIMARY', 'SECONDARY'] }) @IsIn(['PRIMARY', 'SECONDARY']) schoolType: 'PRIMARY' | 'SECONDARY';

  @ApiProperty({ type: [TeachingChangeDto] })
  @IsArray()
  @ArrayMaxSize(3000)
  @ValidateNested({ each: true })
  @Type(() => TeachingChangeDto)
  changes: TeachingChangeDto[];

  @ApiProperty({ type: [ClassTeacherChangeDto], required: false, description: 'Class teachers (primary schools)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ClassTeacherChangeDto)
  classTeachers?: ClassTeacherChangeDto[];
}
