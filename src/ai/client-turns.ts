/**
 * The chat history a browser sends is not trusted. Only "user" and "assistant" turns with text are kept:
 * a client can't slip in a "system" or "tool" turn to override Lois's rules or fake a tool result.
 * Turns are capped in number and length so one request can't flood the model (or the school's AI credits).
 */
export const MAX_CLIENT_TURNS = 20;
export const MAX_TURN_CHARS = 4000;

export type ClientTurn = { role: 'user' | 'assistant'; content: string };

export function cleanClientTurns(raw: unknown): ClientTurn[] {
  if (!Array.isArray(raw)) return [];
  const turns: ClientTurn[] = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    const role = (m as { role?: unknown }).role;
    const content = (m as { content?: unknown }).content;
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') continue;
    const text = content.trim().slice(0, MAX_TURN_CHARS);
    if (text) turns.push({ role, content: text });
  }
  return turns.slice(-MAX_CLIENT_TURNS);
}

