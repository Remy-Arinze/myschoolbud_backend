import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { AUTH_MODELS, authCache } from '../auth/auth-cache';
import { RUNTIME_POLICY_MODELS, runtimePoliciesCache } from '../school-settings/runtime-policies-cache';
import { queryAuditEnabled, recordQuery } from '../common/query-audit';

const READ_ACTIONS = new Set(['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy']);

/** The database dropped the connection or couldn't be reached (not a bad query). */
export function isConnectionError(e: unknown): boolean {
  const err = e as { code?: string; message?: string } | null;
  if (!err) return false;
  if (err.code === 'P1001' || err.code === 'P1002' || err.code === 'P1017') return true;
  const msg = err.message ?? '';
  return msg.includes("Can't reach database server") || msg.includes('Server has closed the connection');
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
import { PrismaClient } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DASHBOARD_CACHE_INVALIDATE } from '../common/redis/dashboard-cache.events';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private _extendedClient: any;

  constructor(private eventEmitter: EventEmitter2) {
    // Prisma's default 5s interactive-transaction limit is too tight when the database is a few
    // hundred ms away: a payment Paystack had already taken failed to record. Money writes must
    // finish, so allow a realistic window (calls can still override per transaction).
    super({ transactionOptions: { maxWait: 10_000, timeout: 30_000 } });
  }

  get client() {
    if (!this._extendedClient) {
      this._extendedClient = this.$extends({
        query: {
          $allModels: {
            async $allOperations({ args, query }) {
              return query(args);
            },
          },
        },
      });
    }
    return this._extendedClient;
  }

  // NOTE: To utilize the extension, we need all services to use prismaService.client instead of this directly.
  // However, simpler is to just use the existing $use (for now) but emit events from it, 
  // or use the new Prisma Client Extensions but re-assigned.
  // Actually, Middleware ($use) is easier to inject with EventEmitter without breaking inheritance.

  async onModuleInit() {
    try {
      await this.$connect();
      this.logger.log('✅ Database connected successfully');
      
      if (queryAuditEnabled) {
        // Runs in the caller's async context, so each operation is charged to its request.
        this.$use(async (params, next) => {
          const t = performance.now();
          try {
            return await next(params);
          } finally {
            recordQuery(performance.now() - t, `${params.model ?? ''}.${params.action}`);
          }
        });
      }

      // A remote database drops a connection now and then. Reads are safe to repeat, so try a
      // read again (twice, briefly apart) before failing the whole request. Writes are never
      // repeated: one might already have gone through.
      this.$use(async (params, next) => {
        if (!READ_ACTIONS.has(params.action)) return next(params);
        for (let attempt = 0; ; attempt++) {
          try {
            return await next(params);
          } catch (e) {
            if (attempt >= 2 || !isConnectionError(e)) throw e;
            this.logger.warn(`Database connection dropped on ${params.model}.${params.action}; retrying (${attempt + 1}/2)`);
            await sleep(300 * (attempt + 1));
          }
        }
      });

      // Layer 1 — Event-Driven Indexing via Middleware (covers all services)
      this.$use(async (params, next) => {
        const result = await next(params);

        // A change to who someone is or what they may do: forget cached sign-ins.
        if (AUTH_MODELS.has(params.model || '') && !READ_ACTIONS.has(params.action)) {
          authCache.clear();
        }
        // Settings the dashboard reads on every request: drop the cached copy when they change.
        if (RUNTIME_POLICY_MODELS.has(params.model || '') && !READ_ACTIONS.has(params.action)) {
          runtimePoliciesCache.clear();
        }

        const dashboardModels = new Set([
          'Enrollment',
          'Teacher',
          'Class',
          'AdmissionApplication',
          'ClassArm',
          'Student',
        ]);
        if (
          dashboardModels.has(params.model || '') &&
          ['create', 'update', 'upsert', 'delete', 'updateMany', 'deleteMany'].includes(params.action)
        ) {
          const schoolId =
            (result && typeof result === 'object' && 'schoolId' in result
              ? (result as { schoolId?: string }).schoolId
              : undefined) ||
            params.args?.data?.schoolId ||
            params.args?.where?.schoolId;
          if (typeof schoolId === 'string' && schoolId) {
            this.eventEmitter.emit(DASHBOARD_CACHE_INVALIDATE, { schoolId });
          }
        }

        return result;
      });

    } catch (error) {
      this.logger.error('❌ Failed to connect to database.');
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
