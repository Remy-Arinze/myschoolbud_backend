import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

const PHONE = /^\+?[0-9][0-9 ()-]{6,19}$/;

export class AddStudentGuardianDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(80) firstName!: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(80) lastName!: string;
  @ApiProperty({ example: '0803 123 4567' })
  @IsString()
  @Matches(PHONE, { message: 'Enter a phone number, like 0803 123 4567 or +234 803 123 4567.' })
  phone!: string;
  @ApiPropertyOptional() @IsOptional() @IsEmail({}, { message: 'Enter a valid email address.' }) @MaxLength(160) email?: string;
  @ApiProperty({ example: 'Mother' }) @IsString() @MinLength(1) @MaxLength(40) relationship!: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isPrimary?: boolean;
}

export class UpdateStudentGuardianDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(80) firstName?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(80) lastName?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Matches(PHONE, { message: 'Enter a phone number, like 0803 123 4567 or +234 803 123 4567.' })
  phone?: string;
  /** Empty string clears the email */
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(160) email?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(40) relationship?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isPrimary?: boolean;
}
