import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsString, IsUrl, MaxLength, Min } from 'class-validator';

export type ResourceKind = 'FILE' | 'LINK' | 'VIDEO';

export class ClassResourceDto {
  @ApiProperty() id: string;
  @ApiProperty({ enum: ['FILE', 'LINK', 'VIDEO'] }) kind: ResourceKind;
  @ApiProperty() name: string;
  @ApiProperty() fileType: string;
  @ApiPropertyOptional() fileSize: number | null;
  @ApiPropertyOptional() mimeType: string | null;
  @ApiPropertyOptional() description: string | null;
  /** A link's web address. For videos, the YouTube page (files never expose their storage address). */
  @ApiPropertyOptional() url: string | null;
  @ApiPropertyOptional() videoId: string | null;
  @ApiPropertyOptional() startSeconds: number | null;
  @ApiPropertyOptional() endSeconds: number | null;
  @ApiPropertyOptional() subjectId: string | null;
  @ApiPropertyOptional() subjectName: string | null;
  @ApiPropertyOptional() topic: string | null;
  /** Shared with every arm of the level (and kept for next year), not only this arm */
  @ApiProperty() wholeLevel: boolean;
  @ApiPropertyOptional() classLevelName: string | null;
  @ApiPropertyOptional() classId: string | null;
  @ApiPropertyOptional() classArmId: string | null;
  @ApiProperty() uploadedBy: string;
  @ApiPropertyOptional() uploadedByName?: string;
  /** The person asking may remove it (an admin, or the teacher who added it) */
  @ApiProperty() canDelete: boolean;
  @ApiProperty() createdAt: Date;
  @ApiProperty() updatedAt: Date;
}

const toBool = ({ value }: { value: unknown }) => value === true || value === 'true' || value === '1';
const trimOrUndefined = ({ value }: { value: unknown }) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** Sent with a file upload (multipart fields arrive as strings) */
export class CreateClassResourceDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) @Transform(trimOrUndefined)
  description?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @Transform(trimOrUndefined)
  subjectId?: string;

  @ApiPropertyOptional({ description: 'Topic or week, e.g. "Photosynthesis" or "Week 3"' })
  @IsOptional() @IsString() @MaxLength(120) @Transform(trimOrUndefined)
  topic?: string;

  @ApiPropertyOptional({ description: 'Share with every arm of this level, and keep it for next year' })
  @IsOptional() @IsBoolean() @Transform(toBool)
  wholeLevel?: boolean;
}

/** A web link or a YouTube video */
export class CreateClassLinkDto extends CreateClassResourceDto {
  @ApiProperty() @IsUrl({ protocols: ['http', 'https'], require_protocol: true }, { message: 'Enter a full web address starting with https://' })
  @MaxLength(2000)
  url: string;

  @ApiPropertyOptional({ description: 'Title; we use the web address when it is empty' })
  @IsOptional() @IsString() @MaxLength(200) @Transform(trimOrUndefined)
  title?: string;

  @ApiPropertyOptional({ description: 'Video only: start here (seconds)' })
  @IsOptional() @IsInt() @Min(0)
  startSeconds?: number;

  @ApiPropertyOptional({ description: 'Video only: stop here (seconds)' })
  @IsOptional() @IsInt() @Min(1)
  endSeconds?: number;
}
