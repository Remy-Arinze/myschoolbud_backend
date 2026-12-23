import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AdminService } from './admins/admin.service';
import { TeacherService } from './teachers/teacher.service';
import { StaffImportSummaryDto } from '../dto/staff-bulk-import.dto';
import { UserWithContext } from '../../auth/types/user-with-context.type';
import { SubscriptionsService } from '../../subscriptions/subscriptions.service';
import { REVIEW_CAPS, isUnderReview } from '../../common/review/school-review';
import { Workbook } from 'exceljs';
import { Readable } from 'stream';
import { sanitizeString, sanitizeOptionalString, sanitizeEmail, sanitizePhone } from '../../common/utils/sanitize.util';

type Raw = Record<string, string>;

export interface StaffCheckedRow {
  row: number;
  name: string;
  type: 'teacher' | 'admin' | null;
  email: string | null;
  /** What they'll be: "Teacher · Mathematics, Physics", "Admin · Bursar" */
  summary: string | null;
  ok: boolean;
  problems: string[];
  notes: string[];
  data?: {
    type: 'teacher' | 'admin';
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    role?: string;
    roleTemplateId?: string;
    subject?: string;
    subjectIds?: string[];
    classArmId?: string;
    employeeId?: string;
    isTemporary?: boolean;
  };
}

export interface StaffImportPreview {
  totalRows: number;
  ready: number;
  withProblems: number;
  rows: StaffCheckedRow[];
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const squash = (s: string) => s.toLowerCase().replace(/[\s._-]+/g, '');
const words = (s: string) =>
  s
    .toLowerCase()
    .split(' ')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
const digits = (s: string) => s.replace(/\D/g, '').slice(-10);

/**
 * Staff import: every row is checked first (and can be previewed without adding anyone), then
 * only the rows that pass are added through the same paths as adding one person by hand.
 */
@Injectable()
export class StaffImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly adminService: AdminService,
    private readonly teacherService: TeacherService,
    private readonly subscriptions: SubscriptionsService,
  ) {}

  private async readRows(file: Express.Multer.File): Promise<Raw[]> {
    if (!file) throw new BadRequestException('File is required');
    const ext = file.originalname.split('.').pop()?.toLowerCase();
    if (!['csv', 'xlsx'].includes(ext || '')) throw new BadRequestException('Use a CSV or Excel (.xlsx) file.');
    const rows: Raw[] = [];
    try {
      const workbook = new Workbook();
      if (ext === 'csv') await workbook.csv.read(Readable.from(file.buffer));
      else await workbook.xlsx.load(file.buffer as any);
      const sheet = workbook.getWorksheet(1);
      if (sheet) {
        const headers: string[] = [];
        sheet.getRow(1).eachCell((cell, col) => {
          headers[col] = cell.text.trim();
        });
        sheet.eachRow((row, n) => {
          if (n === 1) return;
          const data: Raw = {};
          row.eachCell((cell, col) => {
            if (headers[col]) data[headers[col]] = cell.text.trim();
          });
          if (Object.values(data).some((v) => v)) rows.push(data);
        });
      }
    } catch {
      throw new BadRequestException('That file could not be read. Save it as CSV or Excel (.xlsx) and try again.');
    }
    if (!rows.length) throw new BadRequestException('The file has no rows under the header.');
    if (rows.length > 500) throw new BadRequestException('Import at most 500 staff at a time.');
    return rows;
  }

  private async checkRows(schoolId: string, raws: Raw[], schoolType?: string): Promise<StaffImportPreview> {
    const [teachers, admins, subjects, arms, templates, teacherLimit, adminLimit, reviewing] = await Promise.all([
      this.prisma.teacher.findMany({ where: { schoolId }, select: { email: true, phone: true } }),
      this.prisma.schoolAdmin.findMany({ where: { schoolId }, select: { email: true, phone: true } }),
      this.prisma.subject.findMany({ where: { schoolId, isActive: true }, select: { id: true, name: true, code: true } }),
      this.prisma.classArm.findMany({
        where: { isActive: true, classLevel: { schoolId } },
        select: { id: true, name: true, academicYear: true, classTeacherId: true, classLevel: { select: { name: true, type: true } } },
      }),
      this.prisma.roleTemplate.findMany({ where: { OR: [{ schoolId }, { schoolId: null }] }, select: { id: true, name: true, suggestedRole: true } }),
      this.subscriptions.checkTeacherLimit(schoolId),
      this.subscriptions.checkAdminLimit(schoolId),
      isUnderReview(this.prisma, schoolId),
    ]);
    const usedEmails = new Set([...teachers, ...admins].map((s) => (s.email ?? '').toLowerCase()).filter(Boolean));
    const usedPhones = new Set([...teachers, ...admins].map((s) => digits(s.phone ?? '')).filter(Boolean));
    const subjectBy = new Map<string, (typeof subjects)[number]>();
    for (const s of subjects) {
      subjectBy.set(squash(s.name), s);
      if (s.code) subjectBy.set(squash(s.code), s);
    }
    const latestYear = arms.map((a) => a.academicYear).sort().pop();
    const armBy = new Map(arms.filter((a) => a.academicYear === latestYear).map((a) => [squash(`${a.classLevel.name}${a.name}`), a]));

    const roomFor = (l: { maxAllowed: number; currentCount: number }) => (l.maxAllowed === -1 ? Infinity : Math.max(0, l.maxAllowed - l.currentCount));
    let teacherRoom = roomFor(teacherLimit);
    let adminRoom = roomFor(adminLimit);
    let reviewRoom = reviewing ? Math.max(0, REVIEW_CAPS.staff - teachers.length - admins.length) : Infinity;

    const seenEmail = new Map<string, number>();
    const seenPhone = new Map<string, number>();
    const rows = raws.map((raw, i): StaffCheckedRow => {
      const row = i + 2;
      const get = (k: string) => (raw[k] ?? '').trim();
      const typeText = get('type').toLowerCase();
      const type = typeText === 'teacher' || typeText === 'admin' ? typeText : null;
      const firstName = words(sanitizeString(get('firstName'), 50));
      const lastName = words(sanitizeString(get('lastName'), 50));
      const email = (sanitizeEmail(get('email')) || get('email')).toLowerCase();
      const phone = sanitizePhone(get('phone')) || get('phone');
      const r: StaffCheckedRow = {
        row,
        name: [firstName, lastName].filter(Boolean).join(' ') || '(no name)',
        type,
        email: email || null,
        summary: null,
        ok: false,
        problems: [],
        notes: [],
      };

      const missing = [
        ['type', type || get('type')],
        ['first name', firstName],
        ['last name', lastName],
        ['email', email],
        ['phone', phone],
      ]
        .filter(([, v]) => !v)
        .map(([k]) => k);
      if (missing.length) r.problems.push(`Missing ${missing.join(', ')}`);
      if (get('type') && !type) r.problems.push(`Type "${get('type')}" should be teacher or admin`);

      if (email) {
        if (!EMAIL.test(email)) r.problems.push(`"${get('email')}" is not an email address`);
        else if (usedEmails.has(email)) r.problems.push(`${email} is already on your staff`);
        else if (seenEmail.has(email)) r.problems.push(`Same email as row ${seenEmail.get(email)}`);
        else seenEmail.set(email, row);
      }
      if (phone) {
        const d = digits(phone);
        if (d.length < 7) r.problems.push(`"${get('phone')}" is not a phone number`);
        else if (usedPhones.has(d)) r.problems.push(`Phone ${get('phone')} is already on your staff`);
        else if (seenPhone.has(d)) r.problems.push(`Same phone as row ${seenPhone.get(d)}`);
        else seenPhone.set(d, row);
      }

      const data: NonNullable<StaffCheckedRow['data']> = { type: type ?? 'teacher', firstName, lastName, email, phone };
      const subjectText = sanitizeOptionalString(get('subject'), 200) ?? '';

      if (type === 'admin') {
        const role = sanitizeOptionalString(get('role'), 100) ?? '';
        if (!role) r.problems.push('Missing role, e.g. Bursar or Vice Principal');
        const template = role ? templates.find((t) => squash(t.name) === squash(role) || (t.suggestedRole && squash(t.suggestedRole) === squash(role))) : undefined;
        data.role = role;
        if (template) {
          data.roleTemplateId = template.id;
          r.summary = `Admin · ${role} (${template.name} access)`;
        } else {
          r.summary = `Admin · ${role}`;
          if (role) r.notes.push('No access yet: choose what they can see on their profile');
        }
      }

      if (type === 'teacher') {
        data.employeeId = sanitizeOptionalString(get('employeeId'), 50) || undefined;
        data.isTemporary = get('isTemporary').toLowerCase() === 'true';
        // Older Primary files put the class in "subject" (e.g. Primary 1A): read it as a class only when it is one
        const subjectIsClass = !get('classArm') && schoolType === 'PRIMARY' && armBy.has(squash(subjectText));
        const classArmText = get('classArm') || (subjectIsClass ? subjectText : '');
        if (classArmText) {
          const arm = armBy.get(squash(classArmText));
          if (!arm) r.problems.push(`No class called "${classArmText}". Write it as level and arm, e.g. Primary 3 A`);
          else if (arm.classTeacherId) r.notes.push(`${arm.classLevel.name} ${arm.name} already has a class teacher; not changed`);
          else data.classArmId = arm.id;
        }
        const subjectNames = subjectIsClass ? [] : subjectText.split(',').map((s) => s.trim()).filter(Boolean);
        const found = subjectNames.map((n) => subjectBy.get(squash(n)));
        const unknown = subjectNames.filter((_, k) => !found[k]);
        if (unknown.length) r.notes.push(`Not a subject here, left out: ${unknown.join(', ')}`);
        data.subjectIds = [...new Set(found.filter(Boolean).map((s) => s!.id))];
        data.subject = subjectIsClass ? undefined : subjectText || undefined;
        const can = [...new Set(found.filter(Boolean).map((s) => s!.name))];
        r.summary = `Teacher${can.length ? ` · ${can.join(', ')}` : ''}${data.classArmId ? ` · class teacher` : ''}`;
      }

      if (!r.problems.length && type) {
        if (reviewRoom <= 0) r.problems.push('Over the staff limit while your school is under review');
        else if (type === 'teacher' && teacherRoom <= 0) r.problems.push('Over your plan’s teacher limit');
        else if (type === 'admin' && adminRoom <= 0) r.problems.push('Over your plan’s admin limit');
      }
      if (!r.problems.length && type) {
        r.ok = true;
        r.data = { ...data, type };
        reviewRoom--;
        if (type === 'teacher') teacherRoom--;
        else adminRoom--;
      }
      return r;
    });

    const ready = rows.filter((r) => r.ok).length;
    return { totalRows: rows.length, ready, withProblems: rows.length - ready, rows };
  }

  /** Checks the file and shows what would happen, adding no one. */
  async previewStaffImport(schoolId: string, file: Express.Multer.File, schoolType?: string): Promise<StaffImportPreview> {
    const p = await this.checkRows(schoolId, await this.readRows(file), schoolType);
    return { ...p, rows: p.rows.map(({ data: _d, ...r }) => r) };
  }

  /** Adds the rows that pass the checks; the rest come back with the reason. */
  async bulkImportStaff(
    schoolId: string,
    file: Express.Multer.File,
    requestingUser: UserWithContext,
    schoolType?: string,
  ): Promise<StaffImportSummaryDto> {
    const checked = await this.checkRows(schoolId, await this.readRows(file), schoolType);
    const summary: StaffImportSummaryDto = { totalRows: checked.totalRows, successCount: 0, errorCount: 0, generatedPublicIds: [], errors: [] };

    for (const r of checked.rows) {
      if (!r.ok || !r.data) {
        summary.errors.push({ row: r.row, error: r.problems.join('. ') });
        summary.errorCount++;
        continue;
      }
      const d = r.data;
      try {
        const result =
          d.type === 'teacher'
            ? await this.teacherService.addTeacher(schoolId, {
                firstName: d.firstName,
                lastName: d.lastName,
                email: d.email,
                phone: d.phone,
                subject: d.subject,
                subjectIds: d.subjectIds?.length ? d.subjectIds : undefined,
                employeeId: d.employeeId,
                isTemporary: d.isTemporary,
                schoolType,
                classArmId: d.classArmId,
              })
            : await this.adminService.addAdmin(
                schoolId,
                {
                  firstName: d.firstName,
                  lastName: d.lastName,
                  email: d.email,
                  phone: d.phone,
                  role: d.role ?? '',
                  schoolType,
                  // A role that matches a template gets its access; otherwise none until set on their profile
                  ...(d.roleTemplateId ? { roleTemplateId: d.roleTemplateId } : { permissions: [] }),
                } as any,
                requestingUser,
              );
        summary.successCount++;
        const publicId = (result as any)?.publicId || (result as any)?.data?.publicId;
        if (publicId) summary.generatedPublicIds.push(publicId);
      } catch (error: any) {
        summary.errors.push({ row: r.row, error: error.message || 'Could not be added' });
        summary.errorCount++;
      }
    }
    return summary;
  }
}
