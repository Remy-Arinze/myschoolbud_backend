import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  FeeFrequency,
  FeeKind,
  FeePocketStatus,
  FeeRecurrence,
  FeeTargetScope,
  InvoiceAdjustmentType,
  PaymentChannel,
  PlatformFeeBearer,
  TransferClearanceMode,
} from '@prisma/client';

// ---------- Fee items (catalogue) ----------

export class CreateFeeItemDto {
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(80) name: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300) description?: string;
  @ApiPropertyOptional({ enum: FeeKind }) @IsOptional() @IsEnum(FeeKind) kind?: FeeKind;
  @ApiPropertyOptional({ enum: FeeFrequency }) @IsOptional() @IsEnum(FeeFrequency) frequency?: FeeFrequency;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() clearanceRelevant?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40) glCode?: string;
}

export class UpdateFeeItemDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(2) @MaxLength(80) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300) description?: string;
  @ApiPropertyOptional({ enum: FeeKind }) @IsOptional() @IsEnum(FeeKind) kind?: FeeKind;
  @ApiPropertyOptional({ enum: FeeFrequency }) @IsOptional() @IsEnum(FeeFrequency) frequency?: FeeFrequency;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() clearanceRelevant?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40) glCode?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}

// ---------- Fee structures ----------

export class FeeStructureLineDto {
  /** An existing fee item. Either this or `itemName`. */
  @ApiPropertyOptional() @IsOptional() @IsString() categoryId?: string;
  /** Templates name items instead: matched case-insensitively against the catalogue, created if missing. */
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(2) @MaxLength(80) itemName?: string;
  @ApiProperty() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @IsPositive() @Max(100_000_000) amount: number;
  @ApiProperty() @IsDateString() dueDate: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isOptional?: boolean;
}

export class FeeStructureTargetDto {
  @ApiProperty({ enum: FeeTargetScope }) @IsEnum(FeeTargetScope) scope: FeeTargetScope;
  @ApiPropertyOptional() @IsOptional() @IsString() scopeId?: string;
}

export class UpsertFeeStructureDto {
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(120) name: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() academicSessionId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() termId?: string;

  @ApiProperty({ type: [FeeStructureLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => FeeStructureLineDto)
  lines: FeeStructureLineDto[];

  @ApiProperty({ type: [FeeStructureTargetDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => FeeStructureTargetDto)
  targets: FeeStructureTargetDto[];
}

// ---------- Fee plans (standing fees) ----------

export class PocketLineDto {
  @ApiPropertyOptional() @IsOptional() @IsString() categoryId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(2) @MaxLength(80) itemName?: string;
  /** Default amount: everyone not covered by `rates`. 0 = only the classes in `rates` pay this item. */
  @ApiProperty() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100_000_000) amount: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isOptional?: boolean;
  /** Per-class price: { classLevelId: amount }. */
  @ApiPropertyOptional({ type: Object }) @IsOptional() @IsObject() rates?: Record<string, number>;
}

export class UpsertPocketDto {
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(120) name: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40) template?: string;
  @ApiProperty({ enum: FeeRecurrence }) @IsEnum(FeeRecurrence) recurrence: FeeRecurrence;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() autoBill?: boolean;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(180) dueOffsetDays?: number;
  /** One-off pockets: the due date. */
  @ApiPropertyOptional() @IsOptional() @IsDateString() dueDate?: string;

  @ApiProperty({ type: [FeeStructureTargetDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => FeeStructureTargetDto)
  targets: FeeStructureTargetDto[];

  @ApiProperty({ type: [PocketLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PocketLineDto)
  lines: PocketLineDto[];
}

export class CreatePocketDto extends UpsertPocketDto {
  /** Bill the current term/session straight away (default true). */
  @ApiPropertyOptional() @IsOptional() @IsBoolean() startNow?: boolean;
}

/** Save a fee plan edit: when its new prices start, and what happens to bills already sent. */
export class PriceChangeDto extends UpsertPocketDto {
  @ApiPropertyOptional({ enum: ['NEXT_BILL', 'NEXT_SESSION', 'NOW'], default: 'NEXT_BILL' })
  @IsOptional()
  @IsIn(['NEXT_BILL', 'NEXT_SESSION', 'NOW'])
  effective?: 'NEXT_BILL' | 'NEXT_SESSION' | 'NOW';
  /** NOW: also charge students who have already paid in full. */
  @ApiPropertyOptional() @IsOptional() @IsBoolean() includePaid?: boolean;
  /** Tell students (and guardians, by email) what changes for them. */
  @ApiPropertyOptional() @IsOptional() @IsBoolean() notify?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) reason?: string;
}

export class ReviewPlanDto {
  @ApiProperty() @IsString() id: string;
  @ApiProperty({ type: [PocketLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PocketLineDto)
  lines: PocketLineDto[];
}

/** The yearly price review: new prices for many plans at once, from next session. */
export class PriceReviewDto {
  @ApiProperty({ type: [ReviewPlanDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReviewPlanDto)
  plans: ReviewPlanDto[];
  @ApiPropertyOptional() @IsOptional() @IsBoolean() notify?: boolean;
}

export class PocketStatusDto {
  @ApiProperty({ enum: FeePocketStatus }) @IsEnum(FeePocketStatus) status: FeePocketStatus;
}

export class PocketRosterQueryDto {
  @IsOptional() @IsString() cycleId?: string;
  @IsOptional() @IsIn(['ALL', 'PAID', 'PARTIAL', 'UNPAID', 'OVERDUE']) status?: 'ALL' | 'PAID' | 'PARTIAL' | 'UNPAID' | 'OVERDUE';
  @IsOptional() @IsString() classLevelId?: string;
  @IsOptional() @IsString() @MaxLength(80) q?: string;
  @IsOptional() @IsIn(['status', 'paid', 'name', 'balance']) sort?: 'status' | 'paid' | 'name' | 'balance';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(5000) pageSize?: number;
}

/** Live "who will be billed" count while a fee is still being set up (nothing saved yet). */
export class DraftAudienceDto {
  @ApiPropertyOptional() @IsOptional() @IsString() academicSessionId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() termId?: string;

  @ApiProperty({ type: [FeeStructureTargetDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FeeStructureTargetDto)
  targets: FeeStructureTargetDto[];
}

// ---------- Invoices & adjustments ----------

export class ListInvoicesQueryDto {
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsString() q?: string;
  @IsOptional() @IsString() structureId?: string;
  @IsOptional() @IsString() classLevelId?: string;
  @IsOptional() @IsIn(['true', 'false']) overdue?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
}

export class CreateAdjustmentDto {
  @ApiProperty({ enum: InvoiceAdjustmentType }) @IsEnum(InvoiceAdjustmentType) type: InvoiceAdjustmentType;
  @ApiProperty() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @IsPositive() amount: number;
  @ApiProperty() @IsString() @MinLength(3) @MaxLength(500) reason: string;
}

export class ReasonDto {
  @ApiProperty() @IsString() @MinLength(3) @MaxLength(500) reason: string;
}

// ---------- Payments ----------

export class RecordPaymentDto {
  @ApiProperty() @IsString() studentId: string;
  @ApiProperty() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @IsPositive() @Max(100_000_000) amount: number;
  @ApiProperty({ enum: PaymentChannel }) @IsEnum(PaymentChannel) channel: PaymentChannel;
  @ApiProperty() @IsDateString() paidAt: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) reference?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) payerName?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300) narration?: string;
  /** Pay this invoice first; anything left over goes to the oldest open invoices. */
  @ApiPropertyOptional() @IsOptional() @IsString() invoiceId?: string;
}

export class ListPaymentsQueryDto {
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsString() channel?: string;
  @IsOptional() @IsString() q?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
}

/** Student-submitted proof (multipart fields arrive as strings). */
export class SubmitProofDto {
  @ApiProperty() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @IsPositive() @Max(100_000_000) amount: number;
  @ApiProperty({ enum: ['BANK_TRANSFER', 'REMITA', 'POS', 'OTHER'] })
  @IsIn(['BANK_TRANSFER', 'REMITA', 'POS', 'OTHER'])
  channel: PaymentChannel;
  @ApiProperty() @IsDateString() paidAt: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) reference?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300) narration?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() invoiceId?: string;
}

// ---------- Settings ----------

export class UpdateBursarySettingsDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() feeVisibleToStudents?: boolean;
  @ApiPropertyOptional({ enum: TransferClearanceMode })
  @IsOptional()
  @IsEnum(TransferClearanceMode)
  transferClearanceMode?: TransferClearanceMode;
  @ApiPropertyOptional({ enum: PlatformFeeBearer }) @IsOptional() @IsEnum(PlatformFeeBearer) platformFeeBearer?: PlatformFeeBearer;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300) receiptFooter?: string;
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @IsString({ each: true }) paymentMethods?: string[];
  @ApiPropertyOptional() @IsOptional() @IsBoolean() remindersEnabled?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() emailFeeNotices?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() emailGuardians?: boolean;
  @ApiPropertyOptional({ description: 'Payment proofs need two different people to confirm them' })
  @IsOptional()
  @IsBoolean()
  proofTwoPersonCheck?: boolean;
  @ApiPropertyOptional({ description: 'Only proofs of at least this amount need the second person; null = every proof' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  proofTwoPersonMinAmount?: number | null;
}

// ---------- Fee reminders ----------

export class UpsertFeeReminderDto {
  @ApiPropertyOptional({ description: 'Only bills from this fee plan; null/omitted = every bill' })
  @IsOptional()
  @IsString()
  pocketId?: string | null;
  @ApiProperty({ description: 'Days from the due date: negative = before, 0 = on the day, positive = after' })
  @Type(() => Number)
  @IsInt()
  @Min(-30)
  @Max(90)
  offsetDays!: number;
  @ApiPropertyOptional({ description: 'After-due rules: repeat every N days' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(3)
  @Max(60)
  repeatEveryDays?: number | null;
  @ApiPropertyOptional({ description: 'Stop repeating this many days after the due date' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(180)
  repeatUntilDays?: number | null;
  @ApiPropertyOptional({ description: 'Own words. Placeholders: {student} {amount} {due} {fee} {school}' })
  @IsOptional()
  @IsString()
  @MaxLength(600)
  message?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}

export class UpdateFeeReminderDto extends PartialType(UpsertFeeReminderDto) {}

export class PreviewReminderDto {
  @ApiProperty() @Type(() => Number) @IsInt() @Min(-30) @Max(180) offsetDays!: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(600) message?: string | null;
}

export class RemindPocketDto {
  @ApiPropertyOptional({ enum: ['OWING', 'OVERDUE', 'UNPAID', 'PARTIAL'], description: 'Who to remind (default: everyone who owes)' })
  @IsOptional()
  @IsIn(['OWING', 'OVERDUE', 'UNPAID', 'PARTIAL'])
  who?: 'OWING' | 'OVERDUE' | 'UNPAID' | 'PARTIAL';
  @ApiPropertyOptional({ description: 'Own words. Placeholders: {student} {amount} {due} {fee} {school}' })
  @IsOptional()
  @IsString()
  @MaxLength(600)
  message?: string | null;
}

// ---------- Super admin: platform fee ----------

export class UpdatePlatformFeeDto {
  @ApiProperty({ description: 'Flat processing fee per online payment, in naira' })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100_000)
  amountNaira: number;

  @ApiProperty() @IsString() @MinLength(3) @MaxLength(300) reason: string;
  /** Country (ISO code or name); default NG */
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) country?: string;
}

// ---------- Online payments (Paystack) ----------

export class PayoutAccountDto {
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(10) bankCode!: string;
  @ApiProperty({ description: '10-digit NUBAN' }) @IsString() @MinLength(10) @MaxLength(10) accountNumber!: string;
}

export class ConfirmPayoutChangeDto {
  @ApiProperty() @IsString() @MinLength(10) @MaxLength(40) changeId!: string;
  @ApiProperty({ description: '6-digit code emailed to the requester' }) @IsString() @MinLength(6) @MaxLength(6) code!: string;
}

export class StopPayoutChangeDto {
  @ApiProperty({ description: 'Token from the stop-the-change email link' }) @IsString() @MinLength(20) @MaxLength(100) token!: string;
}

export class PauseOnlineDto {
  @ApiProperty() @IsBoolean() paused!: boolean;
}

export class StartOnlinePaymentDto {
  @ApiProperty({ description: 'Naira to put toward fees (the processing fee is added on top)' })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(100)
  @Max(50_000_000)
  amount!: number;
  @ApiPropertyOptional() @IsOptional() @IsString() invoiceId?: string;
}

// ---------- Schoolbud line ----------

export class UpdateSchoolbudLineDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() on?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) label?: string;
  /** null clears it */
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() pocketId?: string | null;
}

// ---------- Bud for the whole school ----------

export class UpdateBudBundleDto {
  /** OFF | SCHOOL (on the school's term bill) | FEES (a Bud line in one fee plan) */
  @ApiPropertyOptional({ enum: ['OFF', 'SCHOOL', 'FEES'] }) @IsOptional() @IsIn(['OFF', 'SCHOOL', 'FEES']) mode?: 'OFF' | 'SCHOOL' | 'FEES';
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) label?: string;
  /** null clears it */
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() pocketId?: string | null;
}
