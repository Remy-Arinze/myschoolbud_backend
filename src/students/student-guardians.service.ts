import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { normalizePhoneNg, PHONE_PATTERN, PHONE_MESSAGE } from '../common/utils/sanitize.util';
import { AddStudentGuardianDto, UpdateStudentGuardianDto } from './dto/student-guardian.dto';

export interface StudentGuardianView {
  id: string;
  firstName: string;
  lastName: string;
  phone: string;
  email: string | null;
  relationship: string;
  isPrimary: boolean;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * A student's guardians (contact records: fee bills, reminders and Bud receipts go to the primary).
 * A Parent row can be linked to children at other schools. An edit here must never change what
 * another school sees, so a shared parent is copied for this school's children before it changes.
 */
@Injectable()
export class StudentGuardiansService {
  constructor(private readonly prisma: PrismaService) {}

  private async assertStudent(schoolId: string, studentId: string) {
    const found = await this.prisma.enrollment.findFirst({
      where: { studentId, schoolId },
      select: { id: true },
    });
    if (!found) throw new NotFoundException('Student not found');
  }

  /** Stored as +234…, so the same number typed differently matches a sibling's guardian */
  private phone(raw: string): string {
    const phone = normalizePhoneNg(raw) ?? '';
    if (!PHONE_PATTERN.test(phone)) throw new BadRequestException(PHONE_MESSAGE);
    return phone;
  }

  private toView(link: { id: string; relationship: string; isPrimary: boolean; parent: { firstName: string; lastName: string; phone: string; email: string | null } }): StudentGuardianView {
    return {
      id: link.id,
      firstName: link.parent.firstName,
      lastName: link.parent.lastName,
      phone: link.parent.phone,
      email: link.parent.email,
      relationship: link.relationship,
      isPrimary: link.isPrimary,
    };
  }

  async list(schoolId: string, studentId: string): Promise<StudentGuardianView[]> {
    await this.assertStudent(schoolId, studentId);
    const links = await this.prisma.studentGuardian.findMany({
      where: { studentId },
      include: { parent: { select: { firstName: true, lastName: true, phone: true, email: true } } },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    });
    return links.map((l) => this.toView(l));
  }

  async add(schoolId: string, studentId: string, dto: AddStudentGuardianDto): Promise<StudentGuardianView[]> {
    await this.assertStudent(schoolId, studentId);
    const phone = this.phone(dto.phone);
    const email = dto.email?.trim().toLowerCase() || null;
    await this.prisma.$transaction(async (tx) => {
      const count = await tx.studentGuardian.count({ where: { studentId } });
      if (count >= 6) throw new BadRequestException('A student can have up to 6 guardians.');
      // Siblings at this school share a guardian; anyone else's record is never reused
      const sibling = await tx.parent.findFirst({
        where: {
          phone,
          students: { some: {} },
          NOT: { students: { some: { student: { enrollments: { none: { schoolId } } } } } },
        },
        select: { id: true, firstName: true, lastName: true, email: true },
      });
      const sameDetails =
        sibling &&
        sibling.firstName.toLowerCase() === dto.firstName.trim().toLowerCase() &&
        sibling.lastName.toLowerCase() === dto.lastName.trim().toLowerCase() &&
        (sibling.email ?? null) === email;
      const parentId = sameDetails
        ? sibling!.id
        : (
            await tx.parent.create({
              data: { firstName: dto.firstName.trim(), lastName: dto.lastName.trim(), phone, email, relationship: dto.relationship.trim() },
              select: { id: true },
            })
          ).id;
      const already = await tx.studentGuardian.findUnique({ where: { studentId_parentId: { studentId, parentId } } });
      if (already) throw new BadRequestException('This guardian is already on the student.');
      const primary = dto.isPrimary || count === 0;
      if (primary) await tx.studentGuardian.updateMany({ where: { studentId }, data: { isPrimary: false } });
      await tx.studentGuardian.create({
        data: { studentId, parentId, relationship: dto.relationship.trim(), isPrimary: primary },
      });
    });
    return this.list(schoolId, studentId);
  }

  async update(schoolId: string, studentId: string, linkId: string, dto: UpdateStudentGuardianDto): Promise<StudentGuardianView[]> {
    await this.assertStudent(schoolId, studentId);
    const email = dto.email === undefined ? undefined : dto.email.trim().toLowerCase() || null;
    if (email && !EMAIL.test(email)) throw new BadRequestException('Enter a valid email address.');

    await this.prisma.$transaction(async (tx) => {
      const link = await tx.studentGuardian.findFirst({ where: { id: linkId, studentId }, include: { parent: true } });
      if (!link) throw new NotFoundException('Guardian not found');

      const parentData: Prisma.ParentUpdateInput = {};
      if (dto.firstName !== undefined) parentData.firstName = dto.firstName.trim();
      if (dto.lastName !== undefined) parentData.lastName = dto.lastName.trim();
      if (dto.phone !== undefined) parentData.phone = this.phone(dto.phone);
      if (email !== undefined) parentData.email = email;

      if (Object.keys(parentData).length) {
        // Linked to a child who isn't at this school? Copy the record for this school's children.
        const elsewhere = await tx.studentGuardian.count({
          where: { parentId: link.parentId, student: { enrollments: { none: { schoolId } } } },
        });
        if (elsewhere > 0 || link.parent.userId) {
          const copy = await tx.parent.create({
            data: {
              firstName: (parentData.firstName as string | undefined) ?? link.parent.firstName,
              lastName: (parentData.lastName as string | undefined) ?? link.parent.lastName,
              phone: (parentData.phone as string | undefined) ?? link.parent.phone,
              email: email !== undefined ? email : link.parent.email,
              relationship: link.parent.relationship,
            },
            select: { id: true },
          });
          // Every child of this school linked to the old record follows the copy
          await tx.studentGuardian.updateMany({
            where: { parentId: link.parentId, student: { enrollments: { some: { schoolId } } } },
            data: { parentId: copy.id },
          });
        } else {
          await tx.parent.update({ where: { id: link.parentId }, data: parentData });
        }
      }

      const linkData: Prisma.StudentGuardianUpdateInput = {};
      if (dto.relationship !== undefined) linkData.relationship = dto.relationship.trim();
      if (dto.isPrimary === true) {
        await tx.studentGuardian.updateMany({ where: { studentId, id: { not: linkId } }, data: { isPrimary: false } });
        linkData.isPrimary = true;
      }
      if (Object.keys(linkData).length) await tx.studentGuardian.update({ where: { id: linkId }, data: linkData });
    });
    return this.list(schoolId, studentId);
  }

  async remove(schoolId: string, studentId: string, linkId: string): Promise<StudentGuardianView[]> {
    await this.assertStudent(schoolId, studentId);
    await this.prisma.$transaction(async (tx) => {
      const link = await tx.studentGuardian.findFirst({ where: { id: linkId, studentId } });
      if (!link) throw new NotFoundException('Guardian not found');
      await tx.studentGuardian.delete({ where: { id: linkId } });
      if (link.isPrimary) {
        const next = await tx.studentGuardian.findFirst({ where: { studentId }, orderBy: { createdAt: 'asc' } });
        if (next) await tx.studentGuardian.update({ where: { id: next.id }, data: { isPrimary: true } });
      }
      // A contact record nobody points to any more goes too (never one with a login)
      const left = await tx.studentGuardian.count({ where: { parentId: link.parentId } });
      if (left === 0) await tx.parent.deleteMany({ where: { id: link.parentId, userId: null } });
    });
    return this.list(schoolId, studentId);
  }
}
