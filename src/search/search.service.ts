import { ForbiddenException, Injectable } from '@nestjs/common';
import { PermissionResource, PermissionType } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { hasPrincipalAccess } from '../schools/dto/permission.dto';

export type SearchResultType = 'student' | 'staff' | 'class' | 'subject';

export interface SearchResultItem {
  id: string;
  type: SearchResultType;
  title: string;
  subtitle?: string;
  image?: string | null;
}

export interface GlobalSearchResponse {
  query: string;
  results: SearchResultItem[];
}

const PER_GROUP_LIMIT = 5;
const MIN_QUERY_LENGTH = 2;

@Injectable()
export class SearchService {
  constructor(private readonly prisma: PrismaService) {}

  /** Resources the admin may at least read. `null` means unrestricted. */
  private async getReadableResources(
    userId: string,
    schoolId: string,
    isSuperAdmin: boolean
  ): Promise<Set<PermissionResource> | null> {
    if (isSuperAdmin) return null;

    const admin = await this.prisma.schoolAdmin.findFirst({
      where: { userId, schoolId },
      select: { id: true, accessTier: true },
    });
    if (!admin) throw new ForbiddenException('Admin profile not found');
    if (hasPrincipalAccess(admin)) return null;

    const rows = await this.prisma.staffPermission.findMany({
      where: {
        adminId: admin.id,
        permission: {
          type: { in: [PermissionType.READ, PermissionType.WRITE, PermissionType.ADMIN] },
        },
      },
      select: { permission: { select: { resource: true } } },
    });
    return new Set(rows.map((r) => r.permission.resource));
  }

  /** Arms whose "<level> <arm>" name contains the query, e.g. "Primary 1" → Primary 1 A, Primary 1 B */
  private async searchArms(schoolId: string, query: string) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const arms = await this.prisma.classArm.findMany({
      where: {
        isActive: true,
        classLevel: { schoolId, isActive: true },
        OR: [
          { name: { contains: words[words.length - 1], mode: 'insensitive' } },
          { classLevel: { name: { contains: words[0], mode: 'insensitive' } } },
          { classLevel: { code: { contains: words[0], mode: 'insensitive' } } },
        ],
      },
      select: { id: true, name: true, academicYear: true, classLevel: { select: { name: true, code: true, type: true, level: true } } },
      orderBy: [{ classLevel: { level: 'asc' } }, { name: 'asc' }],
      take: 200,
    });
    // Latest year's arms only, and the full name must contain the whole query
    const latest = new Map<string, string>();
    for (const a of arms) {
      const k = a.classLevel.name;
      if (!latest.has(k) || (a.academicYear ?? '') > latest.get(k)!) latest.set(k, a.academicYear ?? '');
    }
    const q = query.toLowerCase().replace(/\s+/g, ' ');
    return arms
      .filter((a) => (a.academicYear ?? '') === latest.get(a.classLevel.name))
      .filter((a) => `${a.classLevel.name} ${a.name}`.toLowerCase().includes(q) || `${a.classLevel.code ?? ''} ${a.name}`.toLowerCase().includes(q))
      .slice(0, PER_GROUP_LIMIT);
  }

  async search(
    userId: string,
    schoolId: string,
    rawQuery: string,
    isSuperAdmin = false
  ): Promise<GlobalSearchResponse> {
    const query = (rawQuery ?? '').trim().slice(0, 100);
    if (query.length < MIN_QUERY_LENGTH) return { query, results: [] };

    const allowed = await this.getReadableResources(userId, schoolId, isSuperAdmin);
    const can = (r: PermissionResource) => allowed === null || allowed.has(r);
    const contains = { contains: query, mode: 'insensitive' as const };

    const [students, teachers, admins, classes, subjects, arms] = await Promise.all([
      can(PermissionResource.STUDENTS)
        ? this.prisma.student.findMany({
            where: {
              enrollments: { some: { schoolId, isActive: true } },
              OR: [
                { firstName: contains },
                { lastName: contains },
                { middleName: contains },
                { uid: contains },
                { publicId: contains },
              ],
            },
            select: {
              id: true,
              firstName: true,
              lastName: true,
              uid: true,
              profileImage: true,
              enrollments: {
                where: { schoolId, isActive: true },
                select: { classLevel: true },
                take: 1,
              },
            },
            orderBy: { firstName: 'asc' },
            take: PER_GROUP_LIMIT,
          })
        : [],
      can(PermissionResource.STAFF)
        ? this.prisma.teacher.findMany({
            where: {
              schoolId,
              OR: [
                { firstName: contains },
                { lastName: contains },
                { email: contains },
                { phone: contains },
                { publicId: contains },
                { employeeId: contains },
              ],
            },
            select: {
              id: true,
              firstName: true,
              lastName: true,
              subject: true,
              profileImage: true,
            },
            orderBy: { firstName: 'asc' },
            take: PER_GROUP_LIMIT,
          })
        : [],
      can(PermissionResource.STAFF)
        ? this.prisma.schoolAdmin.findMany({
            where: {
              schoolId,
              OR: [
                { firstName: contains },
                { lastName: contains },
                { email: contains },
                { phone: contains },
                { publicId: contains },
              ],
            },
            select: {
              id: true,
              firstName: true,
              lastName: true,
              role: true,
              profileImage: true,
            },
            orderBy: { firstName: 'asc' },
            take: PER_GROUP_LIMIT,
          })
        : [],
      can(PermissionResource.CLASSES)
        ? this.prisma.class.findMany({
            where: {
              schoolId,
              isActive: true,
              OR: [{ name: contains }, { code: contains }, { classLevel: contains }],
            },
            select: { id: true, name: true, code: true, type: true },
            orderBy: { name: 'asc' },
            take: PER_GROUP_LIMIT,
          })
        : [],
      can(PermissionResource.SUBJECTS)
        ? this.prisma.subject.findMany({
            where: {
              schoolId,
              isActive: true,
              OR: [{ name: contains }, { code: contains }],
            },
            select: { id: true, name: true, code: true, category: true },
            orderBy: { name: 'asc' },
            take: PER_GROUP_LIMIT,
          })
        : [],
      // Primary and secondary classes are arms of a level (JSS 1 A); match "JSS", "JSS 1" or "JSS 1 A"
      can(PermissionResource.CLASSES) ? this.searchArms(schoolId, query) : [],
    ]);

    const results: SearchResultItem[] = [
      ...students.map((s) => ({
        id: s.id,
        type: 'student' as const,
        title: `${s.firstName} ${s.lastName}`,
        subtitle: [s.enrollments[0]?.classLevel, s.uid].filter(Boolean).join(' · '),
        image: s.profileImage,
      })),
      ...admins.map((a) => ({
        id: a.id,
        type: 'staff' as const,
        title: `${a.firstName} ${a.lastName}`,
        subtitle: a.role,
        image: a.profileImage,
      })),
      ...teachers.map((t) => ({
        id: t.id,
        type: 'staff' as const,
        title: `${t.firstName} ${t.lastName}`,
        subtitle: t.subject ? `Teacher · ${t.subject}` : 'Teacher',
        image: t.profileImage,
      })),
      ...arms.map((a) => ({
        id: a.id,
        type: 'class' as const,
        title: `${a.classLevel.name} ${a.name}`.trim(),
        subtitle: a.classLevel.type === 'PRIMARY' ? 'Primary' : a.classLevel.type === 'SECONDARY' ? 'Secondary' : 'Class',
      })),
      ...classes.map((c) => ({
        id: c.id,
        type: 'class' as const,
        title: c.name,
        subtitle: [c.code, c.type].filter(Boolean).join(' · '),
      })),
      ...subjects.map((s) => ({
        id: s.id,
        type: 'subject' as const,
        title: s.name,
        subtitle: [s.code, s.category].filter(Boolean).join(' · '),
      })),
    ];

    return { query, results };
  }
}
