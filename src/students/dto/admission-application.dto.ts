import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsOptional, IsString, IsDateString, Matches, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';

/** Empty form fields arrive as "": treat them as not given, so optional email/date checks don't fail */
const Blank = () => Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value));

/** Letters in any script, spaces, hyphens and apostrophes. No digits, dots or slashes, so nothing becomes a link in an email. */
const PERSON_NAME = /^[\p{L}\p{M}][\p{L}\p{M}'’\- ]*$/u;

export class SubmitAdmissionApplicationDto {
  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  @MaxLength(60)
  @Matches(PERSON_NAME, { message: 'Names can only use letters, spaces, hyphens and apostrophes.' })
  firstName: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  @Matches(PERSON_NAME, { message: 'Names can only use letters, spaces, hyphens and apostrophes.' })
  middleName?: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  @MaxLength(60)
  @Matches(PERSON_NAME, { message: 'Names can only use letters, spaces, hyphens and apostrophes.' })
  lastName: string;

  @ApiPropertyOptional({ description: "The child's own email. Optional: without it the parent's email is the contact" })
  @Blank()
  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  email?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @ApiPropertyOptional()
  @Blank()
  @IsOptional()
  @IsDateString()
  @MaxLength(30)
  dateOfBirth?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(20)
  gender?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  address?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  nationality?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  state?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  classLevel?: string;



  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Matches(PERSON_NAME, { message: 'Names can only use letters, spaces, hyphens and apostrophes.' })
  parentName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(30)
  parentPhone?: string;

  @ApiPropertyOptional()
  @Blank()
  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  parentEmail?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(30)
  parentRelationship?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(10)
  bloodGroup?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  allergies?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  medications?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Matches(PERSON_NAME, { message: 'Names can only use letters, spaces, hyphens and apostrophes.' })
  emergencyContact?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(30)
  emergencyContactPhone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  medicalNotes?: string;

  /** Hidden from people; a bot that fills it is turned away. */
  @ApiPropertyOptional({ description: 'Leave empty' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  website?: string;
}

export class ApproveAdmissionApplicationDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  classLevel?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  classArmId?: string;

  @ApiPropertyOptional({ description: 'Only used without a class arm; an arm sets its own year' })
  @IsOptional()
  @IsString()
  academicYear?: string;
}

export class RejectAdmissionApplicationDto {
  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  @MaxLength(500)
  reason: string;
}
