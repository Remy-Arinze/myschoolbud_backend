import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { ResponseDto } from '../common/dto/response.dto';
import { BudService } from './bud.service';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../database/prisma.service';

@ApiTags('bud')
@Controller('bud')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.STUDENT)
@ApiBearerAuth()
export class BudController {
  constructor(
    private readonly bud: BudService,
    private readonly payments: PaymentsService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('me')
  async me(@CurrentUser() user: UserWithContext) {
    const data = await this.bud.getOrCreateProfile(user.id);
    return ResponseDto.ok(data);
  }

  @Post('rename/confirm')
  async confirmRename(@CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.bud.confirmRename(user.id));
  }

  @Post('chat/rename-hint')
  async renameHint(@CurrentUser() user: UserWithContext, @Body() body: { message: string }) {
    return ResponseDto.ok(await this.bud.maybeRenameFromChat(user.id, body.message || ''));
  }

  @Post('chat')
  async chat(@CurrentUser() user: UserWithContext, @Body() body: { message: string }) {
    return ResponseDto.ok(await this.bud.chat(user.id, body.message || ''));
  }

  @Get('messages')
  async messages(@CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.bud.getMessages(user.id));
  }

  @Delete('messages')
  async clearMessages(@CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.bud.clearMessages(user.id));
  }

  @Get('memory')
  async memory(@CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.bud.getMemory(user.id));
  }

  @Patch('memory')
  async updateMemory(@CurrentUser() user: UserWithContext, @Body() body: { enabled?: boolean; lines?: string[] }) {
    return ResponseDto.ok(await this.bud.updateMemory(user.id, body ?? {}));
  }

  @Get('today')
  async today(@CurrentUser() user: UserWithContext) {
    return ResponseDto.ok(await this.bud.getTodayReview(user.id));
  }

  @Post('cards/:cardId/rate')
  async rate(
    @CurrentUser() user: UserWithContext,
    @Param('cardId') cardId: string,
    @Body() body: { rating: number },
  ) {
    return ResponseDto.ok(await this.bud.rateCard(user.id, cardId, body.rating));
  }

  @Post('weeks/:weekId/deck')
  async deck(@CurrentUser() user: UserWithContext, @Param('weekId') weekId: string) {
    return ResponseDto.ok(await this.bud.generateDeckForWeek(user.id, weekId));
  }

  @Post('sessions')
  async session(
    @CurrentUser() user: UserWithContext,
    @Body() body: { type: 'REVIEW' | 'FLASHCARDS' | 'QUIZ' | 'TEACH_BACK' | 'CHAT'; stableKeys?: string[] },
  ) {
    return ResponseDto.ok(await this.bud.recordSession(user.id, body.type as any, body.stableKeys || []));
  }

  @Get('plans')
  async plans() {
    // The school bundle is bought by schools, never by a student
    const since = new Date(Date.now() - 30 * 86_400_000);
    const [data, typical] = await Promise.all([
      this.prisma.budPlan.findMany({ where: { isActive: true, forSchools: false, customSchoolId: null }, orderBy: { priceKobo: 'asc' } }),
      this.prisma.budUsage.aggregate({ where: { kind: 'CHAT', createdAt: { gte: since } }, _avg: { budTokens: true }, _count: { _all: true } }),
    ]);
    // "About N replies" from what replies really used lately; a cautious estimate until there's enough to go on.
    const perReply = typical._count._all >= 50 && typical._avg.budTokens ? typical._avg.budTokens : 3700;
    const about = (tokens: number | null) => (tokens && tokens > 0 ? Math.max(10, Math.round(tokens / perReply / 10) * 10) : null);
    return ResponseDto.ok(data.map((p) => ({ ...p, approxReplies: p.aiCredits < 0 ? null : about(p.aiCredits), approxWeeklyReplies: about(p.weeklyTokens) })));
  }

  @Post('subscribe')
  async subscribe(
    @CurrentUser() user: UserWithContext,
    @Body() body: { planId: string; callbackUrl?: string },
  ) {
    const student = await this.prisma.student.findUnique({
      where: { userId: user.id },
      include: {
        guardians: { include: { parent: true } },
        enrollments: { where: { isActive: true }, take: 1 },
      },
    });
    if (!student) throw new Error('Student not found');
    const guardianEmail = student.guardians.find((g) => g.isPrimary)?.parent?.email
      || student.guardians.find((g) => g.parent?.email)?.parent?.email;
    const email = user.email || guardianEmail;
    if (!email) throw new Error('A student or guardian email is required for Paystack');
    const result = await this.payments.initializeBudPayment({
      email,
      userId: user.id,
      studentId: student.id,
      planId: body.planId,
      schoolId: student.enrollments[0]?.schoolId,
      callbackUrl: body.callbackUrl,
    });
    return ResponseDto.ok(result);
  }

  /** Price and size of a Bud boost, for the plans page. */
  @Get('boost')
  async boostInfo() {
    const b = this.payments.budBoost();
    return ResponseDto.ok({ price: b.priceKobo / 100 });
  }

  @Post('boost')
  async boost(@CurrentUser() user: UserWithContext, @Body() body: { callbackUrl?: string }) {
    const student = await this.prisma.student.findUnique({
      where: { userId: user.id },
      include: { guardians: { include: { parent: true } } },
    });
    if (!student) throw new Error('Student not found');
    const email =
      user.email ||
      student.guardians.find((g) => g.isPrimary)?.parent?.email ||
      student.guardians.find((g) => g.parent?.email)?.parent?.email;
    if (!email) throw new Error('A student or guardian email is required for Paystack');
    return ResponseDto.ok(await this.payments.initializeBudBoost({ email, userId: user.id, studentId: student.id, callbackUrl: body.callbackUrl }));
  }

  @Get('payments/verify/:reference')
  async verify(@Param('reference') reference: string) {
    const verified = await this.payments.verifyBudReference(reference);
    if (!verified.success) {
      return ResponseDto.ok({ reference, status: 'FAILED' });
    }
    await this.payments.handleBudPaymentSuccess(reference, verified.data);
    return ResponseDto.ok({ reference, status: 'SUCCESS' });
  }
}
