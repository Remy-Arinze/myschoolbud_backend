/** Does the person's own message ask to save the previews ("apply", "save these", "yes, go ahead")? */
export function asksToApply(message: string | null | undefined): boolean {
  const m = (message ?? '').toLowerCase();
  if (!m.trim()) return false;
  if (/\b(?:don'?t|do not|never|not yet|cancel|wait|hold on|stop)\b/.test(m)) return false;
  return /\b(?:apply|save|confirm|approve|publish|go ahead|proceed|use (?:it|them|these|this)|do it|yes|yeah|yep|ok(?:ay)?|sure)\b/.test(m);
}
