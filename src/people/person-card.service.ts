import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { authCache } from '../auth/auth-cache';
import { PermissionResource, hasPrincipalAccess } from '../schools/dto/permission.dto';

export type PersonKind = 'teacher' | 'student' | 'admin';

export interface PersonCard {
  kind: PersonKind;
  id: string;
  name: string;
  photo: string | null;
  publicId: string | null;
  /** e.g. "Teacher · Secondary", "Student · JSS 1 A", "Bursar" */
  headline: string;
  /** Account state: shown to admins only */
  status: 'ACTIVE' | 'NOT_ACTIVATED' | 'SUSPENDED' | 'ARCHIVED' | null;
  lastSeenAt: string | null;
  facts: { label: string; value: string }[];
  contact: { email: string | null; phone: string | null } | null;
  /** Where the viewer can open the full profile, if anywhere */
  href: string | null;
}

const STATUS: Record<string, PersonCard['status']> = {
  ACTIVE: 'ACTIVE',
  SHADOW: 'NOT_ACTIVATED',
  SUSPENDED: 'SUSPENDED',
  ARCHIVED: 'ARCHIVED',
};
const THIS_SESSION = { OR: [{ sessionId: null }, { session: { status: 'ACTIVE' as const } }] };
const fullName = (p: { firstName: string; lastName: string }) => `${p.firstName} ${p.lastName}`.trim();
const listOf = (names: string[], max = 3) =>
  names.length <= max ? names.join(', ') : `${names.slice(0, max).join(', ')} +${names.length - max}`;

type Viewer =
  | { role: 'admin'; full: boolean; can: (r: PermissionResource) => boolean }
  | { role: 'teacher'; teacherId: string }
  | { role: 'student'; armIds: string[] };

/**
 * The small card shown when someone hovers a person's name: who they are and the few facts
 * that matter at a glance, trimmed to what the viewer is allowed to see.
 */
@Injectable()
export class PersonCardService {
  constructor(private readonly prisma: PrismaService) {}

  async card(schoolId: string, kind: string, id: string, user: UserWithContext): Promise<PersonCard> {
    if (kind !== 'teacher' && kind !== 'student' && kind !== 'admin') throw new BadRequestException('Unknown person type');
    const viewer = await this.viewer(schoolId, user);
    if (kind === 'student') return this.student(schoolId, id, viewer);
    if (kind === 'admin') return this.admin(schoolId, id, viewer);
    return this.teacher(schoolId, id, viewer);
  }

  // ------------------------------------------------------------------ viewers

  private async viewer(schoolId: string, user: UserWithContext): Promise<Viewer> {
    if (user.role === 'SUPER_ADMIN') return { role: 'admin', full: true, can: () => true };
    if (user.role === 'SCHOOL_ADMIN') {
      const admin = await this.prisma.schoolAdmin.findFirst({ where: { userId: user.id, schoolId }, select: { id: true, accessTier: true } });
      if (!admin) throw new ForbiddenException('Admin profile not found');
      if (hasPrincipalAccess(admin)) return { role: 'admin', full: true, can: () => true };
      const held = await authCache.get(`perms:${admin.id}`, async () => {
        const rows = await this.prisma.staffPermission.findMany({
          where: { adminId: admin.id },
          select: { permission: { select: { resource: true, type: true } } },
        });
        return rows.map((r) => `${r.permission.resource}:${r.permission.type}`);
      });
      return { role: 'admin', full: false, can: (r) => held.some((h) => h.startsWith(`${r}:`)) };
    }
    if (user.role === 'TEACHER') {
      const t = await this.prisma.teacher.findFirst({ where: { userId: user.id, schoolId }, select: { id: true } });
      if (!t) throw new ForbiddenException('Teacher profile not found');
      return { role: 'teacher', teacherId: t.id };
    }
    if (user.role === 'STUDENT') {
      const rows = await this.prisma.enrollment.findMany({
        where: { schoolId, isActive: true, student: { userId: user.id }, classArmId: { not: null } },
        select: { classArmId: true },
      });
      return { role: 'student', armIds: rows.map((r) => r.classArmId!) };
    }
    throw new ForbiddenException('You can’t preview people here');
  }

  /** Arms a teacher works in now: assigned subjects this session, their form class, this term's lessons */
  private async teacherArms(teacherId: string): Promise<Set<string>> {
    const [assigned, form, lessons] = await Promise.all([
      this.prisma.classTeacher.findMany({ where: { teacherId, classArmId: { not: null }, ...THIS_SESSION }, select: { classArmId: true } }),
      this.prisma.classArm.findMany({ where: { classTeacherId: teacherId, isActive: true }, select: { id: true } }),
      this.prisma.timetablePeriod.findMany({
        where: { teacherId, classArmId: { not: null }, term: { status: 'ACTIVE' } },
        select: { classArmId: true },
        distinct: ['classArmId'],
      }),
    ]);
    return new Set([...assigned.map((a) => a.classArmId!), ...form.map((f) => f.id), ...lessons.map((l) => l.classArmId!)]);
  }

  // ------------------------------------------------------------------ teacher

  private async teacher(schoolId: string, id: string, viewer: Viewer): Promise<PersonCard> {
    if (viewer.role === 'admin' && !viewer.can(PermissionResource.STAFF)) throw new ForbiddenException('You can’t view staff');
    const [t, rows, formArms] = await Promise.all([
      this.prisma.teacher.findFirst({
        where: { id, schoolId },
        select: {
          id: true, firstName: true, lastName: true, profileImage: true, publicId: true, email: true, phone: true, schoolType: true,
          user: { select: { accountStatus: true, lastLoginAt: true } },
        },
      }),
      this.prisma.classTeacher.findMany({
        where: { teacherId: id, subjectId: { not: null }, classArmId: { not: null }, ...THIS_SESSION },
        select: { classArmId: true, subjectRef: { select: { name: true } } },
      }),
      this.prisma.classArm.findMany({
        where: { classTeacherId: id, isActive: true },
        select: { id: true, name: true, classLevel: { select: { name: true, type: true } } },
      }),
    ]);
    if (!t) throw new NotFoundException('Teacher not found');

    // A student sees a teacher only if they teach or lead the student's class, and only that part
    let scoped = rows;
    let forms = formArms;
    if (viewer.role === 'student') {
      const mine = new Set(viewer.armIds);
      scoped = rows.filter((r) => mine.has(r.classArmId!));
      forms = formArms.filter((a) => mine.has(a.id));
      if (!scoped.length && !forms.length) throw new ForbiddenException('You can only see your own teachers');
    }

    const subjects = [...new Set(scoped.map((r) => r.subjectRef?.name).filter((n): n is string => !!n))].sort();
    const classes = new Set(scoped.map((r) => r.classArmId));
    const facts: PersonCard['facts'] = [];
    if (forms.length) {
      const word = forms.every((a) => a.classLevel.type === 'PRIMARY') ? 'Class teacher' : 'Form teacher';
      facts.push({ label: word, value: listOf(forms.map((a) => `${a.classLevel.name} ${a.name}`.trim())) });
    }
    if (subjects.length) {
      facts.push({
        label: 'Teaches',
        value: viewer.role === 'student' ? listOf(subjects, 4) : `${listOf(subjects)} · ${classes.size} class${classes.size === 1 ? '' : 'es'}`,
      });
    } else if (viewer.role !== 'student') {
      facts.push({ label: 'Teaches', value: 'No subjects this session' });
    }

    const isAdmin = viewer.role === 'admin';
    const section = t.schoolType === 'PRIMARY' ? 'Primary' : t.schoolType === 'SECONDARY' ? 'Secondary' : null;
    return {
      kind: 'teacher',
      id: t.id,
      name: fullName(t),
      photo: t.profileImage,
      publicId: viewer.role === 'student' ? null : t.publicId,
      headline: section ? `Teacher · ${section}` : 'Teacher',
      status: isAdmin ? STATUS[t.user.accountStatus] ?? null : null,
      lastSeenAt: isAdmin ? t.user.lastLoginAt?.toISOString() ?? null : null,
      facts,
      // Colleagues can reach each other by email; phone numbers stay with the school office
      contact: isAdmin ? { email: t.email, phone: t.phone } : viewer.role === 'teacher' ? { email: t.email, phone: null } : null,
      href: isAdmin ? `/dashboard/school/staff/${t.id}` : null,
    };
  }

  // ------------------------------------------------------------------ student

  private async student(schoolId: string, id: string, viewer: Viewer): Promise<PersonCard> {
    if (viewer.role === 'student') throw new ForbiddenException('You can’t preview other students');
    if (viewer.role === 'admin' && !viewer.can(PermissionResource.STUDENTS)) throw new ForbiddenException('You can’t view students');

    const [s, teacherArms] = await Promise.all([
      this.prisma.student.findFirst({
        where: { id, enrollments: { some: { schoolId } } },
        select: {
          id: true, firstName: true, lastName: true, profileImage: true, publicId: true, gender: true, dateOfBirth: true,
          user: { select: { accountStatus: true, lastLoginAt: true } },
          enrollments: {
            where: { schoolId, isActive: true },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: {
              classArm: {
                select: {
                  id: true, name: true, classTeacherId: true,
                  classLevel: { select: { name: true, type: true } },
                  classTeacher: { select: { firstName: true, lastName: true } },
                },
              },
            },
          },
          guardians: {
            orderBy: { isPrimary: 'desc' },
            take: 1,
            select: { relationship: true, parent: { select: { firstName: true, lastName: true, phone: true } } },
          },
        },
      }),
      viewer.role === 'teacher' ? this.teacherArms(viewer.teacherId) : Promise.resolve(null),
    ]);
    if (!s) throw new NotFoundException('Student not found');

    const arm = s.enrollments[0]?.classArm ?? null;
    if (teacherArms && (!arm || !teacherArms.has(arm.id))) throw new ForbiddenException('You can only see students in your classes');

    const isAdmin = viewer.role === 'admin';
    const isFormTeacher = viewer.role === 'teacher' && arm?.classTeacherId === viewer.teacherId;
    const className = arm ? `${arm.classLevel.name} ${arm.name}`.trim() : null;
    const facts: PersonCard['facts'] = [];
    if (arm?.classTeacher) {
      facts.push({ label: arm.classLevel.type === 'PRIMARY' ? 'Class teacher' : 'Form teacher', value: fullName(arm.classTeacher) });
    }
    const age = s.dateOfBirth ? Math.floor((Date.now() - s.dateOfBirth.getTime()) / (365.25 * 24 * 3600 * 1000)) : null;
    const about = [s.gender ? s.gender.charAt(0) + s.gender.slice(1).toLowerCase() : null, age && age > 0 && age < 40 ? `${age} years` : null]
      .filter(Boolean)
      .join(' · ');
    if (about) facts.push({ label: 'About', value: about });
    const g = s.guardians[0];
    if (g && (isAdmin || isFormTeacher)) {
      facts.push({ label: g.relationship ? g.relationship.charAt(0).toUpperCase() + g.relationship.slice(1).toLowerCase() : 'Guardian', value: `${fullName(g.parent)} · ${g.parent.phone}` });
    }

    return {
      kind: 'student',
      id: s.id,
      name: fullName(s),
      photo: s.profileImage,
      publicId: s.publicId,
      headline: className ? `Student · ${className}` : 'Student · no class',
      status: isAdmin ? STATUS[s.user.accountStatus] ?? null : null,
      lastSeenAt: isAdmin ? s.user.lastLoginAt?.toISOString() ?? null : null,
      facts,
      contact: null,
      href: isAdmin ? `/dashboard/school/students/${s.id}` : `/dashboard/teacher/students/${s.id}`,
    };
  }

  // ------------------------------------------------------------------ admin

  private async admin(schoolId: string, id: string, viewer: Viewer): Promise<PersonCard> {
    if (viewer.role === 'student') throw new ForbiddenException('You can’t preview school staff here');
    if (viewer.role === 'admin' && !viewer.can(PermissionResource.STAFF)) throw new ForbiddenException('You can’t view staff');
    const a = await this.prisma.schoolAdmin.findFirst({
      where: { id, schoolId },
      select: {
        id: true, firstName: true, lastName: true, profileImage: true, publicId: true, email: true, phone: true, role: true,
        accessTier: true, isOwner: true, roleTemplate: { select: { name: true } },
        user: { select: { accountStatus: true, lastLoginAt: true } },
      },
    });
    if (!a) throw new NotFoundException('Admin not found');
    const isAdmin = viewer.role === 'admin';
    const facts: PersonCard['facts'] = [];
    if (isAdmin) {
      facts.push({ label: 'Access', value: hasPrincipalAccess(a) ? 'Full access' : a.roleTemplate?.name ? `${a.roleTemplate.name} permissions` : 'Chosen permissions' });
    }
    if (a.isOwner) facts.push({ label: 'Account', value: 'School owner' });
    return {
      kind: 'admin',
      id: a.id,
      name: fullName(a),
      photo: a.profileImage,
      publicId: isAdmin ? a.publicId : null,
      headline: a.role || 'School admin',
      status: isAdmin ? STATUS[a.user.accountStatus] ?? null : null,
      lastSeenAt: isAdmin ? a.user.lastLoginAt?.toISOString() ?? null : null,
      facts,
      contact: isAdmin ? { email: a.email, phone: a.phone } : { email: a.email, phone: null },
      href: isAdmin ? `/dashboard/school/staff/${a.id}` : null,
    };
  }
}
