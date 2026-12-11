import { AsyncLocalStorage } from 'async_hooks';
import type { NextFunction, Request, Response } from 'express';
import { Logger } from '@nestjs/common';

/**
 * Development aid: with QUERY_AUDIT=1, every request logs how many database operations it ran and
 * how long the database took, so slow flows are found by measurement. Off by default; costs
 * nothing when off.
 */
export const queryAuditEnabled = process.env.QUERY_AUDIT === '1';

type Tally = { queries: number; dbMs: number; started: number; samples: string[] };
const store = new AsyncLocalStorage<Tally>();
const logger = new Logger('QueryAudit');

export function recordQuery(durationMs: number, sql: string) {
  const t = store.getStore();
  if (!t) return;
  t.queries += 1;
  t.dbMs += durationMs;
  if (t.samples.length < 60) t.samples.push(`${Math.round(durationMs)}ms ${sql.replace(/\s+/g, ' ').slice(0, 140)}`);
}

export function queryAuditMiddleware(req: Request, res: Response, next: NextFunction) {
  const tally: Tally = { queries: 0, dbMs: 0, started: Date.now(), samples: [] };
  res.on('finish', () => {
    if (tally.queries === 0) return;
    const path = req.originalUrl.split('?')[0].replace(/[a-z0-9]{20,}/gi, ':id');
    const line = `${req.method} ${path} -> ${tally.queries} ops, db ${Math.round(tally.dbMs)}ms, total ${Date.now() - tally.started}ms`;
    const total = Date.now() - tally.started;
    if (tally.queries >= 10 || total > 1500) logger.warn(`${line}\n    ${tally.samples.slice(0, 25).join('\n    ')}`);
    else logger.log(line);
  });
  store.run(tally, () => next());
}
