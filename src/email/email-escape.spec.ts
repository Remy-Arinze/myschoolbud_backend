import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { EmailService, htmlEsc } from './email.service';

jest.mock('nodemailer');

describe('htmlEsc', () => {
  it('turns markup typed into a name into plain text', () => {
    expect(htmlEsc('<a href="https://evil.example">Pay here</a>')).toBe('&lt;a href=&quot;https://evil.example&quot;&gt;Pay here&lt;/a&gt;');
    expect(htmlEsc("St. Mary's & Co")).toBe('St. Mary&#39;s &amp; Co');
  });
  it('handles empty values', () => {
    expect(htmlEsc(undefined)).toBe('');
    expect(htmlEsc(null)).toBe('');
    expect(htmlEsc(3)).toBe('3');
  });
});

describe('emails carry typed text as text', () => {
  const EVIL = '<a href="https://evil.example">Pay fees here</a>';
  let sendMail: jest.Mock;
  let service: EmailService;

  beforeEach(() => {
    sendMail = jest.fn().mockResolvedValue({ messageId: 'm1' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ verify: jest.fn(), sendMail });
    const cfg: Record<string, string> = { EMAIL_DRIVER: 'gmail', MAIL_HOST: 'h', MAIL_PORT: '587', MAIL_USER: 'u@x.com', MAIL_PASSWORD: 'p', FRONTEND_URL: 'http://localhost:3000' };
    service = new EmailService({ get: (k: string) => cfg[k] } as unknown as ConfigService);
  });

  it('a hostile teacher, class, subject or school name never becomes a link', async () => {
    await service.sendTeacherClassAssignmentEmail('t@x.com', EVIL, EVIL, EVIL, EVIL, false, 'SECONDARY', EVIL, '2026/2027');
    const { html, subject } = sendMail.mock.calls[0][0];
    expect(html).not.toContain('<a href="https://evil.example"');
    expect(html).toContain('&lt;a href=&quot;https://evil.example&quot;&gt;');
    expect(subject).toContain(EVIL); // subjects are plain text: shown as typed, never rendered
  });

  it('a hostile session or school name stays text in the session email', async () => {
    await service.sendSessionStartEmail('s@x.com', EVIL, 'STUDENT', EVIL, EVIL, new Date(), new Date(), EVIL);
    const { html } = sendMail.mock.calls[0][0];
    expect(html).not.toContain('<a href="https://evil.example"');
  });
});
