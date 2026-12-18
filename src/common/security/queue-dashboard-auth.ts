import type { NextFunction, Request, Response } from 'express';
import { timingSafeEqual } from 'crypto';

/**
 * Guards the job-queue dashboard (/admin/queues). It shows job data (names, emails, AI prompts)
 * and can retry or delete jobs, so it is closed unless set up:
 * - QUEUE_DASHBOARD_USER and QUEUE_DASHBOARD_PASSWORD must be set (browser sign-in box);
 * - in production QUEUE_DASHBOARD_ENABLED=true is needed as well.
 * Anything else answers 404, as if the page did not exist.
 */
function same(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function queueDashboardAuth(req: Request, res: Response, next: NextFunction) {
  const user = process.env.QUEUE_DASHBOARD_USER;
  const pass = process.env.QUEUE_DASHBOARD_PASSWORD;
  const isProd = process.env.NODE_ENV === 'production';
  const enabled = !!user && !!pass && (!isProd || process.env.QUEUE_DASHBOARD_ENABLED === 'true');
  if (!enabled) {
    res.status(404).json({ statusCode: 404, message: 'Not Found' });
    return;
  }
  const header = req.headers.authorization || '';
  const [scheme, encoded] = header.split(' ');
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    if (i > 0 && same(decoded.slice(0, i), user!) && same(decoded.slice(i + 1), pass!)) {
      next();
      return;
    }
  }
  res.setHeader('WWW-Authenticate', 'Basic realm="Schoolbud queues", charset="UTF-8"');
  res.status(401).json({ statusCode: 401, message: 'Unauthorized' });
}
