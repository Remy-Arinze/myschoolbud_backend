/** The standard offer letter and how its {{placeholders}} are filled. No imports: school settings reads it too. */

export const DEFAULT_OFFER_LETTER = `Dear {{parentName}},

We are pleased to offer {{studentName}} a place in {{className}} at {{schoolName}} for the {{session}} session.

To take up this offer, please accept it from your application page by {{expiryDate}}. After that date the place may be offered to another child.

Once you accept, the school will complete {{studentFirstName}}'s enrolment and send their sign-in details.

We look forward to welcoming {{studentFirstName}}.

Yours faithfully,
{{schoolName}}`;

export const LETTER_FIELDS = ['parentName', 'studentName', 'studentFirstName', 'className', 'schoolName', 'session', 'expiryDate'] as const;

export const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const day = (d: Date) => d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });
export const dayTime = (d: Date) =>
  `${day(d)}, ${d.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Africa/Lagos' })}`;

export function renderLetter(template: string, values: Record<string, string>) {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key: string) => (key in values ? values[key] : m));
}
