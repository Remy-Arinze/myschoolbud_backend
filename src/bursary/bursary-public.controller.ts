import { Body, Controller, Get, Param, Post, Put, Query, Request, UseGuards } from '@nestjs/common';
import { countryCode } from '../subscriptions/pricing/country';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { ResponseDto } from '../common/dto/response.dto';
import { BursaryPaymentsService } from './bursary-payments.service';
import { PlatformFeeService } from './platform-fee.service';
import { FeeOnlineService } from './fee-online.service';
import { StopPayoutChangeDto, UpdatePlatformFeeDto } from './dto/bursary.dto';

/** Public receipt verification (QR on every receipt). Rate-limited; returns masked data only. */
@ApiTags('public')
@Controller('public/receipts')
export class ReceiptVerifyController {
  constructor(private readonly payments: BursaryPaymentsService) {}

  @Get('verify/:code')
  @Throttle({ standard: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Verify a receipt by its QR code' })
  async verify(@Param('code') code: string) {
    return ResponseDto.ok(await this.payments.verifyReceipt(code), 'Verification result');
  }
}

/** "This wasn't me": stop a waiting payout account change from the emailed link. No login needed. */
@ApiTags('public')
@Controller('public/payout-change')
export class PayoutChangeStopController {
  constructor(private readonly online: FeeOnlineService) {}

  @Post('stop')
  @Throttle({ standard: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Stop a waiting payout account change using the emailed token' })
  async stop(@Body() dto: StopPayoutChangeDto) {
    return ResponseDto.ok(await this.online.cancelAccountChangeByLink(dto.token), 'Done');
  }
}

/** Super admin: Schoolbud's processing fee (ADR-025). */
@ApiTags('super-admin')
@Controller('super-admin/platform-fees')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@ApiBearerAuth()
export class PlatformFeeController {
  constructor(private readonly fees: PlatformFeeService) {}

  @Get()
  async current(@Query('country') country?: string) {
    return ResponseDto.ok(await this.fees.current(countryCode(country || 'NG')), 'Platform fee');
  }

  @Put()
  async update(@Request() req: { user: { id: string } }, @Body() dto: UpdatePlatformFeeDto) {
    return ResponseDto.ok(await this.fees.update(req.user.id, dto.amountNaira, dto.reason, countryCode(dto.country || 'NG')), 'Platform fee updated');
  }
}
