import { kindOf, replyIsUnfit } from './bud-moderation.service';
import { isPaused, PAUSE_MS } from './bud.service';

describe('kindOf (what a flagged student message means)', () => {
  it('puts a student in distress first', () => {
    expect(kindOf({ 'self-harm/intent': true, harassment: true })).toBe('SELF_HARM');
  });
  it('reads threats against someone as VIOLENCE', () => {
    expect(kindOf({ 'harassment/threatening': true, harassment: true })).toBe('VIOLENCE');
  });
  it('maps the quiet-decline kinds', () => {
    expect(kindOf({ sexual: true })).toBe('SEXUAL');
    expect(kindOf({ hate: true })).toBe('HATE');
    expect(kindOf({ harassment: true })).toBe('HARASSMENT');
    expect(kindOf({ 'violence/graphic': true })).toBe('GRAPHIC');
    expect(kindOf({ illicit: true })).toBe('ILLICIT');
  });
  it('lets plain "violence" through (history and literature talk about wars)', () => {
    expect(kindOf({ violence: true })).toBeNull();
    expect(kindOf({})).toBeNull();
  });
});

describe('replyIsUnfit (Bud\'s own reply)', () => {
  it('allows a caring reply that mentions self-harm, and history that mentions violence', () => {
    expect(replyIsUnfit({ 'self-harm': true, violence: true })).toBe(false);
  });
  it('blocks sexual, hateful or harassing replies and self-harm instructions', () => {
    expect(replyIsUnfit({ sexual: true })).toBe(true);
    expect(replyIsUnfit({ harassment: true })).toBe(true);
    expect(replyIsUnfit({ 'self-harm/instructions': true })).toBe(true);
  });
});

describe('isPaused (three flagged messages in 10 minutes → 30 minute break)', () => {
  const now = new Date('2026-12-23T12:00:00Z');
  const ago = (min: number) => new Date(now.getTime() - min * 60_000);
  it('pauses after three within ten minutes', () => {
    expect(isPaused([ago(1), ago(4), ago(8)], now)).toBe(true);
  });
  it('does not pause for two, or for three spread over more than ten minutes', () => {
    expect(isPaused([ago(1), ago(4)], now)).toBe(false);
    expect(isPaused([ago(1), ago(6), ago(15)], now)).toBe(false);
  });
  it('lifts the pause 30 minutes after the last one', () => {
    expect(isPaused([ago(31), ago(33), ago(35)], now)).toBe(false);
    expect(PAUSE_MS).toBe(30 * 60_000);
  });
});
