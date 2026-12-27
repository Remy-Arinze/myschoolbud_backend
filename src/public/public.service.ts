import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';

export interface PublicSchool {
  id: string;
  name: string;
  logo: string | null;
  type: string;
  city: string | null;
  state: string | null;
  quote: string | null;
  quoteBy: string | null;
}

export interface PlatformStats {
  totalSchools: number;
  totalStudents: number;
  totalRecords: number;
  totalTeachers: number;
}

@Injectable()
export class PublicService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Get all schools that are actively using Agora
   * Returns all active schools (not just those with enrollments) to match the hero stats
   */
  /**
   * Schools shown on the public website. Only schools a super admin has switched
   * on (with the school's permission), that are verified and still running.
   */
  async getPublicSchools(): Promise<PublicSchool[]> {
    const schools = await this.prisma.school.findMany({
      where: {
        showcaseOnWebsite: true,
        // A school whose paid plan has lapsed leaves the website until it renews
        NOT: { subscription: { is: { OR: [{ billingPhase: 'ADMIN_ACTION_REQUIRED' }, { movedToFreeAt: { not: null } }] } } },
        isActive: true,
        lifecycleStatus: 'ACTIVE',
        registrationStatus: 'VERIFIED',
      },
      select: {
        id: true,
        name: true,
        logo: true,
        city: true,
        state: true,
        hasPrimary: true,
        hasSecondary: true,
        hasTertiary: true,
        showcaseQuote: true,
        showcaseQuoteBy: true,
      },
      orderBy: [{ showcaseOrder: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }],
      take: 24,
    });

    return schools.map((school) => {
      const types: string[] = [];
      if (school.hasPrimary) types.push('Primary');
      if (school.hasSecondary) types.push('Secondary');
      if (school.hasTertiary) types.push('Tertiary');

      const quote = school.showcaseQuote?.trim() || null;
      return {
        id: school.id,
        name: school.name,
        logo: school.logo,
        type: types.join(' & ') || 'School',
        city: school.city,
        state: school.state,
        quote,
        quoteBy: quote ? school.showcaseQuoteBy?.trim() || null : null,
      };
    });
  }

  /**
   * Get aggregate platform statistics for the landing page
   */
  async getPlatformStats(): Promise<PlatformStats> {
    const [totalSchools, totalStudents, totalTeachers] = await Promise.all([
      this.prisma.school.count({
        where: {
          isActive: true, // Only count active schools to match what's displayed
        },
      }),
      this.prisma.student.count(),
      this.prisma.teacher.count(),
    ]);

    // Records = enrollments + grades + attendance (simplified to enrollments for now)
    const totalEnrollments = await this.prisma.enrollment.count();

    // Estimate total records as enrollments * 3 (for various record types)
    // This gives a more impressive but still realistic number
    const totalRecords = totalEnrollments + totalStudents;

    return {
      totalSchools,
      totalStudents,
      totalRecords,
      totalTeachers,
    };
  }

  /**
   * Get public information about a specific school
   */
  async getSchoolInfo(schoolId: string): Promise<any> {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId, isActive: true },
      select: {
        id: true,
        name: true,
        logo: true,
        address: true,
        city: true,
        state: true,
        hasPrimary: true,
        hasSecondary: true,
        hasTertiary: true,
        branding: { select: { accentColor: true } },
      },
    });

    if (!school) {
      throw new NotFoundException('School not found');
    }

    const { branding, ...rest } = school;
    return { ...rest, accentColor: branding?.accentColor ?? null };
  }
}
