import { Response } from 'express';
import { Logger } from '@nestjs/common';
import { LoisSource } from '../ai-lois-source';
import { SafeLinkStream } from '../lois-reply-links';

const logger = new Logger('LoisStreamSink');

export type LoisStreamSink = {
  send: (event: string, data: unknown) => void;
  remainingTokens: number;
  abortSignal?: AbortSignal;
  estimatedTokens: number;
  assistantText: string;
  addEstimated: (chars: number) => boolean;
  recordUsage: (usage: unknown) => void;
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
  toolEvents: unknown[];
  sources: LoisSource[];
};

export function createLoisStreamSink(
  res: Response | null,
  remainingTokens: number,
  abortSignal?: AbortSignal,
): LoisStreamSink {
  const links = new SafeLinkStream();
  const write = (event: string, data: unknown) => {
    if (!res || res.writableEnded) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (e) {
      logger.debug(`SSE write skipped: ${e}`);
    }
  };
  const sink: LoisStreamSink = {
    remainingTokens,
    abortSignal,
    estimatedTokens: 0,
    assistantText: '',
    usage: null,
    toolEvents: [],
    sources: [],
    send(event, data) {
      if (event === 'token' && data && typeof data === 'object' && 'token' in data) {
        // Images and links to other sites are taken out before anything is sent or saved
        const piece = links.push(String((data as { token?: unknown }).token || ''));
        if (!piece) return;
        sink.assistantText += piece;
        write(event, { ...(data as object), token: piece });
        return;
      }
      const held = links.flush();
      if (held) {
        sink.assistantText += held;
        write('token', { token: held });
      }
      write(event, data);
    },
    addEstimated(chars: number) {
      sink.estimatedTokens += Math.ceil(chars / 3.5);
      return sink.estimatedTokens <= sink.remainingTokens;
    },
    recordUsage(usage: unknown) {
      if (usage && typeof usage === 'object') {
        sink.usage = usage as LoisStreamSink['usage'];
      }
    },
  };
  return sink;
}

/** Desks may call tools (cards stay visible) but must not speak until the facing agent rewrites. */
export function withoutUserTokens(sink: LoisStreamSink): LoisStreamSink {
  return {
    ...sink,
    send(event, data) {
      if (event === 'token') return;
      sink.send(event, data);
    },
  };
}

export function dedupeSources(sources: LoisSource[]): LoisSource[] {
  const seen = new Set<string>();
  const out: LoisSource[] = [];
  for (const s of sources) {
    const key = `${s.kind}:${s.tool || s.type || ''}:${s.label}:${s.href || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out.slice(0, 8);
}
