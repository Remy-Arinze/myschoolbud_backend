import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import { IsDateString, IsEmail, IsIn, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { SchoolDataAccessGuard } from '../../common/guards/school-data-access.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { UserWithContext } from '../../auth/types/user-with-context.type';
import { ResponseDto } from '../../common/dto/response.dto';
import { singleUpload } from '../../common/uploads/upload-limits';
import { IsNewPassword } from '../../auth/dto/password-constraints';
import { OwnershipService } from './ownership.service';
import { MAX_DOC_MB } from './verification-docs';

class InviteDto {
  @IsString() @MinLength(2) @MaxLength(100) firstName: string;
  @IsString() @MinLength(2) @MaxLength(100) lastName: string;
  @IsEmail() email: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
}

class RegisterDto {
  @IsNewPassword() password: string;
}

class UploadDto {
  @IsString() type: string;
}

class CheckDto {
  @IsIn(['CALL', 'VISIT']) method: 'CALL' | 'VISIT';
  @IsString() @MinLength(2) @MaxLength(120) who: string;
  @IsIn(['CONFIRMED', 'NOT_CONFIRMED', 'NO_ANSWER']) result: 'CONFIRMED' | 'NOT_CONFIRMED' | 'NO_ANSWER';
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

class RecheckDto {
  @ValidateIf((_, v) => v !== null) @IsDateString() recheckOn: string | null;
}

class NoteDto {
  @IsString() @MinLength(5) @MaxLength(1000) note: string;
}

const me = (u: UserWithContext) => ({ id: u.id, role: String(u.role) });

/** A school's Ownership page: who the proprietor is, inviting them, and the school's own review documents. */
@ApiTags('Ownership')
@Controller('schools/:schoolId/ownership')
@UseGuards(JwtAuthGuard, RolesGuard, SchoolDataAccessGuard)
@Roles(UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN)
@ApiBearerAuth()
export class SchoolOwnershipController {
  constructor(private readonly ownership: OwnershipService) {}

  @Get()
  @ApiOperation({ summary: 'The proprietor, any open claim, and the school’s review while unverified' })
  async get(@Param('schoolId') schoolId: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.forSchool(schoolId, me(user)));
  }

  @Post('invite')
  @Throttle({ standard: { ttl: 60_000, limit: 10 } })
  @ApiOperation({ summary: 'Invite the proprietor (principal only)' })
  async invite(@Param('schoolId') schoolId: string, @Body() dto: InviteDto, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.invite(schoolId, me(user), dto));
  }

  @Post('invite/resend')
  @Throttle({ standard: { ttl: 60_000, limit: 5 } })
  async resend(@Param('schoolId') schoolId: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.resendInvite(schoolId, me(user)));
  }

  @Delete('invite')
  async cancel(@Param('schoolId') schoolId: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.cancelInvite(schoolId, me(user)));
  }
}

/** The invited proprietor: open the invitation, make a login or accept with one, and see their claims. */
@ApiTags('Ownership')
@Controller('ownership')
export class OwnershipController {
  constructor(private readonly ownership: OwnershipService) {}

  @Get('invites/:token')
  @Throttle({ standard: { ttl: 60_000, limit: 30 } })
  @ApiOperation({ summary: 'What an invitation is for (public)' })
  async invitation(@Param('token') token: string) {
    return ResponseDto.ok(await this.ownership.invitation(token));
  }

  @Post('invites/:token/register')
  @Throttle({ standard: { ttl: 60_000, limit: 10 } })
  @ApiOperation({ summary: 'Make a login from the invitation (public)' })
  async register(@Param('token') token: string, @Body() dto: RegisterDto) {
    return ResponseDto.ok(await this.ownership.register(token, dto.password));
  }

  @Post('invites/:token/accept')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  async accept(@Param('token') token: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.accept(token, me(user)));
  }

  @Get('mine')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  async mine(@CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.mine(me(user)));
  }
}

/** Documents on a review, from whichever side may see them. Files are private and stream from here only. */
@ApiTags('Ownership')
@Controller('verifications')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class VerificationController {
  constructor(private readonly ownership: OwnershipService) {}

  @Get(':id')
  async get(@Param('id') id: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.presentReview(id, me(user)));
  }

  @Post(':id/documents')
  @Throttle({ standard: { ttl: 60_000, limit: 20 } })
  @UseInterceptors(FileInterceptor('file', singleUpload(MAX_DOC_MB)))
  async upload(@Param('id') id: string, @Body() dto: UploadDto, @UploadedFile() file: Express.Multer.File, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.upload(id, me(user), dto.type, file));
  }

  @Delete(':id/documents/:docId')
  async remove(@Param('id') id: string, @Param('docId') docId: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.removeDocument(id, docId, me(user)));
  }

  @Get(':id/documents/:docId/file')
  async file(@Param('id') id: string, @Param('docId') docId: string, @CurrentUser() user: UserWithContext, @Res() res: Response) {
    const doc = await this.ownership.file(id, docId, me(user));
    res.set({
      'Content-Type': doc.mimeType,
      'Content-Length': String(doc.size),
      'Content-Disposition': `inline; filename="${doc.fileName.replace(/"/g, '')}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    });
    res.end(Buffer.from(doc.data));
  }

  @Post(':id/submit')
  async submit(@Param('id') id: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.submit(id, me(user)));
  }
}

/** Schoolbud's review queue: new schools and ownership claims, checked by hand. */
@ApiTags('Ownership')
@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@ApiBearerAuth()
export class VerificationAdminController {
  constructor(private readonly ownership: OwnershipService) {}

  @Get('verifications')
  async queue(@Query('status') status?: string) {
    return ResponseDto.ok(await this.ownership.queue(status));
  }

  @Get('verifications/:id')
  async detail(@Param('id') id: string) {
    return ResponseDto.ok(await this.ownership.detail(id));
  }

  @Post('verifications/:id/checks')
  async check(@Param('id') id: string, @Body() dto: CheckDto, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.addCheck(id, me(user), dto));
  }

  @Patch('verifications/:id/documents/:docId')
  async recheck(@Param('id') id: string, @Param('docId') docId: string, @Body() dto: RecheckDto) {
    return ResponseDto.ok(await this.ownership.setRecheck(id, docId, dto.recheckOn));
  }

  @Post('verifications/:id/approve')
  async approve(@Param('id') id: string, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.approve(id, me(user)));
  }

  @Post('verifications/:id/send-back')
  async sendBack(@Param('id') id: string, @Body() dto: NoteDto, @CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.ownership.sendBack(id, me(user), dto.note));
  }

  @Post('ownerships/:id/close')
  async close(@Param('id') id: string, @Body() dto: NoteDto) {
    return ResponseDto.ok(await this.ownership.closeClaim(id, dto.note));
  }

  @Post('ownerships/:id/light-check')
  async lightCheck(@Param('id') id: string) {
    return ResponseDto.ok(await this.ownership.clearLightCheck(id));
  }
}
