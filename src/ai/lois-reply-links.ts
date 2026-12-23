/**
 * Lois replies can be steered by text planted in a record or document. A planted markdown image would make the
 * browser call another site with school data in the address, and a planted link could hide a phishing page behind
 * friendly words. So, before a reply leaves the server or is saved:
 * - images become their alt text;
 * - links to other sites become "label (site)"; links inside Schoolbud (starting with "/") stay.
 */
export function stripUnsafeLinks(text: string): string {
  // Spaces are tolerated inside the brackets and address: reply clean-up can insert them ("evil. example")
  return text
    .replace(/!\s*\[([^\]\n]*)\]\s*\([^)\n]*\)/g, (_m, alt: string) => alt.trim())
    .replace(/\[([^\]\n]+)\]\s*\(([^)\n]+)\)/g, (m, label: string, rawHref: string) => {
      const href = rawHref.trim().replace(/\s+"[^"]*"$/, '');
      if (/^\/(?!\/)/.test(href) || /^#/.test(href) || /^mailto:/i.test(href)) return m;
      const site = siteOf(href.replace(/\s+/g, ''));
      return site ? `${label} (${site})` : label;
    });
}

function siteOf(href: string): string {
  try {
    return new URL(href).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** An unfinished "[…" or "![…](…" at the end of streamed text: hold it back until it closes. */
const OPEN_LINK_AT_END = /!?\s*\[[^\]\n]*(?:\]\s*\([^)\n]*)?$|!\s*$/;
const HOLD_LIMIT = 600;

/** Streams text through stripUnsafeLinks without ever sending half a link. */
export class SafeLinkStream {
  private pending = '';

  /** Add a streamed piece; returns what is safe to send now. */
  push(piece: string): string {
    this.pending += piece;
    const m = OPEN_LINK_AT_END.exec(this.pending);
    let cut = this.pending.length;
    if (m && this.pending.length - m.index <= HOLD_LIMIT) cut = m.index;
    const ready = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    return ready ? stripUnsafeLinks(ready) : '';
  }

  /** Whatever is still held, cleaned. */
  flush(): string {
    const rest = this.pending;
    this.pending = '';
    return rest ? stripUnsafeLinks(rest) : '';
  }
}
