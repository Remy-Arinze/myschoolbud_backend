import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsIn, IsOptional } from 'class-validator';

export class UpdateFinanceSettingsDto {
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsIn(['PAYSTACK', 'BANK_TRANSFER', 'REMITA', 'CASH', 'POS', 'OTHER'], { each: true, message: 'Payment methods must be chosen from the list' })
  paymentMethods?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  feeVisibleToStudents?: boolean;
}
