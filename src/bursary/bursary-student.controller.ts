import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { ResponseDto } from '../common/dto/response.dto';
import { BursaryService } from './bursary.service';
import { BursaryPaymentsService } from './bursary-payments.service';
import { InvoicesService } from './invoices.service';
import { StartOnlinePaymentDto, SubmitProofDto } from './dto/bursary.dto';
import { FeeOnlineService } from './fee-online.service';

/** Student-facing fees. Parent access is ON ICE (ADR-025) — do not add parent routes here. */
@ApiTags('students')
@Controller('students/me/fees')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('JWT-auth')
@Throttle({ standard: {} })
export class BursaryStudentController {
  constructor(
    private readonly bursary: BursaryService,
    private readonly payments: BursaryPaymentsService,
    private readonly invoices: InvoicesService,
    private readonly online: FeeOnlineService,
  ) {}

  private async context(user: UserWithContext) {
    if (user.role !== 'STUDENT') throw new ForbiddenException('Only students can view their fees here.');
    if (!user.currentSchoolId) throw new BadRequestException('No current school context.');
    const studentId = await this.bursary.studentIdForUser(user.id);
    return { schoolId: user.currentSchoolId, studentId };
  }

  @Get()
  @ApiOperation({ summary: 'My fees: balance, invoices, payments, receipts, clearance' })
  async myFees(@CurrentUser() user: UserWithContext) {
    const { schoolId, studentId } = await this.context(user);
    const fees = await this.bursary.myFees(schoolId, studentId);
    if (!fees.visible) return ResponseDto.ok(fees, 'Fees');
    const enabled = await this.online.isEnabled(schoolId);
    const onlineFeeRule = enabled ? await this.online.feeRule(schoolId) : null;
    return ResponseDto.ok({ ...fees, onlinePaymentsEnabled: enabled, onlineFeeRule }, 'Fees');
  }

  @Post('pay')
  @Throttle({ standard: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Start a Paystack payment toward my fees; returns the checkout link' })
  async pay(@CurrentUser() user: UserWithContext, @Body() dto: StartOnlinePaymentDto) {
    const { schoolId, studentId } = await this.context(user);
    await this.bursary.assertFeesVisible(schoolId);
    return ResponseDto.ok(await this.online.checkout(schoolId, studentId, user.id, dto), 'Checkout ready');
  }

  @Post('pay/:reference/verify')
  @ApiOperation({ summary: 'After returning from Paystack: confirm my payment if it went through' })
  async verifyPay(@CurrentUser() user: UserWithContext, @Param('reference') reference: string) {
    const { schoolId, studentId } = await this.context(user);
    return ResponseDto.ok(await this.online.verifyForStudent(schoolId, studentId, reference), 'Payment status');
  }

  @Get('receipts/:id')
  async receipt(@CurrentUser() user: UserWithContext, @Param('id') id: string) {
    const { schoolId, studentId } = await this.context(user);
    await this.bursary.assertFeesVisible(schoolId);
    return ResponseDto.ok(await this.payments.receipt(schoolId, id, studentId), 'Receipt');
  }

  @Post('invoices/:id/lines/:lineId/accept')
  async acceptOptional(@CurrentUser() user: UserWithContext, @Param('id') id: string, @Param('lineId') lineId: string) {
    const { schoolId, studentId } = await this.context(user);
    await this.bursary.assertFeesVisible(schoolId);
    await this.invoices.setLineAccepted(schoolId, user.id, id, lineId, true, studentId);
    return ResponseDto.ok(await this.bursary.myFees(schoolId, studentId), 'Added to your invoice');
  }

  @Post('invoices/:id/lines/:lineId/decline')
  async declineOptional(@CurrentUser() user: UserWithContext, @Param('id') id: string, @Param('lineId') lineId: string) {
    const { schoolId, studentId } = await this.context(user);
    await this.bursary.assertFeesVisible(schoolId);
    await this.invoices.setLineAccepted(schoolId, user.id, id, lineId, false, studentId);
    return ResponseDto.ok(await this.bursary.myFees(schoolId, studentId), 'Removed from your invoice');
  }

  @Post('proof')
  @Throttle({ standard: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload proof of a bank transfer / Remita / POS payment for the bursar to confirm' })
  async submitProof(
    @CurrentUser() user: UserWithContext,
    @Body() dto: SubmitProofDto,
    @UploadedFile() file: Express.Multer.File,
  ) {
    const { schoolId, studentId } = await this.context(user);
    await this.bursary.assertFeesVisible(schoolId);
    return ResponseDto.ok(
      await this.payments.submitProof(schoolId, user.id, studentId, dto, file),
      'Sent to the bursary for confirmation',
    );
  }
}
