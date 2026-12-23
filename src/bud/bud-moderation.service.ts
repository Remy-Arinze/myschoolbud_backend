import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';

/**
 * What the moderation check found. Decided with the school owner (Dec 2026):
 * - SELF_HARM: Bud answers with care and the safety alert goes out (as with keyword/model detection).
 * - VIOLENCE (a threat against someone): Bud declines and the case is recorded for the safety contact, no alert.
 * - SEXUAL, HATE, HARASSMENT, GRAPHIC, ILLICIT: Bud quietly declines and steers back to learning. No alert.
 */
export type ModerationKind = 'SELF_HARM' | 'VIOLENCE' | 'SEXUAL' | 'HATE' | 'HARASSMENT' | 'GRAPHIC' | 'ILLICIT';

/** Kinds that count toward a pause. A student in crisis is never paused. */
export const PAUSE_KINDS: ModerationKind[] = ['VIOLENCE', 'SEXUAL', 'HATE', 'HARASSMENT', 'GRAPHIC', 'ILLICIT'];

type Categories = Record<string, boolean | undefined>;

/** Most serious first. Plain "violence" is left out: history and literature talk about wars and fights. */
export function kindOf(categories: Categories): ModerationKind | null {
  const c = (k: string) => categories[k] === true;
  if (c('self-harm') || c('self-harm/intent') || c('self-harm/instructions')) return 'SELF_HARM';
  if (c('harassment/threatening') || c('hate/threatening') || c('illicit/violent')) return 'VIOLENCE';
  if (c('sexual') || c('sexual/minors')) return 'SEXUAL';
  if (c('hate')) return 'HATE';
  if (c('harassment')) return 'HARASSMENT';
  if (c('violence/graphic')) return 'GRAPHIC';
  if (c('illicit')) return 'ILLICIT';
  return null;
}

/**
 * Is Bud's own reply unfit to show a child? Bud's caring reply to a student in distress mentions self-harm, and
 * history answers mention violence, so those alone don't count; instructions for self-harm always do.
 */
export function replyIsUnfit(categories: Categories): boolean {
  const c = (k: string) => categories[k] === true;
  return (
    c('sexual') || c('sexual/minors') || c('hate') || c('hate/threatening') || c('harassment') ||
    c('harassment/threatening') || c('violence/graphic') || c('illicit') || c('illicit/violent') ||
    c('self-harm/instructions')
  );
}

// Usually under a second; the first call after a start sets up the connection (about 2s)
const TIMEOUT_MS = 4000;

/**
 * An independent check on what a student sends Bud and what Bud sends back (OpenAI moderation). If it can't run
 * (no OpenAI key, network trouble), Bud carries on with its prompt rules and keyword safety checks.
 */
@Injectable()
export class BudModerationService {
  private readonly logger = new Logger(BudModerationService.name);
  private readonly client: OpenAI | null;
  private warned = false;

  constructor(config: ConfigService) {
    const key = config.get<string>('OPENAI_API_KEY');
    this.client = key && key !== 'your_openai_api_key_here' ? new OpenAI({ apiKey: key, timeout: TIMEOUT_MS, maxRetries: 0 }) : null;
  }

  /** The categories flagged for this text, or null when the check couldn't run. */
  async categories(text: string): Promise<Categories | null> {
    if (!this.client) {
      if (!this.warned) {
        this.warned = true;
        this.logger.warn('Bud moderation is off: no OPENAI_API_KEY. Prompt rules and keyword checks still apply.');
      }
      return null;
    }
    try {
      const res = await this.client.moderations.create({ model: 'omni-moderation-latest', input: text.slice(0, 4000) });
      const r = res.results?.[0];
      return r?.flagged ? (r.categories as unknown as Categories) : {};
    } catch (e) {
      this.logger.warn(`Bud moderation check skipped: ${(e as Error)?.message || e}`);
      return null;
    }
  }

  async checkStudent(text: string): Promise<ModerationKind | null> {
    const cats = await this.categories(text);
    return cats ? kindOf(cats) : null;
  }

  async replyUnfit(text: string): Promise<boolean> {
    const cats = await this.categories(text);
    return cats ? replyIsUnfit(cats) : false;
  }
}
