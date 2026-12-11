import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

@Injectable()
export class FinanceAuditService {
  private readonly logger = new Logger(FinanceAuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  async log(
    entry: {
      schoolId: string;
      actorUserId?: string | null;
      action: string;
      entityType: string;
      entityId: string;
      before?: unknown;
      after?: unknown;
    },
    tx?: Prisma.TransactionClient,
  ) {
    const db = tx ?? this.prisma;
    try {
      await db.financeAuditLog.create({
        data: {
          schoolId: entry.schoolId,
          actorUserId: entry.actorUserId ?? null,
          action: entry.action,
          entityType: entry.entityType,
          entityId: entry.entityId,
          before: entry.before === undefined ? undefined : (JSON.parse(JSON.stringify(entry.before)) as Prisma.InputJsonValue),
          after: entry.after === undefined ? undefined : (JSON.parse(JSON.stringify(entry.after)) as Prisma.InputJsonValue),
        },
      });
    } catch (err) {
      // Inside a transaction we must fail loudly; outside, never block the user on an audit write.
      if (tx) throw err;
      this.logger.error(`Finance audit write failed: ${(err as Error).message}`);
    }
  }
}
