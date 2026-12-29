import { Injectable, BadRequestException, forwardRef, Inject } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { ImportSummaryDto } from './dto/bulk-import.dto';
import { Workbook } from 'exceljs';
import { Readable } from 'stream';
import { StudentAdmissionService, normalizeGender } from '../students/student-admission.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { REVIEW_CAPS, isUnderReview } from '../common/review/school-review';
import { PHONE_MESSAGE, PHONE_PATTERN, normalizePhoneNg, sanitizeString } from '../common/utils/sanitize.util';

type Raw = Record<string, string>;

/** One spreadsheet row after checking: ready to import, or the reasons it can't be. */
export interface CheckedRow {
  row: number;
  name: string;
  className: string | null;
  email: string | null;
  ok: boolean;
  problems: string[];
  notes: string[];
  /** Filled when ok: what the import will send */
  data?: {
    firstName: string;
    lastName: string;
    middleName?: string;
    dateOfBirth: string;
    gender: string;
    classArmId: string;
    email: string;
    nationality: string;
    state: string;
    raw: Raw;
  };
}

export interface ImportPreview {
  totalRows: number;
  ready: number;
  withProblems: number;
  /** How many more students the plan (or the review cap) allows; null when unlimited */
  room: number | null;
  rows: CheckedRow[];
}

const REQUIRED: Array<[string, string]> = [
  ['firstName', 'first name'],
  ['lastName', 'last name'],
  ['dateOfBirth', 'date of birth'],
  ['class', 'class'],
  ['gender', 'gender'],
  ['email', 'email'],
  ['parentPhone', 'parent phone'],
  ['nationality', 'nationality'],
  ['state', 'state'],
];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const squash = (s: string) => s.toLowerCase().replace(/[\s._-]+/g, '');

/**
 * Column headings as schools write them ("First Name", "Surname", "DOB", "Guardian phone"),
 * squashed, mapped to the fields the import reads. Anything else is kept as typed.
 */
const HEADER_ALIASES: Record<string, string[]> = {
  firstName: ['firstname', 'first', 'givenname', 'forename'],
  lastName: ['lastname', 'surname', 'familyname', 'last'],
  middleName: ['middlename', 'othername', 'othernames', 'middle'],
  dateOfBirth: ['dateofbirth', 'dob', 'birthdate', 'birthday', 'dateofbirthddmmyyyy'],
  class: ['class', 'classlevel', 'level', 'classname', 'form', 'grade'],
  classArm: ['classarm', 'arm', 'stream'],
  gender: ['gender', 'sex'],
  email: ['email', 'emailaddress', 'studentemail'],
  phone: ['phone', 'studentphone', 'phonenumber'],
  nationality: ['nationality', 'country'],
  state: ['state', 'stateoforigin'],
  parentName: ['parentname', 'guardianname', 'parentorguardianname', 'parentguardianname', 'parent', 'guardian'],
  parentPhone: ['parentphone', 'guardianphone', 'parentphonenumber', 'guardianphonenumber', 'parentguardianphone', 'parentmobile'],
  parentEmail: ['parentemail', 'guardianemail', 'parentguardianemail'],
  parentRelationship: ['parentrelationship', 'relationship', 'relation'],
  bloodGroup: ['bloodgroup', 'bloodtype'],
  allergies: ['allergies', 'allergy'],
  medications: ['medications', 'medication', 'medicine'],
  emergencyContact: ['emergencycontact', 'emergencycontactname'],
  emergencyContactPhone: ['emergencycontactphone', 'emergencyphone'],
  medicalNotes: ['medicalnotes', 'healthnotes', 'notes'],
};
const HEADER_KEY = new Map<string, string>(
  Object.entries(HEADER_ALIASES).flatMap(([key, names]) => [...names, squash(key)].map((n) => [n, key] as [string, string])),
);
export const canonicalHeader = (h: string) => HEADER_KEY.get(squash(h)) ?? h;

/** A name a spreadsheet could run as a formula (=, +, -, @) or that carries markup */
const unsafeName = (v: string) => /^[=+\-@]/.test(v) || /[<>]/.test(v);

/**
 * A date of birth as schools type it: 2014-05-03, 03/05/2014 or 3-5-2014 (day first, as in
 * Nigeria). Returns YYYY-MM-DD, or null when it isn't a real date.
 */
export function parseBirthDate(input: string): string | null {
  const s = input.trim();
  let y: number, m: number, d: number;
  let match = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (match) [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else if ((match = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/))) [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else {
    const t = Date.parse(s); // e.g. "3 May 2014", or Excel's own date text
    if (Number.isNaN(t)) return null;
    const dt = new Date(t);
    [y, m, d] = [dt.getFullYear(), dt.getMonth() + 1, dt.getDate()];
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

@Injectable()
export class OnboardingService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => StudentAdmissionService))
    private readonly studentAdmissionService: StudentAdmissionService,
    private readonly subscriptions: SubscriptionsService,
  ) {}

  private async readRows(file: Express.Multer.File): Promise<Raw[]> {
    if (!file) throw new BadRequestException('File is required');
    const rows: Raw[] = [];
    try {
      const workbook = new Workbook();
      const ext = file.originalname.split('.').pop()?.toLowerCase();
      if (ext === 'csv') await workbook.csv.read(Readable.from(file.buffer));
      else await workbook.xlsx.load(file.buffer as any);
      const sheet = workbook.getWorksheet(1);
      if (!sheet) return rows;
      const headers: string[] = [];
      sheet.getRow(1).eachCell((cell, col) => {
        headers[col] = canonicalHeader(cell.text.trim());
      });
      sheet.eachRow((row, n) => {
        if (n === 1) return;
        const data: Raw = {};
        row.eachCell((cell, col) => {
          if (headers[col]) data[headers[col]] = cell.text.trim();
        });
        if (Object.values(data).some((v) => v)) rows.push(data);
      });
    } catch {
      throw new BadRequestException('That file could not be read. Save it as CSV or Excel (.xlsx) and try again.');
    }
    if (rows.length > 2000) throw new BadRequestException('Import at most 2,000 students at a time. Split the file and try again.');
    return rows;
  }

  /**
   * Checks every row before anything is written: required fields, dates, gender, emails (in the
   * file and already on Schoolbud), the class and arm, arm capacity and the plan's student limit.
   */
  private async checkRows(schoolId: string, raws: Raw[]): Promise<ImportPreview> {
    const emails = [...new Set(raws.map((r) => (r.email ?? '').trim().toLowerCase()).filter(Boolean))];
    const [levels, taken, limit, reviewing, enrolled] = await Promise.all([
      this.prisma.classLevel.findMany({
        where: { schoolId, isActive: true },
        select: {
          id: true,
          name: true,
          code: true,
          classArms: {
            where: { isActive: true },
            select: { id: true, name: true, academicYear: true, capacity: true, _count: { select: { enrollments: { where: { isActive: true } } } } },
          },
        },
      }),
      emails.length
        ? this.prisma.user.findMany({ where: { email: { in: emails, mode: 'insensitive' } }, select: { email: true } })
        : Promise.resolve([]),
      this.subscriptions.checkStudentLimit(schoolId),
      isUnderReview(this.prisma, schoolId),
      this.prisma.enrollment.count({ where: { schoolId, isActive: true } }),
    ]);
    const takenEmails = new Set(taken.map((u) => (u.email ?? '').toLowerCase()));
    const levelByName = new Map<string, (typeof levels)[number]>();
    for (const l of levels) {
      levelByName.set(squash(l.name), l);
      if (l.code) levelByName.set(squash(l.code), l);
    }

    let room: number | null = limit.maxAllowed === -1 ? null : Math.max(0, limit.maxAllowed - limit.currentCount);
    if (reviewing) room = Math.min(room ?? Infinity, Math.max(0, REVIEW_CAPS.students - enrolled));

    const seenEmails = new Map<string, number>();
    const armUse = new Map<string, number>();
    let readyCount = 0;
    const rows: CheckedRow[] = raws.map((raw, i) => {
      const row = i + 2;
      const get = (k: string) => (raw[k] ?? '').trim();
      const classText = get('class') || get('classLevel');
      let armText = get('classArm') || get('arm');
      const r: CheckedRow = {
        row,
        name: [get('firstName'), get('lastName')].filter(Boolean).join(' ') || '(no name)',
        className: classText ? `${classText}${armText ? ` ${armText}` : ''}` : null,
        email: get('email') || null,
        ok: false,
        problems: [],
        notes: [],
      };

      const missing = REQUIRED.filter(([k]) => !(k === 'class' ? classText : get(k))).map(([, label]) => label);
      if (missing.length) r.problems.push(`Missing ${missing.join(', ')}`);

      for (const [k, label] of [['firstName', 'First name'], ['middleName', 'Middle name'], ['lastName', 'Last name'], ['parentName', 'Parent name']] as const) {
        if (get(k) && unsafeName(get(k))) r.problems.push(`${label} "${get(k)}" can't start with = + - @ or contain < >`);
      }
      const parentPhone = get('parentPhone') ? normalizePhoneNg(get('parentPhone')) : undefined;
      if (get('parentPhone') && (!parentPhone || !PHONE_PATTERN.test(parentPhone))) r.problems.push(`Parent phone "${get('parentPhone')}": ${PHONE_MESSAGE}`);
      const phone = get('phone') ? normalizePhoneNg(get('phone')) : undefined;
      if (get('phone') && (!phone || !PHONE_PATTERN.test(phone))) r.problems.push(`Phone "${get('phone')}": ${PHONE_MESSAGE}`);

      const dob = get('dateOfBirth') ? parseBirthDate(get('dateOfBirth')) : null;
      if (get('dateOfBirth') && !dob) r.problems.push(`"${get('dateOfBirth')}" is not a date. Use 2014-05-03 or 03/05/2014`);
      if (dob) {
        const age = (Date.now() - Date.parse(dob)) / (365.25 * 86_400_000);
        if (age < 1 || age > 40) r.problems.push(`Date of birth ${dob} gives an age of ${Math.floor(age)}. Check the year`);
      }

      const gender = get('gender') ? normalizeGender(get('gender')) : null;
      if (get('gender') && !gender) r.problems.push(`Gender "${get('gender')}" should be Male or Female`);

      const email = get('email').toLowerCase();
      if (email) {
        if (!EMAIL.test(email)) r.problems.push(`"${get('email')}" is not an email address`);
        else if (takenEmails.has(email)) r.problems.push(`${email} is already on Schoolbud. Admit them with a transfer code instead`);
        else if (seenEmails.has(email)) r.problems.push(`Same email as row ${seenEmails.get(email)}`);
        else seenEmails.set(email, row);
      }

      let armId: string | null = null;
      if (classText) {
        let level = levelByName.get(squash(classText));
        // "Primary 1 A" in one column: the last word is the arm
        if (!level && !armText) {
          const m = classText.match(/^(.*\S)\s+(\S+)$/);
          const lv = m ? levelByName.get(squash(m[1])) : undefined;
          if (lv && m) {
            level = lv;
            armText = m[2];
          }
        }
        if (!level) {
          r.problems.push(`No class called "${classText}". Use a name from Classes, e.g. ${levels.slice(0, 3).map((l) => l.name).join(', ')}`);
        } else {
          // The arms of the latest academic year at this level
          const year = level.classArms.map((a) => a.academicYear).sort().pop();
          const arms = level.classArms.filter((a) => a.academicYear === year).sort((a, b) => a.name.localeCompare(b.name));
          const arm = armText ? arms.find((a) => squash(a.name) === squash(armText)) : arms.length === 1 ? arms[0] : undefined;
          if (!arms.length) r.problems.push(`${level.name} has no arms yet. Add one under Classes first`);
          else if (!arm && armText) r.problems.push(`${level.name} has no arm "${armText}". Arms: ${arms.map((a) => a.name).join(', ')}`);
          else if (!arm) r.problems.push(`${level.name} has ${arms.length} arms. Say which in a classArm column (${arms.map((a) => a.name).join(', ')})`);
          else {
            armId = arm.id;
            r.className = `${level.name} ${arm.name}`;
            if (!armText) r.notes.push(`Placed in ${level.name} ${arm.name}, the only arm`);
            const used = (armUse.get(arm.id) ?? 0) + 1;
            if (arm.capacity !== null && arm._count.enrollments + used > arm.capacity) {
              r.problems.push(`${level.name} ${arm.name} is full (${arm.capacity} places)`);
            } else armUse.set(arm.id, used);
          }
        }
      }

      if (!r.problems.length && room !== null && readyCount >= room) {
        r.problems.push(reviewing ? 'Over the limit while your school is under review' : 'Over your plan’s student limit');
      }

      if (!r.problems.length && armId && dob && gender) {
        r.ok = true;
        readyCount++;
        r.data = {
          firstName: sanitizeString(get('firstName'), 100),
          lastName: sanitizeString(get('lastName'), 100),
          middleName: sanitizeString(get('middleName'), 100, true),
          dateOfBirth: dob,
          gender,
          classArmId: armId,
          email,
          nationality: sanitizeString(get('nationality'), 100),
          state: sanitizeString(get('state'), 100),
          raw,
        };
      }
      return r;
    });

    return { totalRows: rows.length, ready: readyCount, withProblems: rows.length - readyCount, room, rows };
  }

  /** Checks the file and shows what would happen, writing nothing. */
  async previewImport(file: Express.Multer.File, schoolId: string): Promise<ImportPreview> {
    const preview = await this.checkRows(schoolId, await this.readRows(file));
    // The data each row would send stays on the server
    return { ...preview, rows: preview.rows.map(({ data: _data, ...r }) => r) };
  }

  /** Imports the rows that pass the checks; the rest come back with the reason. */
  async bulkImport(file: Express.Multer.File, tenantId: string): Promise<ImportSummaryDto> {
    const checked = await this.checkRows(tenantId, await this.readRows(file));
    const summary: ImportSummaryDto = { totalRows: checked.totalRows, successCount: 0, errorCount: 0, generatedUids: [], errors: [] };

    for (const r of checked.rows) {
      if (!r.ok || !r.data) {
        summary.errors.push({ row: r.row, error: r.problems.join('. ') });
        summary.errorCount++;
        continue;
      }
      const { raw, ...d } = r.data;
      const opt = (k: string) => (raw[k] ? String(raw[k]).trim() : undefined);
      try {
        const result = await this.studentAdmissionService.addStudent(tenantId, {
          ...d,
          phone: opt('phone') ? normalizePhoneNg(opt('phone')) : undefined,
          parentName: sanitizeString(opt('parentName'), 200, true) ?? 'Parent or guardian',
          parentPhone: normalizePhoneNg(String(raw.parentPhone)) ?? String(raw.parentPhone).trim(),
          parentEmail: opt('parentEmail'),
          parentRelationship: sanitizeString(opt('parentRelationship'), 50, true) ?? 'Guardian',
          bloodGroup: sanitizeString(opt('bloodGroup'), 10, true),
          allergies: sanitizeString(opt('allergies'), 500, true),
          medications: sanitizeString(opt('medications'), 500, true),
          emergencyContact: sanitizeString(opt('emergencyContact'), 200, true),
          emergencyContactPhone: opt('emergencyContactPhone') ? normalizePhoneNg(opt('emergencyContactPhone')) : undefined,
          medicalNotes: sanitizeString(opt('medicalNotes'), 1000, true),
        });
        summary.successCount++;
        if (result.publicId) summary.generatedUids.push(result.publicId);
      } catch (error: any) {
        summary.errors.push({ row: r.row, error: error.message || 'Unknown error' });
        summary.errorCount++;
      }
    }
    return summary;
  }
}
