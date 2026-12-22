/**
 * Per-student, per-term pricing (pricing plan phase 1). Idempotent: safe on a fresh database
 * (called from seed.ts) and on an existing one (run alone: `npx tsx prisma/seed-pricing.ts`).
 *
 * - Core and Pro are sold per student per term (launched 22 Dec 2026, migration 20261222100000).
 * - Core and Pro get Nigeria's per-student price, volume bands and AI credits per student.
 * - Pro+ is shown as Enterprise: a quoted deal for school groups.
 * - Free drops to 50 students for NEW schools. Existing Free subscriptions keep their stored cap.
 *
 * Prices live here only as the starting list; after seeding, super admin edits them on Plans.
 * Existing price rows are never overwritten.
 */
import { PrismaClient, Prisma } from '@prisma/client';
import * as dotenv from 'dotenv';
import * as path from 'path';

const VOLUME_BANDS = [
  { from: 501, discountPercent: 20 },
  { from: 1001, discountPercent: 35 },
];

const NIGERIA = {
  CORE: { termPricePerStudent: 399, termMinimum: 20000 },
  PRO: { termPricePerStudent: 799, termMinimum: 40000 },
};

export const FREE_MAX_STUDENTS_NEW = 50;

export async function seedPricing(prisma: PrismaClient) {
  console.log('\n💳 Seeding per-student pricing...');

  // Core: everything but AI
  let core = await prisma.subscriptionPlan.findFirst({ where: { tierCode: 'CORE', customSchoolId: null } });
  if (!core) {
    core = await prisma.subscriptionPlan.create({
      data: {
        tierCode: 'CORE',
        name: 'Core',
        description: 'Run your whole school, fees included',
        monthlyPrice: 0,
        yearlyPrice: 0,
        highlight: false,
        cta: 'Choose Core',
        accent: 'teal',
        isPublic: true,
        maxStudents: -1,
        maxTeachers: -1,
        maxAdmins: -1,
        aiCredits: 0,
        pricingModel: 'PER_STUDENT_TERM',
        volumeBands: VOLUME_BANDS as unknown as Prisma.InputJsonValue,
        aiCreditsPerStudent: 0,
        minAiCredits: 0,
        features: [
          { text: 'Every school tool, fees included', included: true },
          { text: 'Unlimited teachers and admins', included: true },
          { text: 'Lois AI', included: false },
        ] as unknown as Prisma.InputJsonValue,
      },
    });
    console.log('  ✅ Plan: Core');
  } else {
    console.log('  ⏭️ Core exists');
  }

  // Pro: per-student settings
  const pro = await prisma.subscriptionPlan.findFirst({ where: { tierCode: 'PRO', isPublic: true, customSchoolId: null } });
  if (pro) {
    await prisma.subscriptionPlan.update({
      where: { id: pro.id },
      data: {
        volumeBands: pro.volumeBands ?? (VOLUME_BANDS as unknown as Prisma.InputJsonValue),
        aiCreditsPerStudent: pro.aiCreditsPerStudent || 40,
        minAiCredits: pro.minAiCredits || 3000,
      },
    });
  }

  for (const [plan, price] of [
    [core, NIGERIA.CORE],
    [pro, NIGERIA.PRO],
  ] as const) {
    if (!plan) continue;
    const existing = await prisma.planPrice.findUnique({
      where: { planId_country: { planId: plan.id, country: 'NG' } },
    });
    if (existing) {
      console.log(`  ⏭️ ${plan.name} already has a Nigeria price`);
      continue;
    }
    await prisma.planPrice.create({
      data: { planId: plan.id, country: 'NG', currency: 'NGN', ...price },
    });
    console.log(`  ✅ ${plan.name}: ₦${price.termPricePerStudent} per student per term in Nigeria`);
  }

  // Launched: Pro is sold per term once it has a price; Pro+ is Enterprise
  if (pro && (await prisma.planPrice.count({ where: { planId: pro.id, country: 'NG', isActive: true } }))) {
    await prisma.subscriptionPlan.update({ where: { id: pro.id }, data: { pricingModel: 'PER_STUDENT_TERM' } });
  }
  await prisma.subscriptionPlan.updateMany({
    where: { tierCode: 'PRO_PLUS', customSchoolId: null },
    data: { name: 'Enterprise', description: 'For school groups: one deal across all your schools', cta: 'Talk to us' },
  });

  // Free: 50 for schools that join from now on; stored caps on existing subscriptions are left alone
  const free = await prisma.subscriptionPlan.findFirst({ where: { tierCode: 'FREE', isPublic: true, customSchoolId: null } });
  if (free && free.maxStudents > FREE_MAX_STUDENTS_NEW) {
    const features = Array.isArray(free.features)
      ? (free.features as { text?: string }[]).map((f) =>
          typeof f?.text === 'string' && /^\d[\d,]*\s+students$/i.test(f.text.trim())
            ? { ...f, text: `${FREE_MAX_STUDENTS_NEW} Students` }
            : f,
        )
      : free.features;
    await prisma.subscriptionPlan.update({
      where: { id: free.id },
      data: { maxStudents: FREE_MAX_STUDENTS_NEW, features: features as Prisma.InputJsonValue },
    });
    console.log(`  🔄 Free: ${FREE_MAX_STUDENTS_NEW} students for new schools`);
  }
}

if (require.main === module) {
  dotenv.config({ path: path.resolve(__dirname, '../.env') });
  const prisma = new PrismaClient();
  seedPricing(prisma)
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
