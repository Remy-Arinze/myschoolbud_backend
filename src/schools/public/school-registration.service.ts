import { Injectable, ConflictException, BadRequestException, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { EmailService } from '../../email/email.service';
import { IdGeneratorService } from '../shared/id-generator.service';
import { SchoolValidatorService } from '../shared/school-validator.service';
import { RegisterSchoolDto, RegisterSchoolResponseDto } from '../dto/register-school.dto';
import { generateSecurePasswordHash } from '../../common/utils/password.utils';
import { PortalsService } from '../../portals/portals.service';
import { AdminAccessTier, uniqueTitleDisplayName } from '../dto/permission.dto';
import type { RegistrantRole } from '../dto/register-school.dto';

/** How the team email describes whoever registered */
const REGISTRANT_LABEL: Record<RegistrantRole, string> = {
    PROPRIETOR: 'Owner (proprietor)',
    PRINCIPAL: 'Principal',
    HEAD_TEACHER: 'Head teacher',
    ADMINISTRATOR: 'Administrator',
};

const REGISTRANT_TITLE: Record<RegistrantRole, string> = {
    PROPRIETOR: 'school_owner',
    PRINCIPAL: 'principal',
    HEAD_TEACHER: 'head_teacher',
    ADMINISTRATOR: 'Administrator',
};
import { AuthService } from '../../auth/auth.service';

@Injectable()
export class SchoolRegistrationService {
    private readonly logger = new Logger(SchoolRegistrationService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly emailService: EmailService,
        private readonly idGenerator: IdGeneratorService,
        private readonly schoolValidator: SchoolValidatorService,
        private readonly portals: PortalsService,
        private readonly authService: AuthService,
    ) { }

    /**
     * Register a new school (public, no auth required).
     * Creates school + principal user in PENDING state.
     * No password is generated — that happens on verification.
     */
    async registerSchool(
        dto: RegisterSchoolDto,
        /** A confirmed proprietor adding a school from their view: they own it from the start, and one review covers both */
        opts: { proprietorUserId?: string } = {},
    ): Promise<RegisterSchoolResponseDto> {
        const {
            schoolName,
            schoolEmail,
            schoolPhone,
            address,
            city,
            state,
            country,
            levels,
            owner,
            registrationNote,
            slug: requestedSlug,
        } = dto;
        const registrantRole = dto.registrantRole ?? 'PROPRIETOR';
        const isProprietor = registrantRole === 'PROPRIETOR';
        const named = !isProprietor ? dto.proprietor : undefined;
        const addedBy = !isProprietor && named ? opts.proprietorUserId : undefined;
        if (named && named.email.toLowerCase().trim() === owner.email.toLowerCase().trim()) {
            throw new BadRequestException('If you are the proprietor, choose “I am the proprietor” instead of naming yourself.');
        }

        // 1. Sanitize inputs
        const sanitizedName = this.sanitizeString(schoolName, 3, 200);
        const sanitizedSchoolEmail = schoolEmail.toLowerCase().trim();
        const sanitizedOwnerEmail = owner.email.toLowerCase().trim();

        // 2. Validate at least one level selected
        if (!levels.primary && !levels.secondary && !levels.tertiary) {
            throw new BadRequestException('Please select at least one school level (Primary, Secondary, or Tertiary).');
        }

        // 3. Check for duplicate school name (loose match)
        const existingSchool = await this.prisma.school.findFirst({
            where: {
                name: { equals: sanitizedName, mode: 'insensitive' },
                registrationStatus: { not: 'REJECTED' },
            },
        });
        if (existingSchool) {
            throw new ConflictException(
                'A school with this name already exists or has a pending application. Please contact support if you believe this is an error.',
            );
        }

        // 4. Check if user email already exists (for the owner)
        const existingUser = await this.prisma.user.findUnique({
            where: { email: sanitizedOwnerEmail },
        });
        if (existingUser) {
            throw new ConflictException(
                'An account with this email already exists. If you already registered, please wait for verification or contact support.',
            );
        }

        let reservedSlug: string | null = null;
        if (requestedSlug && requestedSlug.trim()) {
            reservedSlug = await this.portals.reserveSlug(requestedSlug);
        }

        // 5. Generate IDs
        const schoolId = await this.idGenerator.generateSchoolId();
        const ownerAdminId = await this.idGenerator.generatePrincipalId();
        const ownerPublicId = await this.idGenerator.generatePublicId(sanitizedName, 'admin');

        // 7. Generate a placeholder password hash (user will never use this — they set password on verification)
        const placeholderPasswordHash = await generateSecurePasswordHash();

        try {
            // 8. Create school + principal in a transaction
            const result = await this.prisma.$transaction(async (tx) => {
                // Create the school (PENDING, not active)
                const school = await tx.school.create({
                    data: {
                        name: sanitizedName,
                        schoolId,
                        email: sanitizedSchoolEmail,
                        phone: schoolPhone.trim(),
                        address: address?.trim() || null,
                        city: city?.trim() || null,
                        state: state?.trim() || null,
                        country: country?.trim() || 'Nigeria',
                        hasPrimary: levels.primary || false,
                        hasSecondary: levels.secondary || false,
                        hasTertiary: levels.tertiary || false,
                        // Usable at once; public, money and outreach features wait for verification
                        isActive: true,
                        registrationStatus: 'UNAPPROVED',
                        registrationNote: registrationNote?.trim() || null,
                        slug: reservedSlug,
                    },
                });

                // Create the owner user (SHADOW until they set a password from the email below)
                const user = await tx.user.create({
                    data: {
                        email: sanitizedOwnerEmail,
                        phone: owner.phone.trim(),
                        passwordHash: placeholderPasswordHash,
                        accountStatus: 'SHADOW',
                        role: 'SCHOOL_ADMIN',
                        firstName: owner.firstName.trim(),
                        lastName: owner.lastName.trim(),
                    },
                });

                // Create the SchoolAdmin record (principal role)
                await tx.schoolAdmin.create({
                    data: {
                        adminId: ownerAdminId,
                        publicId: ownerPublicId,
                        firstName: owner.firstName.trim(),
                        lastName: owner.lastName.trim(),
                        phone: owner.phone.trim(),
                        // Their real title: the proprietor, or the principal / head / administrator running it for them
                        role: REGISTRANT_TITLE[registrantRole],
                        // Whoever registers runs the school day to day, so they hold principal-level access
                        accessTier: AdminAccessTier.PRINCIPAL,
                        schoolId: school.id,
                        userId: user.id,
                    },
                });

                // The review Schoolbud runs before everything opens: one submission covers the school and,
                // when the registrant owns it, their ownership too. Someone named as proprietor is invited once
                // the school is verified.
                const ownership =
                    isProprietor || named
                        ? await tx.schoolOwnership.create({
                              data: {
                                  schoolId: school.id,
                                  userId: isProprietor ? user.id : (addedBy ?? null),
                                  status: 'INVITED',
                                  activeKey: school.id,
                                  firstName: isProprietor ? owner.firstName.trim() : named!.firstName.trim(),
                                  lastName: isProprietor ? owner.lastName.trim() : named!.lastName.trim(),
                                  email: isProprietor ? sanitizedOwnerEmail : named!.email.toLowerCase().trim(),
                                  phone: isProprietor ? owner.phone.trim() : named!.phone?.trim() || null,
                                  source: addedBy ? 'ADDED' : 'REGISTRATION',
                                  invitedById: isProprietor || addedBy ? null : user.id,
                                  acceptedAt: isProprietor || addedBy ? new Date() : null,
                              },
                          })
                        : null;
                await tx.verificationReview.create({
                    data: isProprietor || addedBy
                        ? { schoolId: school.id, kind: 'SCHOOL_AND_OWNERSHIP', ownershipId: ownership!.id }
                        : { schoolId: school.id, kind: 'SCHOOL' },
                });

                return { school, user };
            });

            // 9. Send "Registration Received" email to the owner
            try {
                await this.emailService.sendRegistrationReceivedEmail(
                    sanitizedOwnerEmail,
                    sanitizedName,
                    `${owner.firstName.trim()} ${owner.lastName.trim()}`,
                );
            } catch (emailErr) {
                this.logger.warn(`Failed to send registration email to ${sanitizedOwnerEmail}: ${emailErr.message}`);
            }

            // 9b. The owner sets a password now and starts setting up while the review runs
            try {
                await this.authService.sendPasswordResetForNewUser(
                    result.user.id,
                    sanitizedOwnerEmail,
                    `${owner.firstName.trim()} ${owner.lastName.trim()}`,
                    isProprietor ? 'School Owner' : uniqueTitleDisplayName(REGISTRANT_TITLE[registrantRole]),
                    ownerPublicId,
                    sanitizedName,
                    undefined,
                    result.school.id,
                );
            } catch (emailErr) {
                this.logger.warn(`Failed to send password setup email to ${sanitizedOwnerEmail}: ${emailErr.message}`);
            }

            // 10. Notify Super Admin about new registration
            try {
                await this.notifySuperAdmin(
                    sanitizedName,
                    sanitizedOwnerEmail,
                    `${owner.firstName.trim()} ${owner.lastName.trim()}`.trim(),
                    REGISTRANT_LABEL[registrantRole],
                    result.school.id,
                );
            } catch (emailErr) {
                this.logger.warn(`Failed to notify super admin about new registration: ${emailErr.message}`);
            }

            this.logger.log(`New school registration: ${sanitizedName} (${result.school.id})`);

            return {
                schoolName: sanitizedName,
                email: sanitizedOwnerEmail,
                message: 'Your school is registered. Check your email for a link to set your password and start setting up while we review it.',
            };
        } catch (error) {
            if (error instanceof ConflictException || error instanceof BadRequestException) {
                throw error;
            }
            this.logger.error(`Failed to register school: ${error.message}`, error.stack);
            throw new BadRequestException('An error occurred during registration. Please try again.');
        }
    }

    /**
     * Notify super admin(s) about a new school registration
     */
    private async notifySuperAdmin(schoolName: string, registrantEmail: string, registrantName: string, registrantRole: string, schoolId: string): Promise<void> {
        const superAdmins = await this.prisma.user.findMany({
            where: { role: 'SUPER_ADMIN', accountStatus: 'ACTIVE' },
            select: { email: true, firstName: true },
        });

        for (const admin of superAdmins) {
            if (admin.email) {
                try {
                    await this.emailService.sendNewRegistrationNotificationEmail(
                        admin.email,
                        admin.firstName || 'Admin',
                        schoolName,
                        registrantEmail,
                        registrantName,
                        schoolId, // Pass the school ID for direct access
                        registrantRole,
                    );
                } catch (err) {
                    this.logger.warn(`Failed to notify super admin ${admin.email}: ${err.message}`);
                }
            }
        }
    }

    // ──── Utility Methods ────

    private sanitizeString(input: string, minLength: number = 0, maxLength: number = 1000): string {
        if (!input) return '';
        let sanitized = input.trim();
        sanitized = sanitized.replace(/<[^>]*>/g, '');
        sanitized = sanitized.replace(/[<>"'`\\;]/g, '');
        sanitized = sanitized.replace(/\s+/g, ' ');
        if (sanitized.length < minLength) {
            throw new BadRequestException(`Input must be at least ${minLength} characters`);
        }
        return sanitized.slice(0, maxLength);
    }

}
