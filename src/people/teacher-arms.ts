import { ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../database/prisma.service';

const THIS_SESSION = { OR: [{ sessionId: null }, { session: { status: 'ACTIVE' as const } }] };

/** Arms a teacher works in now: assigned subjects this session, their form class, this term's lessons. */
export async function teacherArms(prisma: PrismaService, teacherId: string): Promise<Set<string>> {
  const [assigned, form, lessons] = await Promise.all([
    prisma.classTeacher.findMany({ where: { teacherId, classArmId: { not: null }, ...THIS_SESSION }, select: { classArmId: true } }),
    prisma.classArm.findMany({ where: { classTeacherId: teacherId, isActive: true }, select: { id: true } }),
    prisma.timetablePeriod.findMany({
      where: { teacherId, classArmId: { not: null }, term: { status: 'ACTIVE' } },
      select: { classArmId: true },
      distinct: ['classArmId'],
    }),
  ]);
  return new Set([...assigned.map((a) => a.classArmId!), ...form.map((f) => f.id), ...lessons.map((l) => l.classArmId!)]);
}

/** A teacher may open a student's record only when they teach or lead the student's class. */
export async function assertTeacherTeachesStudent(prisma: PrismaService, schoolId: string, userId: string, studentId: string) {
  const [teacher, enrolments] = await Promise.all([
    prisma.teacher.findFirst({ where: { userId, schoolId }, select: { id: true } }),
    prisma.enrollment.findMany({ where: { schoolId, studentId, isActive: true, classArmId: { not: null } }, select: { classArmId: true } }),
  ]);
  if (!teacher) throw new ForbiddenException('You are not a teacher at this school');
  const arms = await teacherArms(prisma, teacher.id);
  if (!enrolments.some((e) => arms.has(e.classArmId!))) {
    throw new ForbiddenException({ code: 'NO_ACCESS', message: 'You can only open students in classes you teach.' });
  }
}
