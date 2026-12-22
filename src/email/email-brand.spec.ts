import { EmailService } from './email.service';
import { forgetPlanAccess } from '../subscriptions/plan-access';

const LOGO = 'https://res.cloudinary.com/acme/image/upload/v1/schools/logo.webp';

function setup(school: { name: string; logo: string | null } | null, sub: { tier: string; billingPhase: string } | null) {
  forgetPlanAccess();
  const prisma = {
    school: { findUnique: jest.fn().mockResolvedValue(school) },
    subscription: { findUnique: jest.fn().mockResolvedValue(sub ? { ...sub, endDate: null, aiCredits: 0, aiCreditsUsed: 0, movedToFreeAt: null } : null) },
    student: { count: jest.fn().mockResolvedValue(0) },
    teacher: { count: jest.fn().mockResolvedValue(0) },
  };
  const config = { get: (k: string) => ({ EMAIL_DRIVER: 'log' } as Record<string, string>)[k] };
  const service = new EmailService(config as never, {} as never, undefined, prisma as never);
  return { service, prisma };
}

describe('EmailService.emailBrand', () => {
  it('uses a paid school its own logo, as a small PNG mail apps can show', async () => {
    const { service } = setup({ name: 'Harmony', logo: LOGO }, { tier: 'PRO', billingPhase: 'OK' });
    const brand = await service.emailBrand('s1');
    expect(brand.isSchool).toBe(true);
    expect(brand.name).toBe('Harmony');
    expect(brand.logoUrl).toBe('https://res.cloudinary.com/acme/image/upload/c_pad,w_120,h_120,b_white,f_png/v1/schools/logo.webp');
  });

  it('uses Schoolbud for a free school, even with a logo', async () => {
    const { service } = setup({ name: 'Beulah', logo: LOGO }, { tier: 'FREE', billingPhase: 'OK' });
    expect((await service.emailBrand('s1')).isSchool).toBe(false);
  });

  it('uses Schoolbud once paid extras are paused (renew or choose Free)', async () => {
    const { service } = setup({ name: 'Harmony', logo: LOGO }, { tier: 'PRO', billingPhase: 'ADMIN_ACTION_REQUIRED' });
    expect((await service.emailBrand('s1')).isSchool).toBe(false);
  });

  it('uses Schoolbud for a paid school with no logo, and without a school', async () => {
    const { service } = setup({ name: 'Harmony', logo: null }, { tier: 'PRO', billingPhase: 'OK' });
    expect((await service.emailBrand('s1')).isSchool).toBe(false);
    expect((await service.emailBrand(null)).name).toBe('Schoolbud');
  });

  it('remembers the answer for a few minutes, so a batch of fee emails looks it up once', async () => {
    const { service, prisma } = setup({ name: 'Harmony', logo: LOGO }, { tier: 'PRO', billingPhase: 'OK' });
    await service.emailBrand('s1');
    await service.emailBrand('s1');
    expect(prisma.school.findUnique).toHaveBeenCalledTimes(1);
  });
});
