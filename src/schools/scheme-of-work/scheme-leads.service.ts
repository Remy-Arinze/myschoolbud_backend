import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { UserWithContext } from '../../auth/types/user-with-context.type';

/**
 * Subject leads and week suggestions. A subject lead is a teacher the school names for a subject:
 * they edit that subject's schemes (an edit to a live one becomes a new version for an admin to
 * publish) and answer suggestions teachers leave on weeks.
 */
@Injectable()
export class SchemeLeadsService {
  constructor(private readonly prisma: PrismaService) {}

  /** The Teacher id of the signed-in teacher in this school, if any */
  async teacherIdOf(user: UserWithContext, schoolId: string): Promise<string | null> {
    if (user.role !== UserRole.TEACHER) return null;
    const t = await this.prisma.teacher.findFirst({ where: { userId: user.id, schoolId }, select: { id: true } });
    return t?.id ?? null;
  }

  /** Whether this teacher leads the subject */
  async leads(schoolId: string, teacherId: string | null, subjectId: string) {
    if (!teacherId) return false;
    const s = await this.prisma.subject.findFirst({ where: { id: subjectId, schoolId }, select: { leadTeacherId: true } });
    return !!s && s.leadTeacherId === teacherId;
  }

  /** Admins may always edit; a teacher only a scheme of a subject they lead */
  async assertMayEditScheme(user: UserWithContext, schoolId: string, schemeId: string) {
    if (user.role === UserRole.SCHOOL_ADMIN || user.role === UserRole.SUPER_ADMIN) return;
    const scheme = await this.prisma.schemeOfWork.findFirst({ where: { id: schemeId, schoolId }, select: { subjectId: true } });
    if (!scheme) throw new NotFoundException('Scheme not found');
    if (!(await this.leads(schoolId, await this.teacherIdOf(user, schoolId), scheme.subjectId))) {
      throw new ForbiddenException('Only the subject lead or an admin can edit this scheme.');
    }
  }

  /** Name a subject's lead (or clear it). The teacher must belong to the school. */
  async setLead(schoolId: string, subjectId: string, teacherId: string | null) {
    const [subject, teacher] = await Promise.all([
      this.prisma.subject.findFirst({ where: { id: subjectId, schoolId }, select: { id: true } }),
      teacherId ? this.prisma.teacher.findFirst({ where: { id: teacherId, schoolId }, select: { id: true } }) : null,
    ]);
    if (!subject) throw new NotFoundException('Subject not found');
    if (teacherId && !teacher) throw new BadRequestException('That teacher is not on this school’s staff.');
    await this.prisma.subject.update({ where: { id: subjectId }, data: { leadTeacherId: teacherId } });
    return { subjectId, teacherId };
  }

  /** Subjects the signed-in teacher leads, with this term's schemes and open suggestions */
  async mine(user: UserWithContext, schoolId: string) {
    const teacherId = await this.teacherIdOf(user, schoolId);
    if (!teacherId) return { subjects: [] };
    const subjects = await this.prisma.subject.findMany({
      where: { schoolId, leadTeacherId: teacherId },
      select: { id: true, name: true, schoolType: true },
      orderBy: { name: 'asc' },
    });
    if (!subjects.length) return { subjects: [] };
    const terms = await this.prisma.term.findMany({
      where: { status: 'ACTIVE', academicSession: { schoolId } },
      select: { id: true },
    });
    const [schemes, open] = await Promise.all([
      this.prisma.schemeOfWork.findMany({
        where: {
          schoolId,
          subjectId: { in: subjects.map((s) => s.id) },
          termId: { in: terms.map((t) => t.id) },
          status: { in: ['DRAFT', 'APPROVED', 'PUBLISHED'] },
        },
        select: { id: true, subjectId: true, status: true, activeKey: true, replacesSchemeId: true, classLevel: { select: { name: true, level: true } } },
      }),
      this.prisma.schemeWeekSuggestion.groupBy({
        by: ['schemeId'],
        where: { schoolId, resolvedAt: null },
        _count: true,
      }),
    ]);
    const openBy = new Map(open.map((o) => [o.schemeId, o._count]));
    return {
      subjects: subjects.map((s) => ({
        subjectId: s.id,
        name: s.name,
        section: s.schoolType,
        schemes: schemes
          .filter((x) => x.subjectId === s.id)
          .sort((a, b) => (a.classLevel?.level ?? 0) - (b.classLevel?.level ?? 0))
          .map((x) => ({
            schemeId: x.id,
            level: x.classLevel?.name ?? null,
            status: x.status,
            newVersion: !!x.replacesSchemeId && !x.activeKey,
            openSuggestions: openBy.get(x.id) ?? 0,
          })),
      })),
    };
  }

  // ---------- week suggestions

  /** A teacher of the subject (or its lead, or an admin) leaves a note on a week */
  async suggest(user: UserWithContext, schoolId: string, weekId: string, note: string) {
    const text = note.trim();
    if (!text) throw new BadRequestException('Write what you would change.');
    const week = await this.prisma.schemeOfWorkWeek.findUnique({
      where: { id: weekId },
      select: { id: true, schemeOfWork: { select: { id: true, schoolId: true, subjectId: true, classLevelId: true, termId: true, status: true } } },
    });
    if (!week || week.schemeOfWork.schoolId !== schoolId) throw new NotFoundException('Week not found');
    const teacherId = await this.teacherIdOf(user, schoolId);
    if (!teacherId) throw new ForbiddenException('Only teachers leave suggestions on a scheme.');
    const s = week.schemeOfWork;
    const teaches = await this.prisma.timetablePeriod.findFirst({
      where: { teacherId, subjectId: s.subjectId, termId: s.termId ?? undefined, classArm: { classLevelId: s.classLevelId ?? undefined } },
      select: { id: true },
    });
    if (!teaches && !(await this.leads(schoolId, teacherId, s.subjectId))) {
      throw new ForbiddenException('Only teachers of this subject can suggest changes to its scheme.');
    }
    const open = await this.prisma.schemeWeekSuggestion.count({ where: { weekId, authorTeacherId: teacherId, resolvedAt: null } });
    if (open >= 3) throw new BadRequestException('You already have suggestions waiting on this week.');
    return this.prisma.schemeWeekSuggestion.create({
      data: { schoolId, schemeId: s.id, weekId, authorTeacherId: teacherId, note: text.slice(0, 1000) },
    });
  }

  /** Suggestions on a scheme, for its lead or an admin (or the teachers who wrote them) */
  async list(user: UserWithContext, schoolId: string, schemeId: string) {
    const scheme = await this.prisma.schemeOfWork.findFirst({ where: { id: schemeId, schoolId }, select: { subjectId: true } });
    if (!scheme) throw new NotFoundException('Scheme not found');
    const isAdmin = user.role === UserRole.SCHOOL_ADMIN || user.role === UserRole.SUPER_ADMIN;
    const teacherId = isAdmin ? null : await this.teacherIdOf(user, schoolId);
    const lead = !isAdmin && (await this.leads(schoolId, teacherId, scheme.subjectId));
    const rows = await this.prisma.schemeWeekSuggestion.findMany({
      where: { schoolId, schemeId, ...(!isAdmin && !lead ? { authorTeacherId: teacherId ?? '-' } : {}) },
      orderBy: [{ resolvedAt: 'asc' }, { createdAt: 'desc' }],
      include: { week: { select: { weekNumber: true, topic: true } } },
      take: 200,
    });
    const authors = await this.prisma.teacher.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.authorTeacherId))] } },
      select: { id: true, firstName: true, lastName: true },
    });
    const name = new Map(authors.map((a) => [a.id, `${a.firstName} ${a.lastName}`.trim()]));
    return {
      canResolve: isAdmin || lead,
      suggestions: rows.map((r) => ({
        id: r.id,
        weekId: r.weekId,
        weekNumber: r.week.weekNumber,
        weekTopic: r.week.topic,
        note: r.note,
        author: name.get(r.authorTeacherId) ?? 'A teacher',
        createdAt: r.createdAt,
        resolvedAt: r.resolvedAt,
        resolution: r.resolution,
      })),
    };
  }

  /** The lead or an admin closes a suggestion, saying what was done */
  async resolve(user: UserWithContext, schoolId: string, id: string, resolution?: string) {
    const row = await this.prisma.schemeWeekSuggestion.findFirst({ where: { id, schoolId }, select: { id: true, schemeId: true } });
    if (!row) throw new NotFoundException('Suggestion not found');
    await this.assertMayEditScheme(user, schoolId, row.schemeId);
    return this.prisma.schemeWeekSuggestion.update({
      where: { id },
      data: { resolvedAt: new Date(), resolvedBy: user.id, resolution: resolution?.trim().slice(0, 500) || null },
    });
  }
}
