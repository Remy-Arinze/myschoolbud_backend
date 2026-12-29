import type { PrismaService } from '../../database/prisma.service';

/**
 * After someone is removed from a school: if nothing links their login to any school any more
 * (no staff seat, student record, guardian or proprietor link), close it. ARCHIVED logins can't
 * sign in, and their tokens stop working. Adding the same email to a school later reopens it.
 */
export async function closeLoginIfOrphaned(prisma: PrismaService, userId: string | null | undefined): Promise<void> {
  if (!userId) return;
  const u = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      accountStatus: true,
      _count: { select: { teacherProfiles: true, schoolAdmins: true } },
      studentProfile: { select: { id: true } },
      parentProfile: { select: { id: true } },
    },
  });
  if (!u || u.role === 'SUPER_ADMIN' || u.accountStatus === 'ARCHIVED') return;
  if (u._count.teacherProfiles || u._count.schoolAdmins || u.studentProfile || u.parentProfile) return;
  const owns = await prisma.schoolOwnership.count({ where: { userId, status: { in: ['INVITED', 'IN_REVIEW', 'ACTIVE'] } } });
  if (owns) return;
  await prisma.user.update({ where: { id: userId }, data: { accountStatus: 'ARCHIVED', passwordChangedAt: new Date() } });
}
