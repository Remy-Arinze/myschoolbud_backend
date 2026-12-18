import {
    IsString,
    IsOptional,
    IsBoolean,
    IsNumber,
    IsArray,
    ValidateNested,
    IsEnum,
    IsInt,
    Min,
    Max,
    Length,
    Matches,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PlanPricingModel, SubscriptionTier } from '@prisma/client';

export class VolumeBandDto {
    /** First student number the discount applies to, e.g. 501 */
    @IsInt()
    @Min(2)
    from: number;

    @IsNumber()
    @Min(0.01)
    @Max(99.99)
    discountPercent: number;
}

export class PlanPriceDto {
    /** ISO 3166-1 alpha-2 */
    @IsString()
    @Matches(/^[A-Z]{2}$/)
    country: string;

    /** ISO 4217 */
    @IsString()
    @Length(3, 3)
    currency: string;

    @IsNumber()
    @Min(0)
    termPricePerStudent: number;

    @IsOptional()
    @IsNumber()
    @Min(0)
    termMinimum?: number;

    @IsOptional()
    @IsNumber()
    @Min(0)
    processingFee?: number | null;

    @IsOptional()
    @IsBoolean()
    isActive?: boolean;
}

export class SetPlanPricesDto {
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => PlanPriceDto)
    prices: PlanPriceDto[];
}

export class PlanFeatureDto {
    @IsString()
    text: string;

    @IsBoolean()
    included: boolean;

    @IsOptional()
    @IsBoolean()
    isGlowing?: boolean;
}

export class CreateSubscriptionPlanDto {
    @IsEnum(SubscriptionTier)
    tierCode: SubscriptionTier;

    @IsString()
    name: string;

    @IsOptional()
    @IsString()
    description?: string;

    @IsNumber()
    monthlyPrice: number;

    @IsNumber()
    yearlyPrice: number;

    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => PlanFeatureDto)
    features?: PlanFeatureDto[];

    @IsOptional()
    @IsBoolean()
    highlight?: boolean;

    @IsString()
    cta: string;

    @IsString()
    accent: string;

    @IsOptional()
    @IsBoolean()
    isPublic?: boolean;

    @IsOptional()
    @IsString()
    customSchoolId?: string;

    @IsOptional()
    @IsNumber()
    maxStudents?: number;

    @IsOptional()
    @IsNumber()
    maxTeachers?: number;

    @IsOptional()
    @IsNumber()
    maxAdmins?: number;

    @IsOptional()
    @IsNumber()
    aiCredits?: number;

    @IsOptional()
    @IsEnum(PlanPricingModel)
    pricingModel?: PlanPricingModel;

    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => VolumeBandDto)
    volumeBands?: VolumeBandDto[];

    @IsOptional()
    @IsInt()
    @Min(0)
    aiCreditsPerStudent?: number;

    @IsOptional()
    @IsInt()
    @Min(0)
    minAiCredits?: number;
}

export class UpdateSubscriptionPlanDto {
    @IsOptional()
    @IsEnum(SubscriptionTier)
    tierCode?: SubscriptionTier;

    @IsOptional()
    @IsString()
    name?: string;

    @IsOptional()
    @IsString()
    description?: string;

    @IsOptional()
    @IsNumber()
    monthlyPrice?: number;

    @IsOptional()
    @IsNumber()
    yearlyPrice?: number;

    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => PlanFeatureDto)
    features?: PlanFeatureDto[];

    @IsOptional()
    @IsBoolean()
    highlight?: boolean;

    @IsOptional()
    @IsString()
    cta?: string;

    @IsOptional()
    @IsString()
    accent?: string;

    @IsOptional()
    @IsBoolean()
    isPublic?: boolean;

    @IsOptional()
    @IsString()
    customSchoolId?: string;

    @IsOptional()
    @IsNumber()
    maxStudents?: number;

    @IsOptional()
    @IsNumber()
    maxTeachers?: number;

    @IsOptional()
    @IsNumber()
    maxAdmins?: number;

    @IsOptional()
    @IsNumber()
    aiCredits?: number;

    @IsOptional()
    @IsEnum(PlanPricingModel)
    pricingModel?: PlanPricingModel;

    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => VolumeBandDto)
    volumeBands?: VolumeBandDto[];

    @IsOptional()
    @IsInt()
    @Min(0)
    aiCreditsPerStudent?: number;

    @IsOptional()
    @IsInt()
    @Min(0)
    minAiCredits?: number;
}
