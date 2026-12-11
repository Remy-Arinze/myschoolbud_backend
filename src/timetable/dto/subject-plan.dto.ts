import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { PLAN_KINDS } from '../subject-plan.service';

export class PlanChangeDto {
  @ApiProperty() @IsString() classLevelId: string;
  @ApiProperty() @IsString() subjectId: string;
  @ApiPropertyOptional({ enum: PLAN_KINDS }) @IsOptional() @IsIn(PLAN_KINDS as unknown as string[]) kind?: (typeof PLAN_KINDS)[number];
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(20) periods?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(10) doubles?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() remove?: boolean;
}

export class ApplyPlanChangesDto {
  @ApiProperty({ type: [PlanChangeDto] })
  @IsArray()
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => PlanChangeDto)
  changes: PlanChangeDto[];
}

export class StartPlanFromTemplateDto {
  @ApiProperty({ enum: ['PRIMARY', 'SECONDARY'] }) @IsIn(['PRIMARY', 'SECONDARY']) schoolType: 'PRIMARY' | 'SECONDARY';
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @IsString({ each: true }) classLevelIds?: string[];
}

export class TrackInputDto {
  @ApiProperty({ description: 'Existing id, or "new:<anything>" for a track created in this save' }) @IsString() id: string;
  @ApiProperty() @IsString() name: string;
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) subjectIds: string[];
}

export class ArmTrackDto {
  @ApiProperty() @IsString() armId: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() trackId: string | null;
}

export class SaveTracksDto {
  @ApiProperty({ type: [TrackInputDto] })
  @IsArray() @ArrayMaxSize(12) @ValidateNested({ each: true }) @Type(() => TrackInputDto)
  tracks: TrackInputDto[];
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @IsString({ each: true }) removeIds?: string[];
  @ApiPropertyOptional({ type: [ArmTrackDto] })
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => ArmTrackDto)
  arms?: ArmTrackDto[];
}

export class StudentChoiceDto {
  @ApiProperty() @IsString() studentId: string;
  @ApiPropertyOptional({ type: [String], nullable: true, description: 'null = follow the arm track' })
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true })
  subjectIds: string[] | null;
}

export class SaveStudentChoicesDto {
  @ApiProperty({ type: [StudentChoiceDto] })
  @IsArray() @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => StudentChoiceDto)
  items: StudentChoiceDto[];
}

export class BlockOptionDto {
  @ApiProperty() @IsString() subjectId: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() teacherId?: string | null;
}

export class OptionBlockDto {
  @ApiProperty({ description: 'Existing id, or any new:… id for a new block' }) @IsString() id: string;
  @ApiProperty() @IsString() @MaxLength(60) name: string;
  @ApiProperty() @IsInt() @Min(1) @Max(10) periods: number;
  @ApiProperty({ type: [BlockOptionDto] })
  @IsArray() @ArrayMaxSize(12) @ValidateNested({ each: true }) @Type(() => BlockOptionDto)
  options: BlockOptionDto[];
}

export class SaveOptionBlocksDto {
  @ApiProperty() @IsString() classLevelId: string;
  @ApiProperty({ type: [OptionBlockDto] })
  @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => OptionBlockDto)
  blocks: OptionBlockDto[];
}
