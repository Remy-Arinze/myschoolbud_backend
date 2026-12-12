import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

export class UpdateShowcaseDto {
  @ApiPropertyOptional({ description: 'Show this school on the public website' })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ description: 'Short quote in the school’s own words', maxLength: 280 })
  @IsOptional()
  @IsString()
  @MaxLength(280)
  quote?: string | null;

  @ApiPropertyOptional({ description: 'Who said it, e.g. "Mrs Funmi Adeyemi, Proprietor"', maxLength: 80 })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  quoteBy?: string | null;

  @ApiPropertyOptional({ description: 'Lower numbers show first' })
  @IsOptional()
  @IsInt()
  @Min(0)
  order?: number | null;
}
