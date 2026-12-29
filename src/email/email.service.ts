import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchoolSettingsService } from '../school-settings/school-settings.service';
import { PortalsService } from '../portals/portals.service';
import { PrismaService } from '../database/prisma.service';
import { planAccess } from '../subscriptions/plan-access';
import * as fs from 'fs';
import * as path from 'path';
import * as nodemailer from 'nodemailer';

export type EmailDriver = 'gmail' | 'resend' | 'log';

type MailPayload = nodemailer.SendMailOptions;

/** Whose logo heads an email: a paid school with a logo, otherwise Schoolbud. */
export interface EmailBrand {
  name: string;
  logoUrl: string;
  isSchool: boolean;
}

const BRAND_CACHE_MS = 5 * 60_000;

/**
 * Escape text a person typed (a name, a school name, a note) before it goes into email HTML, so
 * "<a href=…>Pay here</a>" in a name shows as text instead of becoming a link in an email from Schoolbud.
 * Use only on HTML; subjects and plain-text bodies take the raw text.
 */
export function htmlEsc(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly driver: EmailDriver;
  private transporter: nodemailer.Transporter | null = null;

  /** Schoolbud logo URL for email headers (Cloudinary) */
  private static readonly AGORA_LOGO_URL =
    'https://res.cloudinary.com/dstm3asg5/image/upload/v1771924083/agora_main_htekwx.png';

  constructor(
    private configService: ConfigService,
    private readonly schoolSettingsService: SchoolSettingsService,
    @Optional() private readonly portals?: PortalsService,
    @Optional() private readonly prisma?: PrismaService,
  ) {
    const rawDriver = (this.configService.get<string>('EMAIL_DRIVER') || 'gmail')
      .trim()
      .toLowerCase();
    const normalized = rawDriver === 'smtp' ? 'gmail' : rawDriver;
    if (normalized === 'gmail' || normalized === 'resend' || normalized === 'log') {
      this.driver = normalized;
    } else {
      this.logger.warn(
        `Unknown EMAIL_DRIVER="${rawDriver}". Falling back to gmail. Allowed: gmail | resend | log`,
      );
      this.driver = 'gmail';
    }

    this.logger.log(`Email driver: ${this.driver}`);

    if (this.driver === 'gmail') {
      this.initGmailTransporter();
    } else if (this.driver === 'resend') {
      const apiKey = this.configService.get<string>('RESEND_API_KEY');
      if (!apiKey) {
        this.logger.warn(
          'EMAIL_DRIVER=resend but RESEND_API_KEY is missing. Sends will fail until it is set.',
        );
      }
    }
  }

  private initGmailTransporter(): void {
    // Support both MAIL_* and SMTP_* environment variable names
    const host =
      this.configService.get<string>('MAIL_HOST') || this.configService.get<string>('SMTP_HOST');
    const portRaw =
      this.configService.get<string>('MAIL_PORT') || this.configService.get<string>('SMTP_PORT');
    const port = portRaw ? parseInt(portRaw, 10) : 587;
    const user =
      this.configService.get<string>('MAIL_USER') || this.configService.get<string>('SMTP_USER');
    const password =
      this.configService.get<string>('MAIL_PASSWORD') ||
      this.configService.get<string>('SMTP_PASSWORD');
    const secureRaw =
      this.configService.get<string>('MAIL_SECURE') ||
      this.configService.get<string>('SMTP_SECURE');
    const secure = secureRaw === 'true';

    this.logger.log(`Initializing Gmail SMTP with host: ${host}, port: ${port}`);

    if (!host || !user || !password) {
      this.logger.warn(
        'Email service configuration incomplete. Some environment variables may be missing.',
      );
      this.logger.warn(
        `Host: ${host ? '✓' : '✗'}, User: ${user ? '✓' : '✗'}, Password: ${password ? '✓' : '✗'}`,
      );
    }

    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: {
        user,
        pass: password,
      },
    });

    this.verifyConnection().catch((error) => {
      this.logger.error('Initial SMTP connection verification failed:', error);
    });
  }

  /**
   * Route outbound mail through the configured driver (gmail | resend | log).
   */
  private async dispatchMail(
    mailOptions: MailPayload,
  ): Promise<{ messageId: string }> {
    switch (this.driver) {
      case 'log':
        return this.sendViaLog(mailOptions);
      case 'resend':
        return this.sendViaResend(mailOptions);
      case 'gmail':
      default:
        return this.sendViaGmail(mailOptions);
    }
  }

  private async sendViaGmail(mailOptions: MailPayload): Promise<{ messageId: string }> {
    if (!this.transporter) {
      throw new Error('Gmail SMTP transporter is not initialized');
    }
    const result = await this.transporter.sendMail(mailOptions);
    return { messageId: result.messageId || `gmail-${Date.now()}` };
  }

  private async sendViaResend(mailOptions: MailPayload): Promise<{ messageId: string }> {
    const apiKey = this.configService.get<string>('RESEND_API_KEY');
    if (!apiKey) {
      throw new Error('RESEND_API_KEY is required when EMAIL_DRIVER=resend');
    }

    const to = this.normalizeAddressList(mailOptions.to);
    if (!to.length) {
      throw new Error('Resend send requires at least one recipient');
    }

    const from =
      typeof mailOptions.from === 'string'
        ? mailOptions.from
        : this.getFormattedFrom();

    const payload: Record<string, unknown> = {
      from,
      to,
      subject: mailOptions.subject || '(no subject)',
    };
    if (mailOptions.html) payload.html = mailOptions.html;
    if (mailOptions.text) payload.text = mailOptions.text;
    if (mailOptions.replyTo) {
      payload.reply_to = this.normalizeAddressList(mailOptions.replyTo)[0];
    }

    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const bodyText = await response.text();
    let parsed: { id?: string; message?: string } = {};
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = { message: bodyText };
    }

    if (!response.ok) {
      throw new Error(
        `Resend API error (${response.status}): ${parsed.message || bodyText.slice(0, 300)}`,
      );
    }

    return { messageId: parsed.id || `resend-${Date.now()}` };
  }

  private async sendViaLog(mailOptions: MailPayload): Promise<{ messageId: string }> {
    const to = this.normalizeAddressList(mailOptions.to).join(', ') || '(none)';
    const subject = mailOptions.subject || '(no subject)';
    const text =
      typeof mailOptions.text === 'string'
        ? mailOptions.text
        : typeof mailOptions.html === 'string'
          ? mailOptions.html.replace(/<[^>]+>/g, ' ')
          : '';
    const otpMatch = text.match(/\b(\d{6})\b/);
    const otp = otpMatch?.[1];

    this.logger.log(`[EMAIL:log] to=${to} subject="${subject}"`);
    // Local testing: the links in the email (set password, invites, status pages), which the tag-stripped body loses
    if (typeof mailOptions.html === 'string') {
      const links = [...mailOptions.html.matchAll(/href="([^"]+)"/g)]
        .map((m) => m[1].replace(/&amp;/g, '&'))
        .filter((u) => /^https?:\/\//.test(u) && !/unsubscribe|mailto:|wa\.me|myschoolbud\.com\/?$/i.test(u));
      for (const link of [...new Set(links)].slice(0, 3)) this.logger.log(`[EMAIL:log] link for ${to}: ${link}`);
    }
    if (otp) {
      this.logger.log(`[EMAIL:log] OTP for ${to}: ${otp}`);
      this.writeOtpFile(otp);
    } else if (text) {
      this.logger.log(`[EMAIL:log] body (truncated): ${text.replace(/\s+/g, ' ').slice(0, 240)}`);
    }

    return { messageId: `log-${Date.now()}` };
  }

  /** Optional: write OTP digits for E2E (EMAIL_OTP_FILE). */
  private writeOtpFile(otp: string): void {
    const otpFile = this.configService.get<string>('EMAIL_OTP_FILE')?.trim();
    if (!otpFile) return;

    try {
      const resolved = path.isAbsolute(otpFile)
        ? otpFile
        : path.resolve(process.cwd(), otpFile);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, `${otp}\n`, 'utf8');
      this.logger.log(`[EMAIL:log] Wrote OTP to ${resolved}`);
    } catch (error) {
      this.logger.warn(
        `[EMAIL:log] Failed to write EMAIL_OTP_FILE: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private normalizeAddressList(
    value: MailPayload['to'] | MailPayload['replyTo'],
  ): string[] {
    if (!value) return [];
    // Entries can be strings, address objects or nested lists, so flatten first
    const list = (Array.isArray(value) ? value : [value]).flat(2) as unknown[];
    return list
      .map((item) => (typeof item === 'string' ? item : (item as { address?: string } | null)?.address))
      .filter((addr): addr is string => Boolean(addr));
  }

  /**
   * Get frontend URL with auto-detection based on NODE_ENV
   * In development, defaults to localhost unless FRONTEND_URL is explicitly set
   * In production, defaults to production URL unless FRONTEND_URL is explicitly set
   */
  private getFrontendUrl(): string {
    if (this.portals) {
      return this.portals.getApexFrontendUrl();
    }
    const explicitFrontendUrl = this.configService.get<string>('FRONTEND_URL');
    const nodeEnv = this.configService.get<string>('NODE_ENV') || 'development';

    // If FRONTEND_URL is explicitly set, use it
    if (explicitFrontendUrl) {
      return explicitFrontendUrl;
    }

    // Otherwise, auto-detect based on environment
    return nodeEnv === 'production'
      ? 'https://myschoolbud.com'
      : 'http://localhost:3000';
  }

  private async resolveFrontendUrl(schoolId?: string | null): Promise<string> {
    if (this.portals && schoolId) {
      return this.portals.getSchoolFrontendUrl(schoolId);
    }
    return this.getFrontendUrl();
  }

  private readonly brandCache = new Map<string, { at: number; brand: EmailBrand }>();

  private schoolbudBrand(): EmailBrand {
    return { name: 'Schoolbud', logoUrl: EmailService.AGORA_LOGO_URL, isSchool: false };
  }

  /**
   * The logo for an email a school sends: its own when it is on a paid plan and has one,
   * otherwise Schoolbud's. Schoolbud's own emails (billing, sign-in codes) never call this.
   */
  async emailBrand(schoolId?: string | null): Promise<EmailBrand> {
    if (!schoolId || !this.prisma) return this.schoolbudBrand();
    const hit = this.brandCache.get(schoolId);
    if (hit && Date.now() - hit.at < BRAND_CACHE_MS) return hit.brand;
    let brand = this.schoolbudBrand();
    try {
      const [school, access] = await Promise.all([
        this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true, logo: true } }),
        planAccess(this.prisma, schoolId),
      ]);
      if (access.paidExtras && school?.logo && /^https:\/\//i.test(school.logo)) {
        brand = { name: school.name, logoUrl: this.emailImageUrl(school.logo), isSchool: true };
      }
    } catch (e) {
      this.logger.warn(`Email brand lookup failed for school ${schoolId}: ${e}`);
    }
    this.brandCache.set(schoolId, { at: Date.now(), brand });
    return brand;
  }

  /** Mail apps block SVG and WebP and stretch big images: ask Cloudinary for a small padded PNG. */
  private emailImageUrl(url: string): string {
    if (!/^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\//i.test(url)) return url;
    return url.replace('/image/upload/', '/image/upload/c_pad,w_120,h_120,b_white,f_png/');
  }

  /** Small "Sent through Schoolbud" line with our mark, for the foot of emails a school sends. */
  private sentThroughSchoolbudHtml(): string {
    return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:10px auto 0;"><tr>
<td style="vertical-align:middle;padding-right:6px;"><img src="${EmailService.AGORA_LOGO_URL}" alt="Schoolbud" width="14" height="14" style="display:block;width:14px;height:14px;border:0;" /></td>
<td style="vertical-align:middle;font-size:12px;color:#9ca3af;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;">Sent through Schoolbud</td>
</tr></table>`;
  }

  /**
   * Returns the shared email header HTML with a logo (Schoolbud's, or a paid school's) and a title.
   * Logo and title are on one line; logo sized to match header text (~24px).
   */
  private getEmailHeaderHtml(title: string = 'Schoolbud', brand: EmailBrand = this.schoolbudBrand()): string {
    const logoUrl = brand.logoUrl;
    const alt = htmlEsc(brand.name);
    return `<div style="background-color: #f9fafb; padding: 16px 20px; text-align: center; border-radius: 8px 8px 0 0; border-bottom: 2px solid #e5e7eb;">
<table cellpadding="0" cellspacing="0" border="0" style="margin: 0 auto;">
<tr>
<td style="vertical-align: middle; padding-right: 12px;"><img src="${htmlEsc(logoUrl)}" alt="${alt}" width="36" height="36" style="display: block; width: 36px; height: 36px; object-fit: contain; border: 0; outline: none; text-decoration: none;" /></td>
<td style="vertical-align: middle;"><h1 style="color: #1f2937; margin: 0; font-size: 24px;">${htmlEsc(title)}</h1></td>
</tr>
</table>
</div>`;
  }

  async sendPasswordResetEmail(
    email: string,
    name: string,
    resetToken: string,
    role: string,
    schools?: Array<{ name: string; publicId: string; role: string }>,
    publicId?: string, // Legacy parameter for backward compatibility
    schoolName?: string, // Legacy parameter for backward compatibility
    studentUid?: string, // For students: show UID in signup email (for their records)
    schoolId?: string | null,
    purpose: 'setup' | 'reset' = 'setup',
  ): Promise<void> {
    const frontendUrl = await this.resolveFrontendUrl(schoolId);
    // Normalize URL - remove trailing slash if present to prevent double slashes
    const normalizedUrl = frontendUrl.replace(/\/+$/, '');
    const resetUrl = `${normalizedUrl}/auth/reset-password?token=${resetToken}`;

    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error(
        'No FROM email address configured. Check MAIL_FROM or SMTP_FROM environment variable.'
      );
      throw new Error('Email configuration error: No FROM address');
    }

    // Build schools section HTML
    let schoolsSection = '';
    if (schools && schools.length > 0) {
      if (schools.length === 1) {
        // Single school - show simple format
        schoolsSection = `
          <div style="background-color: #eff6ff; border-left: 4px solid #3b82f6; padding: 15px; margin: 20px 0; border-radius: 4px;">
            <p style="margin: 0; color: #1e40af; font-weight: bold;">School: <strong>${htmlEsc(schools[0].name)}</strong></p>
            <p style="margin: 10px 0 0 0; color: #1e40af; font-weight: bold;">Your Public ID: <code style="background-color: white; padding: 4px 8px; border-radius: 4px; font-size: 16px;">${htmlEsc(schools[0].publicId)}</code></p>
            <p style="margin: 10px 0 0 0; color: #1e40af; font-weight: bold;">Login Email: <code style="background-color: white; padding: 4px 8px; border-radius: 4px; font-size: 16px;">${htmlEsc(email)}</code></p>
            <p style="margin: 10px 0 0 0; color: #1e40af; font-size: 14px;">You can log in using either your email address or this Public ID, along with your password.</p>
          </div>
        `;
      } else {
        // Multiple schools - show all
        const schoolsList = schools
          .map(
            (school) => `
          <div style="background-color: white; padding: 12px; margin: 8px 0; border-radius: 4px; border: 1px solid #dbeafe;">
            <p style="margin: 0; color: #1e40af; font-weight: bold;">${htmlEsc(school.name)} (${htmlEsc(school.role)})</p>
            <p style="margin: 5px 0 0 0; color: #1e40af; font-size: 14px;">Public ID: <code style="background-color: #f3f4f6; padding: 2px 6px; border-radius: 3px; font-size: 14px;">${htmlEsc(school.publicId)}</code></p>
          </div>
        `
          )
          .join('');

        schoolsSection = `
          <div style="background-color: #eff6ff; border-left: 4px solid #3b82f6; padding: 15px; margin: 20px 0; border-radius: 4px;">
            <p style="margin: 0; color: #1e40af; font-weight: bold; font-size: 16px;">Your Schools & Public IDs:</p>
            <p style="margin: 10px 0; color: #1e40af; font-size: 14px;">You have accounts at multiple schools. After resetting your password, you can log in using:</p>
            <p style="margin: 10px 0; color: #1e40af; font-weight: bold;">Login Email: <code style="background-color: white; padding: 4px 8px; border-radius: 4px; font-size: 14px;">${htmlEsc(email)}</code></p>
            <div style="margin-top: 15px;">
              ${schoolsList}
            </div>
            <p style="margin: 15px 0 0 0; color: #1e40af; font-size: 14px;">
              <strong>Note:</strong> Resetting your password will update it for <strong>all schools</strong>. You can log in with your email (goes to first school) or any Public ID above, along with your password.
            </p>
          </div>
        `;
      }
    } else if (publicId && schoolName) {
      // Legacy format for backward compatibility (new admin/teacher/student account)
      schoolsSection = `
        <div style="background-color: #eff6ff; border-left: 4px solid #3b82f6; padding: 15px; margin: 20px 0; border-radius: 4px;">
          <p style="margin: 0; color: #1e40af; font-weight: bold;">Your Public ID: <code style="background-color: white; padding: 4px 8px; border-radius: 4px; font-size: 16px;">${htmlEsc(publicId)}</code></p>
          <p style="margin: 10px 0 0 0; color: #1e40af; font-weight: bold;">Login Email: <code style="background-color: white; padding: 4px 8px; border-radius: 4px; font-size: 16px;">${htmlEsc(email)}</code></p>
          <p style="margin: 10px 0 0 0; color: #1e40af; font-size: 14px;">You can log in using either your email address or this Public ID, along with your password.</p>
        </div>
      `;
    }

    // For students: optional Student ID (UID) for their records in signup email
    let studentUidSection = '';
    if (studentUid && role === 'Student') {
      studentUidSection = `
        <div style="background-color: #f0fdf4; border-left: 4px solid #22c55e; padding: 15px; margin: 20px 0; border-radius: 4px;">
          <p style="margin: 0; color: #166534; font-weight: bold;">Your Student ID (for your records): <code style="background-color: white; padding: 4px 8px; border-radius: 4px; font-size: 16px;">${htmlEsc(studentUid)}</code></p>
        </div>
      `;
    }

    const isPasswordReset = purpose === 'reset';

    const mailOptions = {
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: isPasswordReset
        ? 'Reset your password – Schoolbud'
        : 'Set your password – Schoolbud',
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>${isPasswordReset ? 'Reset Your Password' : 'Set Your Password'}</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml()}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            ${isPasswordReset
          ? `
            <h2 style="color: #1f2937; margin-top: 0;">Password Reset Request</h2>
            <p>Hi ${htmlEsc(name)},</p>
            <p>We received a request to reset your password for your <strong>${htmlEsc(role)}</strong> account on Schoolbud.</p>
            <p>If you didn't make this request, you can safely ignore this email. Your password will remain unchanged.</p>
            `
          : `
            <h2 style="color: #1f2937; margin-top: 0;">Welcome, ${htmlEsc(name)}!</h2>
            <p>Your account has been created${schoolName ? ` at <strong>${htmlEsc(schoolName)}</strong>` : ''} on Schoolbud as a <strong>${htmlEsc(role)}</strong>.</p>
            <p>To get started, please set your password using the link below.</p>
            `
        }
            ${schoolsSection}
            ${studentUidSection}
            <div style="background-color: #fff; border: 1px solid #e5e7eb; border-radius: 6px; padding: 20px; margin: 25px 0;">
              <p style="margin: 0 0 15px 0; color: #374151; font-weight: 600;">${isPasswordReset ? 'Click the button below to reset your password:' : 'Click the button below to set your password:'}</p>
              <div style="text-align: center;">
                <a href="${resetUrl}" style="background-color: #3b82f6; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold; font-size: 16px;">${isPasswordReset ? 'Reset Password' : 'Set Password'}</a>
              </div>
            </div>
            <p style="color: #6b7280; font-size: 14px; margin-top: 20px;">
              <strong>Alternative:</strong> Copy and paste this link into your browser:
            </p>
            <p style="color: #6b7280; font-size: 12px; word-break: break-all; background-color: #f3f4f6; padding: 10px; border-radius: 4px; font-family: monospace;">${resetUrl}</p>
            <div style="background-color: #fef3c7; border-left: 4px solid #f59e0b; padding: 12px; margin: 25px 0; border-radius: 4px;">
              <p style="margin: 0; color: #92400e; font-size: 13px;">
                <strong>Important:</strong> This link expires in 24 hours and can be used until you successfully set a password. Opening it does not expire it.
              </p>
            </div>
            ${isPasswordReset
          ? `
            <p style="color: #6b7280; font-size: 14px; margin-top: 20px;">
              <strong>Security Tip:</strong> If you didn't request this password reset, please ignore this email. Your account remains secure, and no changes will be made.
            </p>
            `
          : ''
        }
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              © ${new Date().getFullYear()} Schoolbud. All rights reserved.
            </p>
          </div>
        </body>
        </html>
      `,
    };

    try {
      this.logger.log(`Attempting to send password reset email to ${email} from ${fromEmail}`);
      const result = await this.dispatchMail(mailOptions);
      this.logger.log(
        `Password reset email sent successfully to ${email}. MessageId: ${result.messageId}`
      );
    } catch (error: any) {
      this.logger.error(`Failed to send email to ${email}:`, error);
      this.logger.error(`Error details: ${error.message}`);
      if (error.response) {
        this.logger.error(`SMTP Response: ${error.response}`);
      }
      if (error.code) {
        this.logger.error(`Error code: ${error.code}`);
      }
      throw error;
    }
  }

  async sendPasswordResetConfirmationEmail(
    email: string,
    name: string,
    publicId?: string,
    schoolName?: string
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error(
        'No FROM email address configured. Check MAIL_FROM or SMTP_FROM environment variable.'
      );
      throw new Error('Email configuration error: No FROM address');
    }

    const frontendUrl = this.getFrontendUrl();
    const loginUrl = `${frontendUrl}/auth/login`;

    const mailOptions = {
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: 'Your password was changed – Schoolbud',
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Password Changed</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml()}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            <h2 style="color: #1f2937; margin-top: 0;">Password Successfully Changed</h2>
            <p>Hi ${htmlEsc(name)},</p>
            <p>Your password has been successfully changed${schoolName ? ` for your account at <strong>${htmlEsc(schoolName)}</strong>` : ''} on <strong>${new Date().toLocaleString()}</strong>.</p>
            ${publicId
          ? `
            <div style="background-color: #eff6ff; border-left: 4px solid #3b82f6; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #1e40af; font-weight: bold;">Your Public ID: <code style="background-color: white; padding: 4px 8px; border-radius: 4px; font-size: 16px;">${htmlEsc(publicId)}</code></p>
              <p style="margin: 10px 0 0 0; color: #1e40af; font-size: 14px;">You can log in using either your email address or this Public ID, along with your password.</p>
            </div>
            `
          : ''
        }
            <p>You can now log in to your account using your ${publicId ? 'email or Public ID' : 'email'}, along with your new password.</p>
            <div style="text-align: center; margin: 30px 0;">
              <a href="${loginUrl}" style="background-color: #3b82f6; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold;">Log In</a>
            </div>
            <p style="color: #6b7280; font-size: 14px; margin-top: 30px;">
              <strong>Security Notice:</strong> If you did not change your password, please contact support immediately.
            </p>
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              © ${new Date().getFullYear()} Schoolbud. All rights reserved.
            </p>
          </div>
        </body>
        </html>
      `,
    };

    try {
      this.logger.log(
        `Attempting to send password reset confirmation email to ${email} from ${fromEmail}`
      );
      const result = await this.dispatchMail(mailOptions);
      this.logger.log(
        `Password reset confirmation email sent successfully to ${email}. MessageId: ${result.messageId}`
      );
    } catch (error: any) {
      this.logger.error(`Failed to send confirmation email to ${email}:`, error);
      this.logger.error(`Error details: ${error.message}`);
      if (error.response) {
        this.logger.error(`SMTP Response: ${error.response}`);
      }
      if (error.code) {
        this.logger.error(`Error code: ${error.code}`);
      }
      throw error;
    }
  }

  async sendRoleChangeEmail(
    email: string,
    name: string,
    oldRole: string,
    newRole: string,
    publicId?: string,
    schoolName?: string
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error(
        'No FROM email address configured. Check MAIL_FROM or SMTP_FROM environment variable.'
      );
      throw new Error('Email configuration error: No FROM address');
    }

    const frontendUrl = this.getFrontendUrl();
    const loginUrl = `${frontendUrl}/auth/login`;

    const mailOptions = {
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: `Role Change Notification - ${newRole} - Schoolbud`,
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Role Change Notification</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml()}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            <h2 style="color: #1f2937; margin-top: 0;">Role Change Notification</h2>
            <p>Hi ${htmlEsc(name)},</p>
            ${schoolName ? `<p>Your role at <strong>${htmlEsc(schoolName)}</strong> has been updated.</p>` : '<p>Your role has been updated.</p>'}
            <div style="background-color: #fef3c7; border-left: 4px solid #f59e0b; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #92400e; font-weight: bold;">Previous Role: ${htmlEsc(oldRole)}</p>
              <p style="margin: 10px 0 0 0; color: #92400e; font-weight: bold;">New Role: <span style="color: #059669;">${htmlEsc(newRole)}</span></p>
            </div>
            ${publicId
          ? `
            <div style="background-color: #eff6ff; border-left: 4px solid #3b82f6; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #1e40af; font-weight: bold;">Your Public ID: <code style="background-color: white; padding: 4px 8px; border-radius: 4px; font-size: 16px;">${htmlEsc(publicId)}</code></p>
              <p style="margin: 10px 0 0 0; color: #1e40af; font-size: 14px;">You can log in using either your email address or this Public ID, along with your password.</p>
            </div>
            `
          : ''
        }
            <p>You can now access your account with your new role permissions. Please log in using your ${publicId ? 'email or Public ID' : 'email'}, along with your password, to see the updated dashboard.</p>
            <div style="text-align: center; margin: 30px 0;">
              <a href="${loginUrl}" style="background-color: #3b82f6; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold;">Log In</a>
            </div>
            <p style="color: #6b7280; font-size: 14px; margin-top: 30px;">
              <strong>Note:</strong> If you have any questions about this role change, please contact your school administrator.
            </p>
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              © ${new Date().getFullYear()} Schoolbud. All rights reserved.<br><span style="color: #9ca3af;">— Bud, your school bud</span>
            </p>
          </div>
        </body>
        </html>
      `,
    };

    try {
      this.logger.log(`Attempting to send role change email to ${email} from ${fromEmail}`);
      const result = await this.dispatchMail(mailOptions);
      this.logger.log(
        `Role change email sent successfully to ${email}. MessageId: ${result.messageId}`
      );
    } catch (error: any) {
      this.logger.error(`Failed to send role change email to ${email}:`, error);
      this.logger.error(`Error details: ${error.message}`);
      if (error.response) {
        this.logger.error(`SMTP Response: ${error.response}`);
      }
      if (error.code) {
        this.logger.error(`Error code: ${error.code}`);
      }
      throw error;
    }
  }

  async sendTransferInitiationEmail(
    email: string,
    studentName: string,
    tac: string,
    studentId: string,
    schoolName: string,
    expiresAt?: Date | null
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error(
        'No FROM email address configured. Check MAIL_FROM or SMTP_FROM environment variable.'
      );
      throw new Error('Email configuration error: No FROM address');
    }

    const mailOptions = {
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: `Transfer Access Code (TAC) Generated - ${schoolName}`,
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Transfer Access Code Generated</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml()}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            <h2 style="color: #1f2937; margin-top: 0;">Transfer Access Code Generated</h2>
            <p>Hi ${htmlEsc(studentName)},</p>
            <p>A Transfer Access Code (TAC) has been generated for your transfer from <strong>${htmlEsc(schoolName)}</strong>.</p>
            <div style="background-color: #eff6ff; border-left: 4px solid #3b82f6; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #1e40af; font-weight: bold; font-size: 14px;">Transfer Access Code (TAC):</p>
              <p style="margin: 10px 0 0 0; color: #1e40af;">
                <code style="background-color: white; padding: 8px 12px; border-radius: 4px; font-size: 18px; font-weight: bold; letter-spacing: 1px;">${htmlEsc(tac)}</code>
              </p>
            </div>
            <div style="background-color: #fef3c7; border-left: 4px solid #f59e0b; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #92400e; font-weight: bold; font-size: 14px;">Student ID:</p>
              <p style="margin: 10px 0 0 0; color: #92400e;">
                <code style="background-color: white; padding: 8px 12px; border-radius: 4px; font-size: 16px;">${htmlEsc(studentId)}</code>
              </p>
            </div>
            <p style="color: #1f2937; margin-top: 20px;">
              <strong>Important Information:</strong>
            </p>
            <ul style="color: #4b5563; padding-left: 20px;">
              <li>Share this TAC and your Student ID with the receiving school</li>
              <li>${expiresAt ? `This TAC will expire on <strong>${expiresAt.toLocaleString()}</strong>` : 'This TAC does not expire'}</li>
              <li>The TAC can only be used once</li>
              <li>Do not share this code with anyone other than the receiving school</li>
            </ul>
            <p style="color: #6b7280; font-size: 14px; margin-top: 30px;">
              <strong>Next Steps:</strong> The receiving school will use this TAC along with your Student ID to initiate the transfer process. Once the transfer is completed, you will be enrolled in your new school.
            </p>
            <p style="color: #6b7280; font-size: 14px; margin-top: 20px;">
              <strong>Note:</strong> If you did not request this transfer, please contact <strong>${htmlEsc(schoolName)}</strong> immediately.
            </p>
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              © ${new Date().getFullYear()} Schoolbud. All rights reserved.<br><span style="color: #9ca3af;">— Bud, your school bud</span>
            </p>
          </div>
        </body>
        </html>
      `,
    };

    try {
      this.logger.log(`Attempting to send transfer initiation email to ${email} from ${fromEmail}`);
      const result = await this.dispatchMail(mailOptions);
      this.logger.log(
        `Transfer initiation email sent successfully to ${email}. MessageId: ${result.messageId}`
      );
    } catch (error: any) {
      this.logger.error(`Failed to send transfer initiation email to ${email}:`, error);
      this.logger.error(`Error details: ${error.message}`);
      if (error.response) {
        this.logger.error(`SMTP Response: ${error.response}`);
      }
      if (error.code) {
        this.logger.error(`Error code: ${error.code}`);
      }
      throw error;
    }
  }

  async sendTransferRevocationEmail(
    email: string,
    studentName: string,
    schoolName: string
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error(
        'No FROM email address configured. Check MAIL_FROM or SMTP_FROM environment variable.'
      );
      throw new Error('Email configuration error: No FROM address');
    }

    const mailOptions = {
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: `Transfer Access Code Revoked - ${schoolName}`,
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Transfer Access Code Revoked</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml()}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            <h2 style="color: #1f2937; margin-top: 0;">Transfer Access Code Revoked</h2>
            <p>Hi ${htmlEsc(studentName)},</p>
            <p>The Transfer Access Code (TAC) that was previously generated for your transfer from <strong>${htmlEsc(schoolName)}</strong> has been revoked.</p>
            <div style="background-color: #fee2e2; border-left: 4px solid #ef4444; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #991b1b; font-weight: bold;">What this means:</p>
              <ul style="margin: 10px 0 0 20px; color: #991b1b; padding-left: 0;">
                <li>The previously issued TAC is no longer valid</li>
                <li>You will need to request a new TAC if you still wish to transfer</li>
                <li>The receiving school cannot use the old TAC to initiate your transfer</li>
              </ul>
            </div>
            <p style="color: #6b7280; font-size: 14px; margin-top: 30px;">
              <strong>Next Steps:</strong> If you still need to transfer, please contact <strong>${htmlEsc(schoolName)}</strong> to request a new Transfer Access Code.
            </p>
            <p style="color: #6b7280; font-size: 14px; margin-top: 20px;">
              <strong>Note:</strong> If you did not expect this revocation, please contact <strong>${htmlEsc(schoolName)}</strong> for more information.
            </p>
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              © ${new Date().getFullYear()} Schoolbud. All rights reserved.<br><span style="color: #9ca3af;">— Bud, your school bud</span>
            </p>
          </div>
        </body>
        </html>
      `,
    };

    try {
      this.logger.log(`Attempting to send transfer revocation email to ${email} from ${fromEmail}`);
      const result = await this.dispatchMail(mailOptions);
      this.logger.log(
        `Transfer revocation email sent successfully to ${email}. MessageId: ${result.messageId}`
      );
    } catch (error: any) {
      this.logger.error(`Failed to send transfer revocation email to ${email}:`, error);
      this.logger.error(`Error details: ${error.message}`);
      if (error.response) {
        this.logger.error(`SMTP Response: ${error.response}`);
      }
      if (error.code) {
        this.logger.error(`Error code: ${error.code}`);
      }
      throw error;
    }
  }

  async sendTeacherClassAssignmentEmail(
    email: string,
    teacherName: string,
    className: string,
    classLevel: string | null,
    subject: string | null,
    isPrimary: boolean,
    schoolType: string,
    schoolName: string,
    academicYear: string
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error(
        'No FROM email address configured. Check MAIL_FROM or SMTP_FROM environment variable.'
      );
      throw new Error('Email configuration error: No FROM address');
    }

    const frontendUrl = this.getFrontendUrl();
    const loginUrl = `${frontendUrl}/auth/login`;

    const roleTitle = isPrimary 
      ? (schoolType === 'SECONDARY' ? 'Form Teacher' : 'Primary Class Teacher')
      : (subject ? 'Subject Teacher' : 'Class Instructor');

    const assignmentDescription = schoolType === 'SECONDARY' && isPrimary
      ? 'As a <strong>Form Teacher</strong>, you are responsible for managing student welfare, attendance, and the overall administrative context of your class.'
      : schoolType === 'SECONDARY' && !isPrimary
      ? `You have been assigned to teach <strong>${htmlEsc(subject)}</strong>. You can now manage the curriculum, grades, and resources for this subject.`
      : 'You can now access your class dashboard to manage students, grades, curriculum, and all class activities.';

    const mailOptions = {
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: `${roleTitle} Assignment - ${schoolName}`,
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Class Assignment</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml()}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            <h2 style="color: #1f2937; margin-top: 0;">Class Assignment Notification</h2>
            <p>Hi ${htmlEsc(teacherName)},</p>
            <p>You have been assigned to a class at <strong>${htmlEsc(schoolName)}</strong>.</p>
            <div style="background-color: #eff6ff; border-left: 4px solid #3b82f6; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #1e40af; font-weight: bold; font-size: 14px;">Class Details:</p>
              <p style="margin: 10px 0 0 0; color: #1e40af;">
                <strong>Class Name:</strong> ${htmlEsc(className)}<br>
                ${classLevel ? `<strong>Class Level:</strong> ${htmlEsc(classLevel)}<br>` : ''}
                ${subject ? `<strong>Subject:</strong> ${htmlEsc(subject)}<br>` : ''}
                <strong>Academic Year:</strong> ${htmlEsc(academicYear)}<br>
                <strong>Role:</strong> ${htmlEsc(roleTitle)}
              </p>
            </div>
            <p style="color: #6b7280; font-size: 14px; margin-top: 30px;">
              ${assignmentDescription}
            </p>
            <div style="text-align: center; margin: 30px 0;">
              <a href="${loginUrl}" style="background-color: #3b82f6; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold;">Access Dashboard</a>
            </div>
            <p style="color: #6b7280; font-size: 14px; margin-top: 20px;">
              <strong>Note:</strong> If you have any questions about this assignment, please contact your school administrator.
            </p>
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              © ${new Date().getFullYear()} Schoolbud. All rights reserved.<br><span style="color: #9ca3af;">— Bud, your school bud</span>
            </p>
          </div>
        </body>
        </html>
      `,
    };

    try {
      this.logger.log(
        `Attempting to send teacher class assignment email to ${email} from ${fromEmail}`
      );
      const result = await this.dispatchMail(mailOptions);
      this.logger.log(
        `Teacher class assignment email sent successfully to ${email}. MessageId: ${result.messageId}`
      );
    } catch (error: any) {
      this.logger.error(`Failed to send teacher class assignment email to ${email}:`, error);
      this.logger.error(`Error details: ${error.message}`);
      if (error.response) {
        this.logger.error(`SMTP Response: ${error.response}`);
      }
      if (error.code) {
        this.logger.error(`Error code: ${error.code}`);
      }
      throw error;
    }
  }

  async sendTeacherClassRemovalEmail(
    email: string,
    teacherName: string,
    className: string,
    classLevel: string | null,
    subject: string | null,
    schoolName: string
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error(
        'No FROM email address configured. Check MAIL_FROM or SMTP_FROM environment variable.'
      );
      throw new Error('Email configuration error: No FROM address');
    }

    const mailOptions = {
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: `Class Assignment Removed - ${schoolName}`,
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Class Assignment Removed</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml()}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            <h2 style="color: #1f2937; margin-top: 0;">Class Assignment Removed</h2>
            <p>Hi ${htmlEsc(teacherName)},</p>
            <p>Your assignment to a class at <strong>${htmlEsc(schoolName)}</strong> has been removed.</p>
            <div style="background-color: #fee2e2; border-left: 4px solid #ef4444; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #991b1b; font-weight: bold; font-size: 14px;">Removed Assignment:</p>
              <p style="margin: 10px 0 0 0; color: #991b1b;">
                <strong>Class Name:</strong> ${htmlEsc(className)}<br>
                ${classLevel ? `<strong>Class Level:</strong> ${htmlEsc(classLevel)}<br>` : ''}
                ${subject ? `<strong>Subject:</strong> ${htmlEsc(subject)}` : ''}
              </p>
            </div>
            <p style="color: #6b7280; font-size: 14px; margin-top: 30px;">
              You will no longer have access to manage this class. If you believe this is an error, please contact your school administrator.
            </p>
            <p style="color: #6b7280; font-size: 14px; margin-top: 20px;">
              <strong>Note:</strong> If you have any questions about this change, please contact <strong>${htmlEsc(schoolName)}</strong>.
            </p>
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              © ${new Date().getFullYear()} Schoolbud. All rights reserved.<br><span style="color: #9ca3af;">— Bud, your school bud</span>
            </p>
          </div>
        </body>
        </html>
      `,
    };

    try {
      this.logger.log(
        `Attempting to send teacher class removal email to ${email} from ${fromEmail}`
      );
      const result = await this.dispatchMail(mailOptions);
      this.logger.log(
        `Teacher class removal email sent successfully to ${email}. MessageId: ${result.messageId}`
      );
    } catch (error: any) {
      this.logger.error(`Failed to send teacher class removal email to ${email}:`, error);
      this.logger.error(`Error details: ${error.message}`);
      if (error.response) {
        this.logger.error(`SMTP Response: ${error.response}`);
      }
      if (error.code) {
        this.logger.error(`Error code: ${error.code}`);
      }
      throw error;
    }
  }

  async sendPermissionAssignmentEmail(
    email: string,
    adminName: string,
    permissions: Array<{ resource: string; type: string; description?: string }>,
    schoolName: string
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error(
        'No FROM email address configured. Check MAIL_FROM or SMTP_FROM environment variable.'
      );
      throw new Error('Email configuration error: No FROM address');
    }

    const frontendUrl = this.getFrontendUrl();
    const loginUrl = `${frontendUrl}/auth/login`;

    // Group permissions by resource
    const permissionsByResource: Record<string, Array<{ type: string; description?: string }>> = {};
    permissions.forEach((perm) => {
      if (!permissionsByResource[perm.resource]) {
        permissionsByResource[perm.resource] = [];
      }
      permissionsByResource[perm.resource].push({ type: perm.type, description: perm.description });
    });

    const permissionsList = Object.entries(permissionsByResource)
      .map(([resource, perms]) => {
        const types = perms.map((p) => p.type).join(', ');
        return `<li><strong>${htmlEsc(resource)}:</strong> ${htmlEsc(types)}</li>`;
      })
      .join('');

    const mailOptions = {
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: `Permissions Updated - ${schoolName}`,
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Permissions Updated</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml()}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            <h2 style="color: #1f2937; margin-top: 0;">Permissions Updated</h2>
            <p>Hi ${htmlEsc(adminName)},</p>
            <p>Your permissions have been updated at <strong>${htmlEsc(schoolName)}</strong>.</p>
            <div style="background-color: #f3e8ff; border-left: 4px solid #8b5cf6; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #6b21a8; font-weight: bold; font-size: 14px;">Your Updated Permissions:</p>
              <ul style="margin: 10px 0 0 20px; color: #6b21a8; padding-left: 0;">
                ${permissionsList}
              </ul>
            </div>
            <p style="color: #6b7280; font-size: 14px; margin-top: 30px;">
              You can now access the corresponding sections in your dashboard based on your assigned permissions.
            </p>
            <div style="text-align: center; margin: 30px 0;">
              <a href="${loginUrl}" style="background-color: #3b82f6; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold;">Access Dashboard</a>
            </div>
            <p style="color: #6b7280; font-size: 14px; margin-top: 20px;">
              <strong>Note:</strong> If you have any questions about your permissions, please contact your school administrator.
            </p>
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              © ${new Date().getFullYear()} Schoolbud. All rights reserved.<br><span style="color: #9ca3af;">— Bud, your school bud</span>
            </p>
          </div>
        </body>
        </html>
      `,
    };

    try {
      this.logger.log(
        `Attempting to send permission assignment email to ${email} from ${fromEmail}`
      );
      const result = await this.dispatchMail(mailOptions);
      this.logger.log(
        `Permission assignment email sent successfully to ${email}. MessageId: ${result.messageId}`
      );
    } catch (error: any) {
      this.logger.error(`Failed to send permission assignment email to ${email}:`, error);
      this.logger.error(`Error details: ${error.message}`);
      if (error.response) {
        this.logger.error(`SMTP Response: ${error.response}`);
      }
      if (error.code) {
        this.logger.error(`Error code: ${error.code}`);
      }
      throw error;
    }
  }

  /**
   * Get common email headers for better deliverability
   */
  private getEmailHeaders(replyTo?: string): Record<string, string> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');
    const replyToEmail = replyTo || this.configService.get<string>('MAIL_REPLY_TO') || fromEmail;
    const messageId = `<${Date.now()}-${Math.random().toString(36).substring(2, 15)}@myschoolbud.com>`;

    return {
      'Message-ID': messageId,
      'X-Mailer': 'Schoolbud',
      'List-Unsubscribe': `<mailto:${replyToEmail}?subject=unsubscribe>`,
      'Precedence': 'bulk',
      'X-Auto-Response-Suppress': 'All', // Prevents auto-replies
    };
  }

  /**
   * Get formatted From address with display name
   */
  private getFormattedFrom(displayName?: string | null): string {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');
    const fromName =
      (displayName && displayName.trim()) ||
      this.configService.get<string>('MAIL_FROM_NAME') ||
      'Bud';
    return `"${fromName}" <${fromEmail}>`;
  }

  private async formattedFromForSchool(schoolId?: string | null): Promise<string> {
    if (!schoolId) return this.getFormattedFrom();
    try {
      const policy = await this.schoolSettingsService.getNotificationPolicy(schoolId);
      return this.getFormattedFrom(policy.emailSenderName);
    } catch {
      return this.getFormattedFrom();
    }
  }

  /**
   * Get Reply-To address
   */
  private getReplyTo(): string {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');
    return this.configService.get<string>('MAIL_REPLY_TO') || fromEmail || '';
  }

  /**
   * Headers that keep OTP mail out of bulk/newsletter treatment so Gmail
   * can surface the Copy-code action in the message and notification.
   */
  private otpMailHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.getEmailHeaders(),
      'X-Priority': '1',
      Importance: 'high',
    };
    delete headers['Precedence'];
    return headers;
  }

  /**
   * Copy-friendly OTP payload:
   * - code in the subject so lock-screen / Gmail notifications can copy it
   * - JSON-LD OneTimePasscode so Gmail can inject a Copy-code chip
   * - origin-bound `@domain #code` line for iOS/Android autofill
   * - large selectable code block with a Copy-code label in the HTML
   */
  private otpCopySupport(otpCode: string): {
    jsonLd: string;
    originLine: string;
    codeBlockHtml: string;
    subject: string;
    verificationSentence: string;
  } {
    const originLine = `@myschoolbud.com #${otpCode}`;
    const verificationSentence = `Your Schoolbud verification code is ${otpCode}`;
    const jsonLd = `<script type="application/ld+json">${JSON.stringify({
      '@context': 'http://schema.org',
      '@type': 'EmailMessage',
      description: verificationSentence,
      about: {
        '@type': 'OneTimePasscode',
        code: otpCode,
      },
    })}</script>`;
    const codeBlockHtml = `
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin: 30px 0;">
              <tr>
                <td align="center" style="background-color: #eff6ff; border: 2px solid #3b82f6; padding: 24px 20px; border-radius: 8px;">
                  <p style="margin: 0 0 8px; color: #1e40af; font-size: 12px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase;">Verification code</p>
                  <p style="margin: 0; color: #1e40af; font-size: 36px; font-weight: 700; letter-spacing: 8px; font-family: 'Courier New', Consolas, monospace; -webkit-user-select: all; user-select: all;">${otpCode}</p>
                  <p style="margin: 14px 0 0; color: #1e40af; font-size: 13px; font-weight: 700;">Copy code</p>
                </td>
              </tr>
            </table>
            <div style="display:none; font-size:0; line-height:0; max-height:0; overflow:hidden; opacity:0;">
              ${verificationSentence}
              ${originLine}
            </div>`;
    return {
      jsonLd,
      originLine,
      codeBlockHtml,
      subject: `${otpCode} is your Schoolbud verification code`,
      verificationSentence,
    };
  }

  async verifyConnection(): Promise<boolean> {
    if (this.driver !== 'gmail' || !this.transporter) {
      this.logger.log(`Skipping SMTP verify (driver=${this.driver})`);
      return true;
    }
    try {
      await this.transporter.verify();
      this.logger.log('SMTP connection verified');
      return true;
    } catch (error) {
      this.logger.error('SMTP connection failed:', error);
      return false;
    }
  }

  /**
   * Send session start notification email to all school members
   */
  async sendSessionStartEmail(
    email: string,
    recipientName: string,
    role: string,
    sessionName: string,
    termName: string,
    startDate: Date,
    endDate: Date,
    schoolName: string,
    schoolId?: string,
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error('No FROM email address configured.');
      throw new Error('Email configuration error: No FROM address');
    }

    const frontendUrl = this.getFrontendUrl();
    const loginUrl = `${frontendUrl}/auth/login`;

    const mailOptions = {
      from: await this.formattedFromForSchool(schoolId),
      replyTo: this.getReplyTo(),
      to: email,
      subject: `New Academic Session Started - ${sessionName} - ${schoolName}`,
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>New Academic Session Started</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml('🎓 New Session Started!')}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            <h2 style="color: #1f2937; margin-top: 0;">Welcome to ${htmlEsc(sessionName)}</h2>
            <p>Hi ${htmlEsc(recipientName)},</p>
            <p>A new academic session has begun at <strong>${htmlEsc(schoolName)}</strong>. We're excited to have you as part of this journey!</p>
            <div style="background-color: #d1fae5; border-left: 4px solid #10b981; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #065f46; font-weight: bold; font-size: 16px;">📅 Session Details</p>
              <table style="margin-top: 10px; color: #065f46;">
                <tr><td style="padding: 5px 15px 5px 0;"><strong>Session:</strong></td><td>${htmlEsc(sessionName)}</td></tr>
                <tr><td style="padding: 5px 15px 5px 0;"><strong>Current Term:</strong></td><td>${htmlEsc(termName)}</td></tr>
                <tr><td style="padding: 5px 15px 5px 0;"><strong>Start Date:</strong></td><td>${startDate.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}</td></tr>
                <tr><td style="padding: 5px 15px 5px 0;"><strong>End Date:</strong></td><td>${endDate.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}</td></tr>
              </table>
            </div>
            <p>As a <strong>${htmlEsc(role)}</strong>, you can now access your dashboard for the new session.</p>
            <div style="text-align: center; margin: 30px 0;">
              <a href="${loginUrl}" style="background-color: #10b981; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold;">Go to Dashboard</a>
            </div>
            <p style="color: #6b7280; font-size: 14px; margin-top: 20px;">
              We wish you a productive and successful academic session!
            </p>
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              © ${new Date().getFullYear()} Schoolbud. All rights reserved.<br><span style="color: #9ca3af;">— Bud, your school bud</span>
            </p>
          </div>
        </body>
        </html>
      `,
    };

    try {
      await this.dispatchMail(mailOptions);
      this.logger.log(`Session start email sent successfully to ${email}`);
    } catch (error: any) {
      this.logger.error(`Failed to send session start email to ${email}:`, error.message);
      throw error;
    }
  }

  /**
   * Send term start notification email to all school members
   */
  async sendTermStartEmail(
    email: string,
    recipientName: string,
    role: string,
    sessionName: string,
    termName: string,
    startDate: Date,
    endDate: Date,
    schoolName: string,
    schoolId?: string,
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error('No FROM email address configured.');
      throw new Error('Email configuration error: No FROM address');
    }

    const frontendUrl = this.getFrontendUrl();
    const loginUrl = `${frontendUrl}/auth/login`;

    const mailOptions = {
      from: await this.formattedFromForSchool(schoolId),
      replyTo: this.getReplyTo(),
      to: email,
      subject: `${termName} Has Started - ${sessionName} - ${schoolName}`,
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>New Term Started</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml(`📚 ${termName} Has Started!`)}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            <h2 style="color: #1f2937; margin-top: 0;">Welcome Back!</h2>
            <p>Hi ${htmlEsc(recipientName)},</p>
            <p>A new term has begun at <strong>${htmlEsc(schoolName)}</strong>. Get ready for an exciting period of learning and growth!</p>
            <div style="background-color: #dbeafe; border-left: 4px solid #3b82f6; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #1e40af; font-weight: bold; font-size: 16px;">📅 Term Details</p>
              <table style="margin-top: 10px; color: #1e40af;">
                <tr><td style="padding: 5px 15px 5px 0;"><strong>Session:</strong></td><td>${htmlEsc(sessionName)}</td></tr>
                <tr><td style="padding: 5px 15px 5px 0;"><strong>Term:</strong></td><td>${htmlEsc(termName)}</td></tr>
                <tr><td style="padding: 5px 15px 5px 0;"><strong>Start Date:</strong></td><td>${startDate.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}</td></tr>
                <tr><td style="padding: 5px 15px 5px 0;"><strong>End Date:</strong></td><td>${endDate.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}</td></tr>
              </table>
            </div>
            <p>As a <strong>${htmlEsc(role)}</strong>, you can now access your dashboard for the new term.</p>
            <div style="text-align: center; margin: 30px 0;">
              <a href="${loginUrl}" style="background-color: #3b82f6; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold;">Go to Dashboard</a>
            </div>
            <p style="color: #6b7280; font-size: 14px; margin-top: 20px;">
              We wish you a productive term ahead!
            </p>
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              © ${new Date().getFullYear()} Schoolbud. All rights reserved.<br><span style="color: #9ca3af;">— Bud, your school bud</span>
            </p>
          </div>
        </body>
        </html>
      `,
    };

    try {
      await this.dispatchMail(mailOptions);
      this.logger.log(`Term start email sent successfully to ${email}`);
    } catch (error: any) {
      this.logger.error(`Failed to send term start email to ${email}:`, error.message);
      throw error;
    }
  }

  /**
   * Send student promotion notification email
   */
  async sendStudentPromotionEmail(
    email: string,
    studentName: string,
    previousClass: string,
    newClass: string,
    sessionName: string,
    schoolName: string,
    schoolId?: string,
  ): Promise<void> {
    const brand = await this.emailBrand(schoolId);
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error('No FROM email address configured.');
      throw new Error('Email configuration error: No FROM address');
    }

    const frontendUrl = this.getFrontendUrl();
    const loginUrl = `${frontendUrl}/auth/login`;

    const mailOptions = {
      from: schoolId ? await this.formattedFromForSchool(schoolId) : this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: `🎉 Congratulations! You've Been Promoted - ${schoolName}`,
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Class Promotion</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml(brand.isSchool ? brand.name : '🎉 Congratulations!', brand)}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            <h2 style="color: #1f2937; margin-top: 0;">You've Been Promoted!</h2>
            <p>Dear ${htmlEsc(studentName)},</p>
            <p>We are thrilled to inform you that you have been successfully promoted to the next class level at <strong>${htmlEsc(schoolName)}</strong>!</p>
            <div style="background-color: #f3e8ff; border-left: 4px solid #8b5cf6; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #6b21a8; font-weight: bold; font-size: 16px;">🏆 Your Promotion Details</p>
              <table style="margin-top: 10px; color: #6b21a8;">
                <tr><td style="padding: 5px 15px 5px 0;"><strong>Previous Class:</strong></td><td>${htmlEsc(previousClass)}</td></tr>
                <tr><td style="padding: 5px 15px 5px 0;"><strong>New Class:</strong></td><td style="font-weight: bold; color: #059669;">${htmlEsc(newClass)}</td></tr>
                <tr><td style="padding: 5px 15px 5px 0;"><strong>Session:</strong></td><td>${htmlEsc(sessionName)}</td></tr>
              </table>
            </div>
            <div style="background-color: #fef3c7; border-left: 4px solid #f59e0b; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #92400e;">
                🌟 This achievement reflects your hard work and dedication. Keep up the excellent effort in your new class!
              </p>
            </div>
            <div style="text-align: center; margin: 30px 0;">
              <a href="${loginUrl}" style="background-color: #8b5cf6; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold;">View Your Dashboard</a>
            </div>
            <p style="color: #6b7280; font-size: 14px; margin-top: 20px;">
              Best wishes for a successful academic year ahead!
            </p>
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              Sent by ${htmlEsc(schoolName)}
            </p>
            ${this.sentThroughSchoolbudHtml()}
          </div>
        </body>
        </html>
      `,
    };

    try {
      await this.dispatchMail(mailOptions);
      this.logger.log(`Promotion email sent successfully to ${email}`);
    } catch (error: any) {
      this.logger.error(`Failed to send promotion email to ${email}:`, error.message);
      throw error;
    }
  }

  /**
   * Send bulk emails (for session/term notifications)
   * Sends emails in batches to avoid overwhelming the SMTP server
   */
  async sendBulkEmails(
    emails: Array<{
      to: string;
      name: string;
      role: string;
    }>,
    emailType: 'session' | 'term',
    sessionName: string,
    termName: string,
    startDate: Date,
    endDate: Date,
    schoolName: string,
    schoolId?: string,
  ): Promise<{ sent: number; failed: number }> {
    let sent = 0;
    let failed = 0;

    // Process in batches of 10 to avoid rate limits
    const batchSize = 10;
    for (let i = 0; i < emails.length; i += batchSize) {
      const batch = emails.slice(i, i + batchSize);

      await Promise.all(
        batch.map(async (recipient) => {
          try {
            if (emailType === 'session') {
              await this.sendSessionStartEmail(
                recipient.to,
                recipient.name,
                recipient.role,
                sessionName,
                termName,
                startDate,
                endDate,
                schoolName,
                schoolId,
              );
            } else {
              await this.sendTermStartEmail(
                recipient.to,
                recipient.name,
                recipient.role,
                sessionName,
                termName,
                startDate,
                endDate,
                schoolName,
                schoolId,
              );
            }
            sent++;
          } catch (error) {
            this.logger.error(`Failed to send ${emailType} email to ${recipient.to}`);
            failed++;
          }
        })
      );

      // Small delay between batches
      if (i + batchSize < emails.length) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    this.logger.log(`Bulk ${emailType} emails completed: ${sent} sent, ${failed} failed`);
    return { sent, failed };
  }

  /**
   * Fee notices (bills, receipts, reminders). One clean, school-branded layout; every value is
   * escaped because `message` can be the school's own words. `cta.path` is resolved on the
   * school's own portal; leave `cta` out for recipients without a login (guardians).
   */
  async sendFeeNoticeEmail(opts: {
    schoolId: string;
    schoolName: string;
    to: string;
    subject: string;
    heading: string;
    greeting: string;
    message: string;
    rows?: Array<[string, string]>;
    note?: string | null;
    cta?: { label: string; path: string } | null;
    tone?: 'info' | 'success' | 'warning';
    /** Line above the heading; defaults to "<school> · Bursary" */
    label?: string;
    /** Footer text; defaults to the bursary footer */
    footer?: string;
    /** Send as Schoolbud rather than under the school's sender name */
    fromPlatform?: boolean;
  }): Promise<void> {
    const esc = (v: string) =>
      v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const para = (v: string) => esc(v).replace(/\r?\n/g, '<br>');
    const accent = opts.tone === 'success' ? '#059669' : opts.tone === 'warning' ? '#d97706' : '#2563eb';
    const [base, brand] = await Promise.all([
      opts.cta ? this.resolveFrontendUrl(opts.schoolId) : Promise.resolve(''),
      opts.fromPlatform ? Promise.resolve(this.schoolbudBrand()) : this.emailBrand(opts.schoolId),
    ]);
    const rows = (opts.rows ?? [])
      .map(
        ([k, v], i) =>
          `<tr><td style="padding:10px 0;color:#6b7280;font-size:14px;${i ? 'border-top:1px solid #f1f5f9;' : ''}">${esc(k)}</td><td style="padding:10px 0;text-align:right;font-weight:600;color:#111827;font-size:14px;${i ? 'border-top:1px solid #f1f5f9;' : ''}">${esc(v)}</td></tr>`,
      )
      .join('');
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${esc(opts.subject)}</title></head>
<body style="margin:0;padding:24px 12px;background:#f3f4f6;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1f2937;">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb;">
  <div style="padding:16px 24px;border-bottom:1px solid #f1f5f9;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
    <td style="vertical-align:middle;padding-right:10px;"><img src="${esc(brand.logoUrl)}" alt="${esc(brand.name)}" width="${brand.isSchool ? 40 : 28}" height="${brand.isSchool ? 40 : 28}" style="display:block;width:${brand.isSchool ? 40 : 28}px;height:${brand.isSchool ? 40 : 28}px;border:0;border-radius:6px;" /></td>
    <td style="vertical-align:middle;font-size:13px;font-weight:600;color:#6b7280;letter-spacing:.02em;">${esc(opts.label ?? `${htmlEsc(opts.schoolName)} · Bursary`)}</td>
  </tr></table></div>
  <div style="padding:28px 24px 8px;">
    <div style="width:40px;height:4px;border-radius:4px;background:${accent};margin-bottom:18px;"></div>
    <h1 style="margin:0 0 14px;font-size:22px;line-height:1.3;color:#111827;">${esc(opts.heading)}</h1>
    <p style="margin:0 0 10px;font-size:15px;line-height:1.6;">${esc(opts.greeting)}</p>
    <p style="margin:0 0 18px;font-size:15px;line-height:1.6;">${para(opts.message)}</p>
    ${rows ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:4px 0 18px;">${rows}</table>` : ''}
    ${opts.cta ? `<div style="margin:8px 0 22px;"><a href="${esc(base + opts.cta.path)}" style="display:inline-block;background:${accent};color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:10px;">${esc(opts.cta.label)}</a></div>` : ''}
    ${opts.note ? `<p style="margin:0 0 20px;font-size:13px;line-height:1.6;color:#6b7280;">${para(opts.note)}</p>` : ''}
  </div>
  <div style="padding:16px 24px;background:#f9fafb;font-size:12px;color:#9ca3af;line-height:1.5;">${esc(opts.footer ?? `Sent by ${htmlEsc(opts.schoolName)}. Questions about this? Reply to the school's bursary directly.`)}${opts.fromPlatform ? '' : this.sentThroughSchoolbudHtml()}</div>
</div></body></html>`;

    await this.dispatchMail({
      from: opts.fromPlatform ? this.getFormattedFrom('Schoolbud') : await this.formattedFromForSchool(opts.schoolId),
      replyTo: this.getReplyTo(),
      to: opts.to,
      subject: opts.subject,
      headers: this.getEmailHeaders(),
      html,
    });
    this.logger.log(`Fee notice sent: "${opts.subject}"`);
  }

  /** Schoolbud's own billing emails to a school: charge reminders, receipts, failed charges. */
  async sendBillingEmail(opts: {
    schoolId: string;
    schoolName: string;
    to: string;
    subject: string;
    heading: string;
    message: string;
    rows?: Array<[string, string]>;
    note?: string | null;
    tone?: 'info' | 'success' | 'warning';
  }): Promise<void> {
    await this.sendFeeNoticeEmail({
      ...opts,
      greeting: 'Hello,',
      cta: { label: 'Open plan & billing', path: '/dashboard/school/subscription' },
      label: `Schoolbud · ${opts.schoolName}`,
      footer: "You get this email because you manage your school's Schoolbud plan. Turn off auto-renew any time on the Plan & billing page.",
      fromPlatform: true,
    });
  }

  /**
   * Send school profile edit verification email
   */
  async sendSchoolProfileEditVerificationEmail(
    email: string,
    name: string,
    schoolName: string,
    token: string,
    verificationUrl: string,
    changes: any
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error(
        'No FROM email address configured. Check MAIL_FROM or SMTP_FROM environment variable.'
      );
      throw new Error('Email configuration error: No FROM address');
    }

    // Format changes for display
    const changesList: string[] = [];
    if (changes.levels) {
      if (changes.levels.primary !== undefined) {
        changesList.push(`Primary School: ${changes.levels.primary ? 'Enable' : 'Disable'}`);
      }
      if (changes.levels.secondary !== undefined) {
        changesList.push(`Secondary School: ${changes.levels.secondary ? 'Enable' : 'Disable'}`);
      }
      if (changes.levels.tertiary !== undefined) {
        changesList.push(`Tertiary/University: ${changes.levels.tertiary ? 'Enable' : 'Disable'}`);
      }
    }
    if (changes.name) changesList.push(`School Name: ${changes.name}`);
    if (changes.address) changesList.push(`Address: ${changes.address}`);
    if (changes.city) changesList.push(`City: ${changes.city}`);
    if (changes.state) changesList.push(`State: ${changes.state}`);
    if (changes.phone) changesList.push(`Phone: ${changes.phone}`);
    if (changes.email) changesList.push(`Email: ${changes.email}`);

    const mailOptions = {
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: `Verify School Profile Changes - ${schoolName}`,
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Verify School Profile Changes</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml()}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            <h2 style="color: #1f2937; margin-top: 0;">Verify School Profile Changes</h2>
            <p>Hi ${htmlEsc(name)},</p>
            <p>A request has been made to update the profile information for <strong>${htmlEsc(schoolName)}</strong>.</p>
            
            <div style="background-color: #eff6ff; border-left: 4px solid #3b82f6; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <h3 style="margin-top: 0; color: #1e40af;">Proposed Changes:</h3>
              <ul style="margin: 0; padding-left: 20px; color: #1e40af;">
                ${changesList.map((change) => `<li>${htmlEsc(change)}</li>`).join('')}
              </ul>
            </div>

            <p>To verify and apply these changes, please click the button below:</p>
            <div style="text-align: center; margin: 30px 0;">
              <a href="${verificationUrl}" style="background-color: #3b82f6; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold;">Verify Changes</a>
            </div>
            
            <div style="background-color: #fef3c7; border-left: 4px solid #f59e0b; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #92400e; font-size: 14px;">
                <strong>Security Token:</strong><br>
                <code style="background-color: white; padding: 8px; border-radius: 4px; font-size: 12px; word-break: break-all; display: inline-block; margin-top: 8px;">${token}</code>
              </p>
            </div>

            <p style="color: #6b7280; font-size: 14px;">Or copy and paste this link into your browser:</p>
            <p style="color: #6b7280; font-size: 12px; word-break: break-all;">${verificationUrl}</p>
            
            <p style="color: #6b7280; font-size: 14px; margin-top: 30px;">
              <strong>Note:</strong> This verification link will expire in 24 hours. If you didn't request these changes, please ignore this email or contact support immediately.
            </p>
            
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              © ${new Date().getFullYear()} Schoolbud. All rights reserved.<br><span style="color: #9ca3af;">— Bud, your school bud</span>
            </p>
          </div>
        </body>
        </html>
      `,
    };

    try {
      this.logger.log(`Attempting to send school profile edit verification email to ${email}`);
      const result = await this.dispatchMail(mailOptions);
      this.logger.log(
        `School profile edit verification email sent successfully to ${email}. MessageId: ${result.messageId}`
      );
    } catch (error: any) {
      this.logger.error(`Failed to send email to ${email}:`, error);
      throw error;
    }
  }

  /**
   * Send login OTP email
   */
  async sendLoginOtpEmail(
    email: string,
    name: string,
    otpCode: string,
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER') ||
      this.configService.get<string>('SMTP_USER');

    if (!fromEmail) {
      this.logger.error(
        'No FROM email address configured. Check MAIL_FROM or SMTP_FROM environment variable.',
      );
      throw new Error('Email configuration error: No FROM address');
    }

    const otp = this.otpCopySupport(otpCode);

    // Plain text version for better deliverability + OS copy/autofill
    const textVersion = `Hi ${name},

You've requested to log in to your Schoolbud account.

${otp.verificationSentence}

This code will expire in 10 minutes. Do not share this code with anyone.

If you didn't request this code, please ignore this email or contact support immediately.

${otp.originLine}

© ${new Date().getFullYear()} Schoolbud. All rights reserved.

— Bud, your school bud`;

    const mailOptions = {
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: otp.subject,
      headers: this.otpMailHeaders(),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Login Verification Code</title>
          ${otp.jsonLd}
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml()}
          <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
            <h2 style="color: #1f2937; margin-top: 0;">Login Verification Code</h2>
            <p>Hi ${htmlEsc(name)},</p>
            <p>You've requested to log in to your Schoolbud account. Use the verification code below to complete your login:</p>
            <p>${otp.verificationSentence}</p>
            ${otp.codeBlockHtml}

            <p style="color: #6b7280; font-size: 14px;">
              <strong>Important:</strong> This code will expire in 10 minutes. Do not share this code with anyone.
            </p>
            
            <div style="background-color: #fef3c7; border-left: 4px solid #f59e0b; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0; color: #92400e; font-size: 14px;">
                <strong>Security Notice:</strong> If you didn't request this code, please ignore this email or contact support immediately.
              </p>
            </div>
            
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
            <p style="color: #9ca3af; font-size: 12px; text-align: center; margin: 0;">
              © ${new Date().getFullYear()} Schoolbud. All rights reserved.<br><span style="color: #9ca3af;">— Bud, your school bud</span>
            </p>
          </div>
        </body>
        </html>
      `,
      text: textVersion, // Plain text version for better deliverability
    };

    try {
      this.logger.log(`Attempting to send login OTP email to ${email}`);
      const result = await this.dispatchMail(mailOptions);
      this.logger.log(
        `Login OTP email sent successfully to ${email}. MessageId: ${result.messageId}`,
      );
    } catch (error: any) {
      this.logger.error(`Failed to send login OTP email to ${email}:`, error);
      throw error;
    }
  }

  /**
   * Send OTP email for in-app password change verification
   */
  async sendPasswordChangeOtpEmail(
    email: string,
    name: string,
    otpCode: string,
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER');

    if (!fromEmail) {
      throw new Error('Email configuration error: No FROM address');
    }

    const otp = this.otpCopySupport(otpCode);
    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Verify Password Change</title>
        ${otp.jsonLd}
      </head>
      <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
        ${this.getEmailHeaderHtml()}
        <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
          <h2 style="color: #1f2937; margin-top: 0;">Verify Your Password Change</h2>
          <p>Hi ${htmlEsc(name)},</p>
          <p>You requested to change your password. Use the verification code below to complete the change:</p>
          <p>${otp.verificationSentence}</p>
          ${otp.codeBlockHtml}
          <p style="color: #6b7280; font-size: 14px;">This code expires in 10 minutes. Do not share it with anyone.</p>
          <div style="background-color: #fef3c7; border-left: 4px solid #f59e0b; padding: 15px; margin: 20px 0; border-radius: 4px;">
            <p style="margin: 0; color: #92400e; font-size: 14px;">If you didn't request this change, please secure your account and contact support.</p>
          </div>
          <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
          <p style="color: #9ca3af; font-size: 12px; text-align: center;">© ${new Date().getFullYear()} Schoolbud.</p>
        </div>
      </body>
      </html>
    `;

    await this.dispatchMail({
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: otp.subject,
      headers: this.otpMailHeaders(),
      html,
      text: `Hi ${name},\n\n${otp.verificationSentence}\n\nThis code expires in 10 minutes. Do not share it with anyone.\n\n${otp.originLine}\n`,
    });
    this.logger.log(`Password change OTP email sent to ${email}`);
  }

  /**
   * Send OTP email for forgot-password (reset) verification
   */
  async sendPasswordResetOtpEmail(
    email: string,
    name: string,
    otpCode: string,
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER');

    if (!fromEmail) {
      throw new Error('Email configuration error: No FROM address');
    }

    const frontendUrl = this.getFrontendUrl().replace(/\/+$/, '');
    const continueUrl = `${frontendUrl}/auth/forgot-password?identifier=${encodeURIComponent(email)}`;
    const otp = this.otpCopySupport(otpCode);

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Reset Your Password</title>
        ${otp.jsonLd}
      </head>
      <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
        ${this.getEmailHeaderHtml()}
        <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
          <h2 style="color: #1f2937; margin-top: 0;">Reset Your Password</h2>
          <p>Hi ${htmlEsc(name)},</p>
          <p>We received a request to reset your password. Enter this 6-digit code on the Schoolbud reset page, then choose a new password:</p>
          <p>${otp.verificationSentence}</p>
          ${otp.codeBlockHtml}
          <p style="color: #6b7280; font-size: 14px;">This code expires in 10 minutes. Do not share it with anyone.</p>
          <div style="text-align: center; margin: 24px 0;">
            <a href="${continueUrl}" style="background-color: #3b82f6; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold;">Enter code and set password</a>
          </div>
          <p style="color: #6b7280; font-size: 12px; word-break: break-all;">Or open: ${continueUrl}</p>
          <p style="color: #6b7280; font-size: 14px;">If you didn't request a password reset, you can safely ignore this email.</p>
          <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
          <p style="color: #9ca3af; font-size: 12px; text-align: center;">© ${new Date().getFullYear()} Schoolbud.</p>
        </div>
      </body>
      </html>
    `;

    await this.dispatchMail({
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: otp.subject,
      headers: this.otpMailHeaders(),
      html,
      text: `Hi ${name},\n\n${otp.verificationSentence}\n\nThis code expires in 10 minutes. Do not share it with anyone.\n\n${otp.originLine}\n`,
    });
    this.logger.log(`Password reset OTP email sent to ${email}`);
  }

  /**
   * Send "Registration Received" email to a newly self-registered school
   */
  async sendRegistrationReceivedEmail(
    email: string,
    schoolName: string,
    principalName: string,
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER');

    if (!fromEmail) {
      throw new Error('Email configuration error: No FROM address');
    }

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Registration Received</title>
      </head>
      <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
        ${this.getEmailHeaderHtml('Registration Received')}
        <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
          <h2 style="color: #1f2937; margin-top: 0;">We've Received Your Registration</h2>
          <p>Hi ${htmlEsc(principalName)},</p>
          <p>Thank you for registering <strong>${htmlEsc(schoolName)}</strong> on Schoolbud.</p>
          <p>You can start setting up your school today. We've sent a separate email with a link to set your password. While our team reviews your registration, your dashboard is open for setting up: classes, subjects, staff, students, timetables and results.</p>
          <div style="background-color: #eff6ff; border-left: 4px solid #3b82f6; padding: 15px; margin: 20px 0; border-radius: 4px;">
            <p style="margin: 0; color: #1e40af;"><strong>Open once you're verified</strong></p>
            <p style="margin: 5px 0 0; color: #1e40af;">Your public school page, admissions, Bursary and online fee payments, bulk imports and student transfers. Until then you can add up to 10 staff and 50 students. We'll email you as soon as your school is verified.</p>
          </div>
          <p style="color: #6b7280; font-size: 14px; margin-top: 30px;">
            If you have any questions in the meantime, feel free to reply to this email.
          </p>
          <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
          <p style="color: #9ca3af; font-size: 12px; text-align: center;">© ${new Date().getFullYear()} Schoolbud.<br>— Bud, your school bud</p>
        </div>
      </body>
      </html>
    `;

    await this.dispatchMail({
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: 'Welcome to Schoolbud: start setting up while we review your school',
      headers: this.getEmailHeaders(),
      html,
    });
    this.logger.log(`Registration received email sent to ${email}`);
  }

  /** One plain layout for the admissions emails families get (they have no Schoolbud account yet). */
  private async sendAdmissionsMail(to: string, subject: string, heading: string, bodyHtml: string, statusUrl?: string, schoolId?: string | null) {
    const brand = await this.emailBrand(schoolId);
    const html = `
      <!DOCTYPE html>
      <html>
      <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${htmlEsc(heading)}</title></head>
      <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
        ${this.getEmailHeaderHtml(brand.isSchool ? brand.name : 'Admissions', brand)}
        <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
          <h2 style="color: #1f2937; margin-top: 0;">${htmlEsc(heading)}</h2>
          ${bodyHtml}
          ${
            statusUrl
              ? `<p style="text-align: center; margin: 28px 0;"><a href="${statusUrl}" style="background-color: #2563eb; color: #fff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold;">Check the application</a></p>`
              : ''
          }
          <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
          ${schoolId ? this.sentThroughSchoolbudHtml() : `<p style="color: #9ca3af; font-size: 12px; text-align: center;">© ${new Date().getFullYear()} Schoolbud.</p>`}
        </div>
      </body>
      </html>
    `;
    await this.dispatchMail({ from: schoolId ? await this.formattedFromForSchool(schoolId) : this.getFormattedFrom(), replyTo: this.getReplyTo(), to, subject, headers: this.getEmailHeaders(), html });
  }

  /** The family's link to follow an application. */
  admissionStatusUrl(token: string) {
    return `${this.getFrontendUrl()}/admission/status/${token}`;
  }

  async sendApplicationReceivedEmail(email: string, applicantName: string, schoolName: string, statusToken: string, schoolId?: string): Promise<void> {
    const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await this.sendAdmissionsMail(
      email,
      `Application received: ${schoolName}`,
      `We've received ${esc(applicantName)}'s application`,
      `<p><strong>${esc(schoolName)}</strong> has your application and will review it soon. You'll get an email when they decide.</p>
       <p>You can check where it stands at any time with the button below. Keep this email: the link is private to you.</p>`,
      this.admissionStatusUrl(statusToken),
      schoolId,
    );
  }

  async sendAdmissionAcceptedEmail(
    email: string,
    applicantName: string,
    schoolName: string,
    details: { classLabel: string; publicId: string; statusToken?: string | null; studentHasEmail: boolean },
    schoolId?: string,
  ): Promise<void> {
    const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await this.sendAdmissionsMail(
      email,
      `Admitted to ${schoolName}`,
      `${esc(applicantName)} has been admitted`,
      `<p>Good news: <strong>${esc(schoolName)}</strong> has admitted ${esc(applicantName)} into <strong>${esc(details.classLabel)}</strong>.</p>
       <div style="background-color: #eff6ff; border-left: 4px solid #3b82f6; padding: 12px 16px; margin: 20px 0; border-radius: 4px;">
         <p style="margin: 0; color: #1e40af; font-size: 14px;">Schoolbud ID (used to sign in)</p>
         <p style="margin: 6px 0 0; font-size: 18px; font-weight: bold; color: #1e3a8a; letter-spacing: 1px;">${esc(details.publicId)}</p>
       </div>
       <p>${
         details.studentHasEmail
           ? 'A separate email has gone to the student with a link to set their password.'
           : 'Ask the school for the first-time password, or for help signing in with this ID.'
       }</p>`,
      details.statusToken ? this.admissionStatusUrl(details.statusToken) : undefined,
      schoolId,
    );
  }

  /** Tell an applicant (and their parent) that the school declined the application, with the school's reason. */
  async sendAdmissionDeclinedEmail(email: string, applicantName: string, schoolName: string, reason: string, statusToken?: string | null, schoolId?: string): Promise<void> {
    const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await this.sendAdmissionsMail(
      email,
      `Your application to ${schoolName}`,
      `About ${esc(applicantName)}'s application`,
      `<p>Thank you for applying to <strong>${esc(schoolName)}</strong>. After review, the school is not able to offer a place this time.</p>
       <div style="background-color: #fff; border-left: 4px solid #94a3b8; padding: 12px 16px; margin: 20px 0; border-radius: 4px; color: #374151;">${esc(reason)}</div>
       <p>If you have questions, please contact the school directly.</p>`,
      statusToken ? this.admissionStatusUrl(statusToken) : undefined,
      schoolId,
    );
  }

  /**
   * A step in an application (screening invite, offer, a reply to the family), with the school's
   * branding and a link to the family's status page. bodyHtml must already be escaped.
   */
  async sendAdmissionUpdateEmail(to: string, subject: string, heading: string, bodyHtml: string, statusToken?: string | null, schoolId?: string): Promise<void> {
    await this.sendAdmissionsMail(to, subject, heading, bodyHtml, statusToken ? this.admissionStatusUrl(statusToken) : undefined, schoolId);
  }

  /**
   * Tell the owner their school is verified and every review lock has lifted.
   */
  async sendSchoolVerifiedEmail(email: string, schoolName: string, principalName: string): Promise<void> {
    const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const url = `${this.getFrontendUrl()}/dashboard/school/overview`;
    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Your school is verified</title>
      </head>
      <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
        ${this.getEmailHeaderHtml('School verified')}
        <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
          <h2 style="color: #1f2937; margin-top: 0;">${esc(schoolName)} is verified</h2>
          <p>Hi ${esc(principalName)},</p>
          <p>Our review is done and everything on Schoolbud is now open for your school:</p>
          <ul style="padding-left: 20px; color: #374151;">
            <li>Your public school page and admissions</li>
            <li>Bursary and online fee payments</li>
            <li>Bulk imports and student transfers</li>
            <li>No limit on staff and students beyond your plan's</li>
          </ul>
          <p style="text-align: center; margin: 30px 0;">
            <a href="${url}" style="background-color: #2563eb; color: #fff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold;">Open your dashboard</a>
          </p>
          <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
          <p style="color: #9ca3af; font-size: 12px; text-align: center;">© ${new Date().getFullYear()} Schoolbud.<br>— Bud, your school bud</p>
        </div>
      </body>
      </html>
    `;
    await this.dispatchMail({
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: `${schoolName} is verified on Schoolbud`,
      headers: this.getEmailHeaders(),
      html,
    });
    this.logger.log(`School verified email sent to ${email}`);
  }

  /**
   * Notify the principal when a pending school registration has been rejected by super admin.
   */
  async sendSchoolRejectedEmail(
    email: string,
    schoolName: string,
    principalName: string,
    reason: string,
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER');

    if (!fromEmail) {
      throw new Error('Email configuration error: No FROM address');
    }

    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const escapedPrincipal = esc(principalName);
    const escapedSchool = esc(schoolName);
    const escapedReason = esc(reason).replace(/\n/g, '<br>');

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Registration Not Approved</title>
      </head>
      <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
        ${this.getEmailHeaderHtml('Registration Update')}
        <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
          <h2 style="color: #1f2937; margin-top: 0;">Your School Registration Was Not Approved</h2>
          <p>Hi ${escapedPrincipal},</p>
          <p>After review, we are unable to approve the registration for <strong>${escapedSchool}</strong> on Schoolbud at this time.</p>
          <div style="background-color: #fee2e2; border-left: 4px solid #ef4444; padding: 15px; margin: 20px 0; border-radius: 4px;">
            <p style="margin: 0; color: #991b1b; font-weight: bold;">Reason provided by our team:</p>
            <p style="margin: 10px 0 0; color: #7f1d1d;">${escapedReason}</p>
          </div>
          <p style="color: #6b7280; font-size: 14px;">
            If you believe this was a mistake or you would like to discuss next steps, please reply to this email or contact support.
          </p>
          <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
          <p style="color: #9ca3af; font-size: 12px; text-align: center;">© ${new Date().getFullYear()} Schoolbud.<br>— Bud, your school bud</p>
        </div>
      </body>
      </html>
    `;

    await this.dispatchMail({
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: `Your Schoolbud registration for ${schoolName} was not approved`,
      headers: this.getEmailHeaders(),
      html,
    });
    this.logger.log(`School rejection email sent to ${email} for school: ${schoolName}`);
  }

  /**
   * Notify super admin about a new school registration
   */
  async sendNewRegistrationNotificationEmail(
    adminEmail: string,
    adminName: string,
    schoolName: string,
    principalEmail: string,
    principalName: string,
    schoolId?: string,
    registrantRole = 'Registered by',
  ): Promise<void> {
    const fromEmail =
      this.configService.get<string>('MAIL_FROM') ||
      this.configService.get<string>('SMTP_FROM') ||
      this.configService.get<string>('MAIL_USER');

    if (!fromEmail) return; // Silent return if not configured

    const frontendUrl = this.getFrontendUrl();
    
    // Create direct school detail URL if school ID is available
    const reviewUrl = schoolId 
      ? `${frontendUrl}/dashboard/super-admin/schools/${schoolId}`
      : `${frontendUrl}/dashboard/super-admin/schools?tab=pending`;

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>New School Registration</title>
      </head>
      <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
        ${this.getEmailHeaderHtml('New Registration')}
        <div style="background-color: #f9fafb; padding: 30px; border-radius: 0 0 8px 8px;">
          <h2 style="color: #1f2937; margin-top: 0;">New school registration</h2>
          <p>Hi ${htmlEsc(adminName)},</p>
          <p>A new school has registered on the platform and is pending verification.</p>
          <table style="width: 100%; border-collapse: collapse; margin: 20px 0; border: 1px solid #e5e7eb;">
            <tr style="border-bottom: 1px solid #e5e7eb;">
              <td style="padding: 10px; font-weight: bold; background-color: #f3f4f6; width: 30%;">School:</td>
              <td style="padding: 10px; background-color: #fff;">${htmlEsc(schoolName)}</td>
            </tr>
            <tr style="border-bottom: 1px solid #e5e7eb;">
              <td style="padding: 10px; font-weight: bold; background-color: #f3f4f6;">Registered by:</td>
              <td style="padding: 10px; background-color: #fff;">${htmlEsc(principalName)} · ${htmlEsc(registrantRole)}</td>
            </tr>
            <tr>
              <td style="padding: 10px; font-weight: bold; background-color: #f3f4f6;">Email:</td>
              <td style="padding: 10px; background-color: #fff;">${htmlEsc(principalEmail)}</td>
            </tr>
          </table>
          <div style="text-align: center; margin: 30px 0;">
            <a href="${reviewUrl}" style="background-color: #10b981; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold;">Review the school</a>
          </div>
          <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">
          <p style="font-size: 14px; color: #6b7280; margin-bottom: 0;">
            ${schoolId 
              ? `Direct access to school details enabled. Open "Review the school" to check its details and verify it.`
              : `Please review the pending applications in your dashboard to verify this school.`
            }
          </p>
        </div>
        <div style="background-color: #f9fafb; padding: 20px; text-align: center; border-radius: 0 0 8px 8px; border-top: 2px solid #e5e7eb;">
          <p style="color: #6b7280; font-size: 12px; margin: 0;">© ${new Date().getFullYear()} Schoolbud. All rights reserved.<br><span style="color: #9ca3af;">— Bud, your school bud</span></p>
        </div>
      </body>
      </html>
    `;

    await this.dispatchMail({
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: adminEmail,
      subject: `New school registration: ${schoolName}`,
      headers: this.getEmailHeaders(),
      html,
    });
    this.logger.log(`New registration notification sent to ${adminEmail} for school: ${schoolName} (${schoolId || 'no ID'})`);
  }

  async sendSchoolLifecycleEmail(
    email: string,
    schoolName: string,
    kind: 'scheduled' | 'cancelled' | 'deactivated' | 'reactivated',
    reason?: string,
    deactivatesAt?: Date,
  ): Promise<void> {
    const copy = {
      scheduled: {
        subject: `${schoolName} is scheduled to close`,
        title: 'School close scheduled',
        body: `A close has been scheduled for <strong>${htmlEsc(schoolName)}</strong>. The school stays fully available until ${deactivatesAt ? deactivatesAt.toUTCString() : 'the scheduled date'} (7 days). You can cancel the close from settings before then.`,
      },
      cancelled: {
        subject: `${schoolName} close was cancelled`,
        title: 'School close cancelled',
        body: `The scheduled close for <strong>${htmlEsc(schoolName)}</strong> was cancelled. The school remains active.`,
      },
      deactivated: {
        subject: `${schoolName} has been deactivated`,
        title: 'School deactivated',
        body: `<strong>${htmlEsc(schoolName)}</strong> is now deactivated. Student records are kept. Teachers have read-only access. Students can transfer to another school with a transfer code. An authorised admin can reactivate from sign-in.`,
      },
      reactivated: {
        subject: `${schoolName} has been reactivated`,
        title: 'School reactivated',
        body: `<strong>${htmlEsc(schoolName)}</strong> is active again. Students who already transferred stay at their new school.`,
      },
    }[kind];

    const reasonHtml = reason
      ? `<p><strong>Reason:</strong> ${htmlEsc(reason)}</p>`
      : '';

    await this.dispatchMail({
      from: this.getFormattedFrom(),
      replyTo: this.getReplyTo(),
      to: email,
      subject: copy.subject,
      headers: this.getEmailHeaders(),
      html: `
        <!DOCTYPE html><html><body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          ${this.getEmailHeaderHtml(copy.title)}
          <div style="background:#f9fafb;padding:24px;border-radius:0 0 8px 8px;">
            <p>${copy.body}</p>
            ${reasonHtml}
            <p style="color:#9ca3af;font-size:12px;text-align:center;">© ${new Date().getFullYear()} Schoolbud</p>
          </div>
        </body></html>
      `,
    });
  }
}
