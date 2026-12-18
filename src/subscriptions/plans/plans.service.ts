import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '@prisma/client';
import { CreateSubscriptionPlanDto, SetPlanPricesDto, UpdateSubscriptionPlanDto } from '../dto/subscription-plan.dto';
import { applyDevPlanOverrides } from '../subscription-dev.config';
import { cleanBands } from '../pricing/term-quote';

/** Per-student pricing fields shared by create and update (undefined = leave as is). */
function pricingFields(data: CreateSubscriptionPlanDto | UpdateSubscriptionPlanDto) {
    return {
        pricingModel: data.pricingModel,
        volumeBands:
            data.volumeBands === undefined ? undefined : (cleanBands(data.volumeBands) as unknown as Prisma.InputJsonValue),
        aiCreditsPerStudent: data.aiCreditsPerStudent,
        minAiCredits: data.minAiCredits,
    };
}

const activePrices = { prices: { where: { isActive: true }, orderBy: { country: 'asc' as const } } };

@Injectable()
export class SubscriptionPlansService {
    constructor(private readonly prisma: PrismaService) { }

    async getPublicPlans() {
        const plans = await this.prisma.subscriptionPlan.findMany({
            where: { isPublic: true },
            orderBy: { monthlyPrice: 'asc' },
            include: activePrices,
        });
        return plans.map((plan) => applyDevPlanOverrides(plan));
    }

    async getPlansForSchool(schoolId: string) {
        const plans = await this.prisma.subscriptionPlan.findMany({
            where: {
                OR: [
                    { isPublic: true },
                    { customSchoolId: schoolId },
                ],
            },
            orderBy: { monthlyPrice: 'asc' },
            include: activePrices,
        });
        return plans.map((plan) => applyDevPlanOverrides(plan));
    }

    async getAllPlans() {
        return this.prisma.subscriptionPlan.findMany({
            orderBy: [
                { isPublic: 'desc' },
                { monthlyPrice: 'asc' },
            ],
            include: {
                customSchool: {
                    select: { name: true },
                },
                prices: { orderBy: { country: 'asc' } },
            },
        });
    }

    async getPlanById(id: string) {
        const plan = await this.prisma.subscriptionPlan.findUnique({
            where: { id },
        });
        if (!plan) throw new NotFoundException('Plan not found');
        return plan;
    }

    async createPlan(data: CreateSubscriptionPlanDto) {
        return this.prisma.subscriptionPlan.create({
            data: {
                tierCode: data.tierCode,
                name: data.name,
                description: data.description,
                monthlyPrice: data.monthlyPrice,
                yearlyPrice: data.yearlyPrice,
                features: data.features as any,
                highlight: data.highlight ?? false,
                cta: data.cta,
                accent: data.accent,
                isPublic: data.isPublic ?? true,
                customSchoolId: data.customSchoolId,
                maxStudents: data.maxStudents,
                maxTeachers: data.maxTeachers,
                maxAdmins: data.maxAdmins,
                aiCredits: data.aiCredits,
                ...pricingFields(data),
            },
        });
    }

    async updatePlan(id: string, data: UpdateSubscriptionPlanDto) {
        await this.getPlanById(id);
        const updatedPlan = await this.prisma.subscriptionPlan.update({
            where: { id },
            data: {
                name: data.name,
                description: data.description,
                monthlyPrice: data.monthlyPrice,
                yearlyPrice: data.yearlyPrice,
                features: data.features as any,
                highlight: data.highlight,
                cta: data.cta,
                accent: data.accent,
                isPublic: data.isPublic,
                customSchoolId: data.customSchoolId,
                maxStudents: data.maxStudents,
                maxTeachers: data.maxTeachers,
                maxAdmins: data.maxAdmins,
                aiCredits: data.aiCredits,
                ...pricingFields(data),
            },
        });

        // Sync limits to all active subscriptions using this plan
        if (
            data.maxStudents !== undefined ||
            data.maxTeachers !== undefined ||
            data.maxAdmins !== undefined ||
            data.aiCredits !== undefined
        ) {
            await this.prisma.subscription.updateMany({
                where: { planId: id },
                data: {
                    ...(data.maxStudents !== undefined ? { maxStudents: data.maxStudents } : {}),
                    ...(data.maxTeachers !== undefined ? { maxTeachers: data.maxTeachers } : {}),
                    ...(data.maxAdmins !== undefined ? { maxAdmins: data.maxAdmins } : {}),
                    ...(data.aiCredits !== undefined ? { aiCredits: data.aiCredits } : {}),
                },
            });
        }

        return updatedPlan;
    }

    /** Upsert a plan's price per country. Countries left out are untouched; switch one off with isActive false. */
    async setPrices(id: string, dto: SetPlanPricesDto) {
        await this.getPlanById(id);
        const seen = new Set<string>();
        for (const p of dto.prices) {
            if (seen.has(p.country)) throw new BadRequestException(`${p.country} is listed twice.`);
            seen.add(p.country);
        }
        await this.prisma.$transaction(
            dto.prices.map((p) => {
                const data = {
                    currency: p.currency.toUpperCase(),
                    termPricePerStudent: p.termPricePerStudent,
                    termMinimum: p.termMinimum ?? 0,
                    processingFee: p.processingFee ?? null,
                    isActive: p.isActive ?? true,
                };
                return this.prisma.planPrice.upsert({
                    where: { planId_country: { planId: id, country: p.country } },
                    create: { planId: id, country: p.country, ...data },
                    update: data,
                });
            }),
        );
        return this.prisma.planPrice.findMany({ where: { planId: id }, orderBy: { country: 'asc' } });
    }

    async deletePlan(id: string) {
        await this.getPlanById(id);
        return this.prisma.subscriptionPlan.delete({
            where: { id },
        });
    }
}
