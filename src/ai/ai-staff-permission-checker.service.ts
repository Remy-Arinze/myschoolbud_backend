import { ForbiddenException, Injectable } from '@nestjs/common';
import {
  AdminAccessTier,
  PermissionResource,
  PermissionType,
  hasPrincipalAccess,
} from '../schools/dto/permission.dto';
import { PrismaService } from '../database/prisma.service';
import { STUDENT_SAFETY_INSIGHT } from './lois-insight-access';
import {
  ALL_LOIS_INSIGHT_TYPES,
  INSIGHT_ACCESS,
  isLoisInsightType,
  type LoisInsightType,
} from './lois-insight-access';
import {
  ADMIN_GRAPH_WORKERS,
  TEACHER_GRAPH_WORKERS,
  WORKER_TOOL_NAMES,
  type LoisWorker,
} from './lois-workers';

/**
 * Students get only these tools (an allowlist, so a tool added later stays closed to students until
 * someone decides it is safe for them).
 */
const STUDENT_ALLOWED_TOOLS = [
  'search_semantic',
  'get_scheme_of_work',
  'get_timetable',
  'generate_lesson_plan',
  'generate_quiz',
  'generate_flashcards',
  'generate_summary',
];

const TEACHER_BLOCKED_TOOLS = [
  'list_lois_insights',
  'get_teaching_load',
  'list_fee_debtors',
  'list_admissions',
  'propose_timetable',
  'propose_scheme',
  'apply_pending_plans',
  'get_scheme_setup',
  'prepare_term_schemes',
];

/**
 * Hierarchical staff permission checks (aligned with {@link PermissionGuard}).
 * Used by Lois tool execution so school admins cannot bypass route intent via the model.
 */
@Injectable()
export class AiStaffPermissionCheckerService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Enforces staff permissions for Lois agent tools (school admins).
   * Teachers and students are handled separately; SUPER_ADMIN is allowed for all tools.
   */
  async assertLoisToolAllowed(params: {
    toolName: string;
    userRole?: string;
    userId?: string;
    schoolId?: string;
  }): Promise<void> {
    const { toolName, userRole, userId, schoolId } = params;

    if (userRole === 'SUPER_ADMIN') {
      return;
    }
    if (userRole === 'TEACHER') {
      if (TEACHER_BLOCKED_TOOLS.includes(toolName)) {
        throw new ForbiddenException(
          toolName === 'list_lois_insights'
            ? 'School insights are available to school administrators.'
            : 'This assistant action is available to school administrators.',
        );
      }
      return;
    }
    if (userRole === 'STUDENT') {
      if (!STUDENT_ALLOWED_TOOLS.includes(toolName)) {
        throw new ForbiddenException('This assistant action is not available for students.');
      }
      return;
    }
    if (userRole !== 'SCHOOL_ADMIN' || !userId || !schoolId) {
      throw new ForbiddenException('School context is required for this assistant action.');
    }

    const admin = await this.prisma.schoolAdmin.findFirst({
      where: { userId, schoolId },
      select: { id: true, role: true, accessTier: true },
    });
    if (!admin) {
      throw new ForbiddenException('School admin profile not found for this school.');
    }
    if (hasPrincipalAccess(admin)) {
      return;
    }

    const id = admin.id;
    switch (toolName) {
      case 'search_semantic':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.OVERVIEW, PermissionType.READ))) {
          throw new ForbiddenException('You need Overview (read) access to search the knowledge base.');
        }
        return;
      case 'get_school_stats':
        if (
          !(await this.schoolAdminHasAny(id, [
            { resource: PermissionResource.OVERVIEW, type: PermissionType.READ },
            { resource: PermissionResource.ANALYTICS, type: PermissionType.READ },
          ]))
        ) {
          throw new ForbiddenException(
            'You need Overview or Analytics (read) access to view school statistics.',
          );
        }
        return;
      case 'list_lois_insights':
        // Any school admin may call this; results are filtered to types they can see.
        return;
      case 'list_students':
      case 'get_student_overview':
      case 'get_guardians':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.STUDENTS, PermissionType.READ))) {
          throw new ForbiddenException('You need Students (read) access to look up student records.');
        }
        return;
      case 'list_classes':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.CLASSES, PermissionType.READ))) {
          throw new ForbiddenException('You need Classes (read) access to list classes.');
        }
        return;
      case 'list_staff':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.STAFF, PermissionType.READ))) {
          throw new ForbiddenException('You need Staff (read) access to list staff.');
        }
        return;
      case 'get_teaching_load':
        if (
          !(await this.schoolAdminHasAny(id, [
            { resource: PermissionResource.SUBJECTS, type: PermissionType.READ },
            { resource: PermissionResource.TIMETABLES, type: PermissionType.READ },
            { resource: PermissionResource.STAFF, type: PermissionType.READ },
          ]))
        ) {
          throw new ForbiddenException('You need Subjects, Timetables, or Staff (read) to see teaching loads.');
        }
        return;
      case 'who_teaches':
        if (
          !(await this.schoolAdminHasAny(id, [
            { resource: PermissionResource.STAFF, type: PermissionType.READ },
            { resource: PermissionResource.CLASSES, type: PermissionType.READ },
            { resource: PermissionResource.TIMETABLES, type: PermissionType.READ },
          ]))
        ) {
          throw new ForbiddenException('You need Staff, Classes, or Timetables (read) to look up who teaches.');
        }
        return;
      case 'get_class_performance':
      case 'get_academic_risk_summary':
        if (
          !(await this.schoolAdminHasAny(id, [
            { resource: PermissionResource.GRADES, type: PermissionType.READ },
            { resource: PermissionResource.ANALYTICS, type: PermissionType.READ },
          ]))
        ) {
          throw new ForbiddenException(
            'You need Grades or Analytics (read) access to view academic performance.',
          );
        }
        return;
      case 'get_scheme_of_work':
        if (
          !(await this.schoolAdminHasAny(id, [
            { resource: PermissionResource.SCHEME_OF_WORK, type: PermissionType.READ },
            { resource: PermissionResource.CURRICULUM, type: PermissionType.READ },
          ]))
        ) {
          throw new ForbiddenException('You need Curriculum or Scheme of Work (read) access.');
        }
        return;
      case 'get_now_in_class':
      case 'get_timetable':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.TIMETABLES, PermissionType.READ))) {
          throw new ForbiddenException('You need Timetables (read) access to view the timetable.');
        }
        return;
      case 'list_fee_debtors':
        if (
          !(await this.schoolAdminHasAny(id, [{ resource: PermissionResource.BURSARY, type: PermissionType.READ }]))
        ) {
          throw new ForbiddenException('You need Bursary (read) access to see who owes fees.');
        }
        return;
      case 'list_admissions':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.ADMISSIONS, PermissionType.READ))) {
          throw new ForbiddenException('You need Admissions (read) access to view applications.');
        }
        return;
      case 'get_calendar':
        if (
          !(await this.schoolAdminHasAny(id, [
            { resource: PermissionResource.EVENTS, type: PermissionType.READ },
            { resource: PermissionResource.CALENDAR, type: PermissionType.READ },
          ]))
        ) {
          throw new ForbiddenException('You need Calendar or Events (read) access.');
        }
        return;
      case 'get_attendance_summary':
        if (
          !(await this.schoolAdminHasAny(id, [
            { resource: PermissionResource.STUDENTS, type: PermissionType.READ },
            { resource: PermissionResource.ANALYTICS, type: PermissionType.READ },
          ]))
        ) {
          throw new ForbiddenException('You need Students or Analytics (read) access for attendance.');
        }
        return;
      case 'draft_parent_message':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.STUDENTS, PermissionType.READ))) {
          throw new ForbiddenException('You need Students (read) access to draft parent messages.');
        }
        return;
      case 'inspect_scheduling_context':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.TIMETABLES, PermissionType.READ))) {
          throw new ForbiddenException('You need Timetables (read) access to inspect scheduling.');
        }
        return;
      case 'inspect_curriculum_options':
        if (
          !(await this.schoolAdminHasAny(id, [
            { resource: PermissionResource.CURRICULUM, type: PermissionType.READ },
            { resource: PermissionResource.SCHEME_OF_WORK, type: PermissionType.READ },
          ]))
        ) {
          throw new ForbiddenException('You need Curriculum or Scheme of Work (read) access.');
        }
        return;
      case 'propose_timetable':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.TIMETABLES, PermissionType.WRITE))) {
          throw new ForbiddenException('You need Timetables (write) access to propose a timetable.');
        }
        return;
      case 'get_scheme_setup':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.SCHEME_OF_WORK, PermissionType.READ))) {
          throw new ForbiddenException('You need Scheme of Work (read) access to see where schemes stand.');
        }
        return;
      case 'prepare_term_schemes':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.SCHEME_OF_WORK, PermissionType.WRITE))) {
          throw new ForbiddenException('You need Scheme of Work (write) access to prepare schemes.');
        }
        return;
      case 'propose_scheme':
        if (
          !(await this.schoolAdminHasAny(id, [
            { resource: PermissionResource.CURRICULUM, type: PermissionType.WRITE },
            { resource: PermissionResource.SCHEME_OF_WORK, type: PermissionType.WRITE },
          ]))
        ) {
          throw new ForbiddenException('You need Curriculum or Scheme of Work (write) access to propose a scheme.');
        }
        return;
      case 'apply_pending_plans':
        if (
          !(await this.schoolAdminHasAny(id, [
            { resource: PermissionResource.TIMETABLES, type: PermissionType.WRITE },
            { resource: PermissionResource.CURRICULUM, type: PermissionType.WRITE },
            { resource: PermissionResource.SCHEME_OF_WORK, type: PermissionType.WRITE },
          ]))
        ) {
          throw new ForbiddenException(
            'You need Timetables, Curriculum, or Scheme of Work (write) access to apply a Lois plan.',
          );
        }
        return;
      case 'grade_essay':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.GRADES, PermissionType.READ))) {
          throw new ForbiddenException('You need Grades (read) access to use essay grading.');
        }
        return;
      case 'generate_lesson_plan':
      case 'generate_quiz':
      case 'generate_flashcards':
      case 'generate_summary':
      case 'generate_assessment':
        if (!(await this.schoolAdminHasPermission(id, PermissionResource.CURRICULUM, PermissionType.READ))) {
          throw new ForbiddenException('You need Curriculum (read) access to generate this content.');
        }
        return;
      default:
        throw new ForbiddenException('This assistant action is not available with your current access.');
    }
  }

  /** WRITE check for HTTP apply of a stored Lois plan (not a chat tool). */
  async assertLoisPlanWrite(params: {
    kind: 'TIMETABLE' | 'SCHEME';
    userRole?: string;
    userId?: string;
    schoolId?: string;
  }): Promise<void> {
    const { kind, userRole, userId, schoolId } = params;
    if (userRole === 'SUPER_ADMIN') return;
    if (userRole === 'TEACHER' || userRole === 'STUDENT') {
      throw new ForbiddenException('Applying a Lois plan is available to school administrators.');
    }
    if (userRole !== 'SCHOOL_ADMIN' || !userId || !schoolId) {
      throw new ForbiddenException('School context is required to apply this plan.');
    }

    const admin = await this.prisma.schoolAdmin.findFirst({
      where: { userId, schoolId },
      select: { id: true, role: true, accessTier: true },
    });
    if (!admin) {
      throw new ForbiddenException('School admin profile not found for this school.');
    }
    if (hasPrincipalAccess(admin)) return;

    if (kind === 'TIMETABLE') {
      if (!(await this.schoolAdminHasPermission(admin.id, PermissionResource.TIMETABLES, PermissionType.WRITE))) {
        throw new ForbiddenException('You need Timetables (write) access to apply this timetable.');
      }
      return;
    }

    if (
      !(await this.schoolAdminHasAny(admin.id, [
        { resource: PermissionResource.CURRICULUM, type: PermissionType.WRITE },
        { resource: PermissionResource.SCHEME_OF_WORK, type: PermissionType.WRITE },
      ]))
    ) {
      throw new ForbiddenException('You need Curriculum or Scheme of Work (write) access to apply this scheme.');
    }
  }

  async schoolAdminHasPermission(
    adminId: string,
    resource: PermissionResource,
    requiredType: PermissionType,
  ): Promise<boolean> {
    const hasAdminOnResource = await this.prisma.staffPermission.findFirst({
      where: {
        adminId,
        permission: { resource, type: PermissionType.ADMIN },
      },
    });
    if (hasAdminOnResource) return true;

    const allowedTypes: PermissionType[] = [PermissionType.ADMIN];
    if (requiredType === PermissionType.WRITE) {
      allowedTypes.push(PermissionType.WRITE);
    } else if (requiredType === PermissionType.READ) {
      allowedTypes.push(PermissionType.WRITE, PermissionType.READ);
    }

    const row = await this.prisma.staffPermission.findFirst({
      where: {
        adminId,
        permission: { resource, type: { in: allowedTypes } },
      },
    });
    return !!row;
  }

  async schoolAdminHasAny(
    adminId: string,
    alternatives: { resource: PermissionResource; type: PermissionType }[],
  ): Promise<boolean> {
    for (const alt of alternatives) {
      if (await this.schoolAdminHasPermission(adminId, alt.resource, alt.type)) {
        return true;
      }
    }
    return false;
  }

  async canSeeInsightType(
    admin: { id: string; accessTier?: AdminAccessTier | string | null },
    type: string,
  ): Promise<boolean> {
    if (!isLoisInsightType(type)) return false;
    if (hasPrincipalAccess(admin)) return true;
    return this.schoolAdminHasAny(admin.id, INSIGHT_ACCESS[type]);
  }

  /**
   * Insight types this user is allowed to see for a school.
   * Principals and super admins see every type; others match staff permissions.
   */
  async allowedInsightTypes(
    userId: string | undefined,
    schoolId: string | undefined,
    userRole?: string,
  ): Promise<LoisInsightType[]> {
    if (userRole === 'SUPER_ADMIN') {
      return [...ALL_LOIS_INSIGHT_TYPES];
    }
    if (userRole !== 'SCHOOL_ADMIN' || !userId || !schoolId) {
      return [];
    }

    const admin = await this.prisma.schoolAdmin.findFirst({
      where: { userId, schoolId },
      select: { id: true, role: true, accessTier: true },
    });
    if (!admin) return [];
    if (hasPrincipalAccess(admin)) {
      return [...ALL_LOIS_INSIGHT_TYPES];
    }

    const allowed: LoisInsightType[] = [];
    for (const type of ALL_LOIS_INSIGHT_TYPES) {
      if (await this.schoolAdminHasAny(admin.id, INSIGHT_ACCESS[type])) {
        allowed.push(type);
      }
    }
    return allowed;
  }

  /**
   * Heads-up types this person may open on the Overview and in the Lois briefing: the permission-based
   * types, plus Bud's safety reports for the school's safety contact, principals and owner only.
   * Not used for Lois chat tools, so a child's words never enter a Lois conversation.
   */
  async insightTypesForViewer(userId: string | undefined, schoolId: string | undefined, userRole?: string): Promise<string[]> {
    const types: string[] = await this.allowedInsightTypes(userId, schoolId, userRole);
    if (!userId || !schoolId || userRole !== 'SCHOOL_ADMIN') return types;
    const [school, admin] = await Promise.all([
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { safeguardingLeadUserId: true } }),
      this.prisma.schoolAdmin.findFirst({ where: { userId, schoolId }, select: { accessTier: true, isOwner: true } }),
    ]);
    const safety = school?.safeguardingLeadUserId === userId || !!admin?.isOwner || (!!admin && hasPrincipalAccess(admin));
    return safety ? [...types, STUDENT_SAFETY_INSIGHT] : types;
  }

  /** School-admin user ids who should be notified for a given insight type. */
  async getAdminUserIdsForInsightType(schoolId: string, type: LoisInsightType): Promise<string[]> {
    const admins = await this.prisma.schoolAdmin.findMany({
      where: { schoolId },
      select: { id: true, userId: true, role: true, accessTier: true },
    });

    const userIds: string[] = [];
    for (const admin of admins) {
      if (await this.canSeeInsightType(admin, type)) {
        userIds.push(admin.userId);
      }
    }
    return userIds;
  }

  /**
   * Workers this user may have compiled into the Lois graph.
   * Omits desks (curator, finance, …) whose tools would all fail permission checks.
   */
  async resolveAllowedWorkers(params: {
    userRole?: string;
    userId?: string;
    schoolId?: string;
  }): Promise<LoisWorker[]> {
    const { userRole, userId, schoolId } = params;

    if (userRole === 'STUDENT') return [];
    if (userRole === 'TEACHER') return [...TEACHER_GRAPH_WORKERS];
    if (userRole === 'SUPER_ADMIN') return [...ADMIN_GRAPH_WORKERS];
    if (userRole !== 'SCHOOL_ADMIN' || !userId || !schoolId) return [];

    const allowed: LoisWorker[] = [];
    for (const worker of ADMIN_GRAPH_WORKERS) {
      if (await this.workerHasAnyPermittedTool(WORKER_TOOL_NAMES[worker], userRole, userId, schoolId)) {
        allowed.push(worker);
      }
    }
    return allowed;
  }

  /**
   * Attach only tools this user may call. Unknown school-admin tools are denied.
   * Principals still pass every named tool via {@link assertLoisToolAllowed}.
   */
  async filterAllowedToolNames(params: {
    toolNames: readonly string[];
    userRole?: string;
    userId?: string;
    schoolId?: string;
  }): Promise<string[]> {
    const allowed: string[] = [];
    for (const toolName of params.toolNames) {
      try {
        await this.assertLoisToolAllowed({
          toolName,
          userRole: params.userRole,
          userId: params.userId,
          schoolId: params.schoolId,
        });
        allowed.push(toolName);
      } catch {
        // omit tools this admin cannot use
      }
    }
    return allowed;
  }

  async getSchoolAdminScope(
    userId?: string,
    schoolId?: string,
  ): Promise<{
    adminId: string;
    role: string;
    accessTier: AdminAccessTier;
    schoolType: string | null;
  } | null> {
    if (!userId || !schoolId) return null;
    const admin = await this.prisma.schoolAdmin.findFirst({
      where: { userId, schoolId },
      select: { id: true, role: true, accessTier: true, schoolType: true },
    });
    if (!admin) return null;
    return {
      adminId: admin.id,
      role: admin.role,
      accessTier: admin.accessTier,
      schoolType: admin.schoolType,
    };
  }

  /**
   * Callable for any school admin (results are filtered), but must not compile a desk by itself.
   */
  private static readonly DESK_COMPILE_IGNORE = new Set(['list_lois_insights']);

  private async workerHasAnyPermittedTool(
    toolNames: readonly string[],
    userRole: string,
    userId: string,
    schoolId: string,
  ): Promise<boolean> {
    for (const toolName of toolNames) {
      if (AiStaffPermissionCheckerService.DESK_COMPILE_IGNORE.has(toolName)) continue;
      try {
        await this.assertLoisToolAllowed({ toolName, userRole, userId, schoolId });
        return true;
      } catch {
        // try next tool in the desk
      }
    }
    return false;
  }
}
