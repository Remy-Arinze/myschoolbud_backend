import { Test, TestingModule } from '@nestjs/testing';
import { authCache } from './auth-cache';
import { JwtService } from '@nestjs/jwt';
import {
  UnauthorizedException,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { PrismaService } from '../database/prisma.service';
import { EmailService } from '../email/email.service';
import { OtpService } from './otp.service';
import { CloudinaryService } from '../storage/cloudinary/cloudinary.service';
import { PasswordOtpService } from './password-otp.service';
import { MetricsService } from '../common/metrics/metrics.service';
import { SchoolSettingsService } from '../school-settings/school-settings.service';
import { PortalsService } from '../portals/portals.service';
import { TestUtils } from '../common/test/test-utils';

jest.mock('bcryptjs', () => ({
  compare: jest.fn(),
  hash: jest.fn(),
}));

import * as bcrypt from 'bcryptjs';

describe('AuthService', () => {
  let service: AuthService;
  let prisma: jest.Mocked<PrismaService>;
  let jwtService: jest.Mocked<JwtService>;
  let emailService: jest.Mocked<EmailService>;
  let otpService: jest.Mocked<OtpService>;
  let cloudinaryService: jest.Mocked<CloudinaryService>;
  let passwordOtpService: { create: jest.Mock };

  beforeEach(async () => {
    authCache.clear();
    jest.clearAllMocks();
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);
    (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-password');

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        {
          provide: PrismaService,
          useValue: TestUtils.createMockPrismaService(),
        },
        {
          provide: JwtService,
          useValue: TestUtils.createMockJwtService(),
        },
        {
          provide: EmailService,
          useValue: TestUtils.createMockEmailService(),
        },
        {
          provide: OtpService,
          useValue: {
            createLoginSession: jest.fn(),
            verifyOtp: jest.fn(),
          },
        },
        {
          provide: CloudinaryService,
          useValue: TestUtils.createMockCloudinaryService(),
        },
        {
          provide: PasswordOtpService,
          useValue: {
            create: jest.fn().mockResolvedValue({ otpCode: '123456' }),
            verifyChangePassword: jest.fn(),
            verifyResetPassword: jest.fn(),
          },
        },
        {
          provide: MetricsService,
          useValue: {
            authFailedAttemptsTotal: { inc: jest.fn() },
            authLoginAttemptsTotal: { inc: jest.fn() },
            authTokenRefreshTotal: { inc: jest.fn() },
          },
        },
        {
          provide: SchoolSettingsService,
          useValue: {
            getSecurityPolicy: jest.fn().mockResolvedValue({
              passwordMinLength: 8,
              passwordRequireSpecialChar: true,
            }),
          },
        },
        {
          provide: PortalsService,
          useValue: {
            ensureSlug: jest.fn().mockResolvedValue('test-school'),
            getSchoolFrontendUrl: jest.fn().mockResolvedValue('http://test-school.localhost:3000'),
            createTransferCode: jest.fn().mockResolvedValue('transfer-code'),
            consumeTransferCode: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    prisma = module.get(PrismaService);
    jwtService = module.get(JwtService);
    emailService = module.get(EmailService);
    otpService = module.get(OtpService);
    cloudinaryService = module.get(CloudinaryService);
    passwordOtpService = module.get(PasswordOtpService);

    // Refresh tokens are one-use rows: a live one by default
    (prisma as any).refreshSession = {
      create: jest.fn().mockResolvedValue({ id: 'rs-new', family: 'fam-1' }),
      findUnique: jest.fn().mockResolvedValue({
        userId: 'user-id', family: 'fam-1', revokedAt: null, replacedById: null, expiresAt: new Date(Date.now() + 60_000),
      }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    };
    (jwtService as any).decode = jest.fn().mockReturnValue({ jti: 'rs-new' });
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('login', () => {
    const mockLoginDto = {
      emailOrPublicId: 'test@example.com',
      password: 'password123',
    };

    it('should successfully initiate login and request OTP', async () => {
      const mockUser = TestUtils.createMockUser();
      const mockSessionId = 'session-123';
      const mockOtp = '123456';

      (prisma.user.findFirst as jest.Mock).mockResolvedValue(mockUser as any);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      otpService.createLoginSession = jest.fn().mockResolvedValue(mockSessionId);

      const result = await service.login(mockLoginDto);

      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: { email: mockLoginDto.emailOrPublicId },
        include: expect.any(Object),
      });
      expect(otpService.createLoginSession).toHaveBeenCalled();
      expect(result).toHaveProperty('sessionId', mockSessionId);
      expect(result).toHaveProperty('requiresOtp', true);
    });

    it('should throw UnauthorizedException for invalid credentials', async () => {
      (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.login(mockLoginDto)).rejects.toThrow(UnauthorizedException);
    });

    it('should throw UnauthorizedException for incorrect password', async () => {
      const mockUser = TestUtils.createMockUser();
      (prisma.user.findFirst as jest.Mock).mockResolvedValue(mockUser as any);
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(service.login(mockLoginDto)).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('verifyLoginOtp', () => {
    const mockVerifyOtpDto = {
      sessionId: 'session-123',
      code: '123456',
    };

    it('should successfully verify OTP and return tokens', async () => {
      const mockUser = TestUtils.createMockUser();
      const mockTokens = {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
      };

      otpService.verifyOtp = jest.fn().mockResolvedValue(mockUser.id);
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(mockUser as any);
      (prisma.user.update as jest.Mock).mockResolvedValue(mockUser as any);
      jwtService.sign.mockReturnValueOnce(mockTokens.accessToken);
      jwtService.sign.mockReturnValueOnce(mockTokens.refreshToken);

      const result = await service.verifyLoginOtp(mockVerifyOtpDto);

      expect(otpService.verifyOtp).toHaveBeenCalledWith(
        mockVerifyOtpDto.sessionId,
        mockVerifyOtpDto.code
      );
      expect(result).toHaveProperty('accessToken');
      expect(result).toHaveProperty('refreshToken');
      expect(result).toHaveProperty('user');
    });

    it('should throw UnauthorizedException for invalid OTP', async () => {
      otpService.verifyOtp = jest.fn().mockRejectedValue(new UnauthorizedException('Invalid OTP'));

      await expect(service.verifyLoginOtp(mockVerifyOtpDto)).rejects.toThrow(
        UnauthorizedException
      );
    });
  });

  describe('refreshToken', () => {
    const mockRefreshToken = 'valid-refresh-token';

    it('should successfully refresh access token', async () => {
      const mockUser = TestUtils.createMockUser();
      const mockPayload = {
        sub: mockUser.id,
        role: mockUser.role,
        typ: 'refresh',
        jti: 'rs-old',
        fam: 'fam-1',
      };
      (prisma as any).refreshSession.findUnique.mockResolvedValue({
        userId: mockUser.id, family: 'fam-1', revokedAt: null, replacedById: null, expiresAt: new Date(Date.now() + 60_000),
      });
      const mockNewTokens = {
        accessToken: 'new-access-token',
        refreshToken: 'new-refresh-token',
      };

      jwtService.verify.mockReturnValue(mockPayload as any);
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(mockUser as any);
      jwtService.sign.mockReturnValueOnce(mockNewTokens.accessToken);
      jwtService.sign.mockReturnValueOnce(mockNewTokens.refreshToken);

      const result = await service.refreshToken(mockRefreshToken);

      expect(jwtService.verify).toHaveBeenCalledWith(mockRefreshToken);
      expect(result).toHaveProperty('accessToken', mockNewTokens.accessToken);
      expect(result).toHaveProperty('refreshToken', mockNewTokens.refreshToken);
      // The token it was given is retired, pointing at its successor
      expect((prisma as any).refreshSession.update).toHaveBeenCalledWith({
        where: { id: 'rs-old' },
        data: expect.objectContaining({ replacedById: 'rs-new' }),
      });
    });

    describe('one-use, typed refresh tokens (QA-050)', () => {
      const live = (u: any, extra: any = {}) => ({
        userId: u.id, family: 'fam-1', revokedAt: null, replacedById: null, expiresAt: new Date(Date.now() + 60_000), ...extra,
      });

      it('refuses an access token in place of a refresh token', async () => {
        const u = TestUtils.createMockUser();
        jwtService.verify.mockReturnValue({ sub: u.id, role: u.role, typ: 'access' } as any);
        await expect(service.refreshToken('t')).rejects.toBeInstanceOf(UnauthorizedException);
        expect((prisma as any).refreshSession.findUnique).not.toHaveBeenCalled();
      });

      it('refuses an untyped (older) token', async () => {
        const u = TestUtils.createMockUser();
        jwtService.verify.mockReturnValue({ sub: u.id, role: u.role } as any);
        await expect(service.refreshToken('t')).rejects.toBeInstanceOf(UnauthorizedException);
      });

      it('a retired token used again ends the whole sign-in', async () => {
        const u = TestUtils.createMockUser();
        jwtService.verify.mockReturnValue({ sub: u.id, role: u.role, typ: 'refresh', jti: 'rs-old', fam: 'fam-1' } as any);
        (prisma.user.findUnique as jest.Mock).mockResolvedValue(u as any);
        (prisma as any).refreshSession.findUnique.mockResolvedValue(
          live(u, { revokedAt: new Date(Date.now() - 5 * 60_000), replacedById: 'rs-next' }),
        );
        await expect(service.refreshToken('t')).rejects.toBeInstanceOf(UnauthorizedException);
        expect((prisma as any).refreshSession.updateMany).toHaveBeenCalledWith({
          where: { family: 'fam-1', revokedAt: null },
          data: { revokedAt: expect.any(Date) },
        });
      });

      it('lets two tabs refresh together within the grace', async () => {
        const u = { ...TestUtils.createMockUser(), accountStatus: 'ACTIVE' };
        jwtService.verify.mockReturnValue({ sub: u.id, role: u.role, typ: 'refresh', jti: 'rs-old', fam: 'fam-1' } as any);
        (prisma.user.findUnique as jest.Mock).mockResolvedValue(u as any);
        (prisma as any).refreshSession.findUnique.mockResolvedValue(
          live(u, { revokedAt: new Date(Date.now() - 2_000), replacedById: 'rs-next' }),
        );
        jwtService.sign.mockReturnValue('t');
        await expect(service.refreshToken('t')).resolves.toHaveProperty('accessToken');
        expect((prisma as any).refreshSession.updateMany).not.toHaveBeenCalled();
      });

      it('refuses a token whose row belongs to someone else or is gone', async () => {
        const u = TestUtils.createMockUser();
        jwtService.verify.mockReturnValue({ sub: u.id, role: u.role, typ: 'refresh', jti: 'rs-old', fam: 'fam-1' } as any);
        (prisma as any).refreshSession.findUnique.mockResolvedValue(null);
        await expect(service.refreshToken('t')).rejects.toBeInstanceOf(UnauthorizedException);
      });

      it('issues tokens that say what they are', async () => {
        const u = { ...TestUtils.createMockUser(), accountStatus: 'ACTIVE' };
        jwtService.verify.mockReturnValue({ sub: u.id, role: u.role, typ: 'refresh', jti: 'rs-old', fam: 'fam-1' } as any);
        (prisma.user.findUnique as jest.Mock).mockResolvedValue(u as any);
        (prisma as any).refreshSession.findUnique.mockResolvedValue(live(u));
        jwtService.sign.mockReturnValue('t');
        await service.refreshToken('t');
        const [access, refresh] = (jwtService.sign as jest.Mock).mock.calls;
        expect(access[0]).toMatchObject({ typ: 'access' });
        expect(access[0]).not.toHaveProperty('jti');
        expect(refresh[0]).toMatchObject({ typ: 'refresh', jti: 'rs-new', fam: 'fam-1' });
      });
    });

    describe('a student who changed school', () => {
      const student = () => ({ ...TestUtils.createMockUser(), role: 'STUDENT', accountStatus: 'ACTIVE' });
      const signedPayload = () => (jwtService.sign as jest.Mock).mock.calls[0][0];

      it('moves the new token to the school they are enrolled at now', async () => {
        const u = student();
        jwtService.verify.mockReturnValue({ sub: u.id, role: 'STUDENT', schoolId: 'old-school', publicId: 'P1', profileId: 'S1', typ: 'refresh', jti: 'rs-old', fam: 'fam-1' } as any);
        (prisma.user.findUnique as jest.Mock).mockResolvedValue(u as any);
        (prisma as any).refreshSession.findUnique.mockResolvedValue({
          userId: u.id, family: 'fam-1', revokedAt: null, replacedById: null, expiresAt: new Date(Date.now() + 60_000),
        });
        (prisma.enrollment.findFirst as jest.Mock).mockResolvedValue({ schoolId: 'new-school' });
        jwtService.sign.mockReturnValue('t');

        await service.refreshToken(mockRefreshToken);

        expect(prisma.enrollment.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { isActive: true, student: { userId: u.id } } }));
        expect(signedPayload()).toMatchObject({ schoolId: 'new-school', publicId: 'P1', profileId: 'S1' });
      });

      it('drops the school when they study nowhere now, so only their own records open', async () => {
        const u = student();
        jwtService.verify.mockReturnValue({ sub: u.id, role: 'STUDENT', schoolId: 'old-school', typ: 'refresh', jti: 'rs-old', fam: 'fam-1' } as any);
        (prisma.user.findUnique as jest.Mock).mockResolvedValue(u as any);
        (prisma as any).refreshSession.findUnique.mockResolvedValue({
          userId: u.id, family: 'fam-1', revokedAt: null, replacedById: null, expiresAt: new Date(Date.now() + 60_000),
        });
        (prisma.enrollment.findFirst as jest.Mock).mockResolvedValue(null);
        jwtService.sign.mockReturnValue('t');

        await service.refreshToken(mockRefreshToken);

        expect(signedPayload()).not.toHaveProperty('schoolId');
      });

      it('keeps the school for a student still enrolled there, and for staff', async () => {
        const u = student();
        jwtService.verify.mockReturnValue({ sub: u.id, role: 'STUDENT', schoolId: 'same', typ: 'refresh', jti: 'rs-old', fam: 'fam-1' } as any);
        (prisma.user.findUnique as jest.Mock).mockResolvedValue(u as any);
        (prisma as any).refreshSession.findUnique.mockResolvedValue({
          userId: u.id, family: 'fam-1', revokedAt: null, replacedById: null, expiresAt: new Date(Date.now() + 60_000),
        });
        (prisma.enrollment.findFirst as jest.Mock).mockResolvedValue({ schoolId: 'same' });
        jwtService.sign.mockReturnValue('t');
        await service.refreshToken(mockRefreshToken);
        expect(signedPayload()).toMatchObject({ schoolId: 'same' });

        (jwtService.sign as jest.Mock).mockClear();
        (prisma.enrollment.findFirst as jest.Mock).mockClear();
        authCache.clear();
        const teacher = { ...TestUtils.createMockUser(), role: 'TEACHER', accountStatus: 'ACTIVE' };
        jwtService.verify.mockReturnValue({ sub: teacher.id, role: 'TEACHER', schoolId: 'school-t', typ: 'refresh', jti: 'rs-old', fam: 'fam-1' } as any);
        (prisma as any).refreshSession.findUnique.mockResolvedValue({
          userId: teacher.id, family: 'fam-1', revokedAt: null, replacedById: null, expiresAt: new Date(Date.now() + 60_000),
        });
        (prisma.user.findUnique as jest.Mock).mockResolvedValue(teacher as any);
        await service.refreshToken(mockRefreshToken);
        expect(signedPayload()).toMatchObject({ schoolId: 'school-t' });
        expect(prisma.enrollment.findFirst).not.toHaveBeenCalled();
      });
    });

    describe('signing in through a school portal, as a student', () => {
      const hint = (enrollments: Array<{ schoolId: string; isActive?: boolean }>, portal: string) =>
        (service as any).applyPortalSchoolHint(
          { role: 'STUDENT', studentProfile: { publicId: 'P1', enrollments } },
          { currentSchoolId: null, currentPublicId: null, currentProfileId: 'S1' },
          portal,
        );

      it('opens the school they study at now, even through a past school portal', () => {
        expect(hint([{ schoolId: 'new', isActive: true }, { schoolId: 'old', isActive: false }], 'old').currentSchoolId).toBe('new');
      });

      it('opens the portal school when that is where they study', () => {
        expect(hint([{ schoolId: 'here', isActive: true }], 'here').currentSchoolId).toBe('here');
      });

      it('signs in with no school when they study nowhere now', () => {
        expect(hint([{ schoolId: 'old', isActive: false }], 'old').currentSchoolId).toBeNull();
      });
    });

    it('should throw UnauthorizedException for invalid refresh token', async () => {
      jwtService.verify.mockImplementation(() => {
        throw new Error('Invalid token');
      });

      await expect(service.refreshToken(mockRefreshToken)).rejects.toThrow(
        UnauthorizedException
      );
    });

    it('should throw UnauthorizedException if user not found', async () => {
      const mockPayload = { sub: 'user-id', role: 'SCHOOL_ADMIN' };
      jwtService.verify.mockReturnValue(mockPayload as any);
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);

      await expect(service.refreshToken(mockRefreshToken)).rejects.toThrow(
        UnauthorizedException
      );
    });
  });

  describe('requestPasswordReset', () => {
    const mockRequestDto = { email: 'test@example.com' };

    it('should successfully request password reset', async () => {
      const mockUser = TestUtils.createMockUser();
      const mockToken = 'reset-token-123';

      (prisma.user.findFirst as jest.Mock).mockResolvedValue(mockUser as any);
      (prisma.passwordResetToken.create as jest.Mock).mockResolvedValue({
        id: 'token-id',
        token: mockToken,
        userId: mockUser.id,
        expiresAt: new Date(),
      } as any);
      emailService.sendPasswordResetOtpEmail.mockResolvedValue(undefined);

      await service.requestPasswordReset(mockRequestDto);

      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: { email: mockRequestDto.email },
        include: expect.any(Object),
      });
      expect(passwordOtpService.create).toHaveBeenCalled();
      expect(emailService.sendPasswordResetOtpEmail).toHaveBeenCalled();
    });

    it('should not reveal if user does not exist', async () => {
      (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);

      await service.requestPasswordReset(mockRequestDto);

      expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
      expect(passwordOtpService.create).not.toHaveBeenCalled();
      expect(emailService.sendPasswordResetOtpEmail).not.toHaveBeenCalled();
    });
  });

  describe('resetPassword', () => {
    const mockResetDto = {
      token: 'valid-token',
      newPassword: 'newPassword123',
    };

    it('should successfully reset password', async () => {
      const mockUser = TestUtils.createMockUser();
      const mockTokenRecord = {
        id: 'token-id',
        token: mockResetDto.token,
        userId: mockUser.id,
        expiresAt: new Date(Date.now() + 3600000), // 1 hour from now
        usedAt: null,
        user: mockUser,
      };

      (prisma.passwordResetToken.findFirst as jest.Mock).mockResolvedValue(mockTokenRecord as any);
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(mockUser as any);
      (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-password');
      (prisma.$transaction as jest.Mock).mockImplementation(async (cb: (tx: any) => Promise<void>) => {
        const mockTx = {
          user: { update: jest.fn().mockResolvedValue(mockUser) },
          passwordResetToken: { update: jest.fn().mockResolvedValue(mockTokenRecord) },
        };
        return cb(mockTx as any);
      });

      await service.resetPassword(mockResetDto);

      expect(prisma.passwordResetToken.findFirst).toHaveBeenCalled();
      expect(prisma.$transaction).toHaveBeenCalled();
    });

    it('should throw BadRequestException for invalid token', async () => {
      (prisma.passwordResetToken.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.resetPassword(mockResetDto)).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException for expired token', async () => {
      const mockTokenRecord = {
        id: 'token-id',
        token: mockResetDto.token,
        userId: 'user-id',
        expiresAt: new Date(Date.now() - 3600000), // 1 hour ago
        usedAt: null,
      };

      (prisma.passwordResetToken.findFirst as jest.Mock).mockResolvedValue({
        ...mockTokenRecord,
        user: { id: 'user-id', email: 'test@example.com' },
      } as any);

      await expect(service.resetPassword(mockResetDto)).rejects.toThrow(BadRequestException);
    });
  });

  describe('changePassword', () => {
    const mockChangeDto = {
      currentPassword: 'oldPassword123',
      newPassword: 'newPassword123',
    };
    const mockUserId = 'user-1';

    it('should successfully change password', async () => {
      const mockUser = TestUtils.createMockUser({
        id: mockUserId,
        passwordHash: 'hashed-old-password',
      });

      (prisma.user.findUnique as jest.Mock).mockResolvedValue(mockUser as any);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-new-password');
      (prisma.user.update as jest.Mock).mockResolvedValue(mockUser as any);

      await service.changePassword(mockUserId, mockChangeDto);

      expect(prisma.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: mockUserId },
        })
      );
      expect(prisma.user.update).toHaveBeenCalled();
    });

    it('should throw UnauthorizedException for incorrect current password', async () => {
      const mockUser = TestUtils.createMockUser({
        id: mockUserId,
        passwordHash: 'hashed-old-password',
      });

      (prisma.user.findUnique as jest.Mock).mockResolvedValue(mockUser as any);
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(service.changePassword(mockUserId, mockChangeDto)).rejects.toThrow(
        UnauthorizedException
      );
    });

    it('should throw NotFoundException if user not found', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);

      await expect(service.changePassword(mockUserId, mockChangeDto)).rejects.toThrow(
        NotFoundException
      );
    });
  });
});
