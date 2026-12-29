import { Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import PDFDocument = require('pdfkit');
import { ordinal } from './result-calculator';

type Snapshot = any;

const INK = '#111827';
const MUTED = '#6b7280';
const RULE = '#e5e7eb';
const TINT = '#f3f4f6';

const fmt = (n: number | null | undefined, dp = 1) => (n == null ? '–' : Number.isInteger(n) ? String(n) : n.toFixed(dp));
/** Fixed places, so averages line up: overall 2, subject statistics 1 */
const places = (n: number | null | undefined, dp: number) => (n == null ? '–' : n.toFixed(dp));
const longDate = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '–';

/** Report cards from released snapshots: one A4 page per student, any number in one file. */
@Injectable()
export class ReportCardPdfService {
  private readonly logger = new Logger(ReportCardPdfService.name);

  async render(reports: Snapshot[]): Promise<Buffer> {
    if (!reports.length) throw new NotFoundException('No released report cards yet');
    const logo = await this.fetchLogo(reports[0]?.school?.logo);
    return new Promise<Buffer>((resolve, reject) => {
      try {
        const doc = new PDFDocument({ size: 'A4', margin: 36, info: { Title: 'Report cards', Producer: 'Schoolbud' } });
        const chunks: Buffer[] = [];
        doc.on('data', (c: Buffer) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
        reports.forEach((r, i) => {
          if (i > 0) doc.addPage();
          this.page(doc, r, logo);
        });
        doc.end();
      } catch (e) {
        reject(new InternalServerErrorException(`Could not build the report card: ${e}`));
      }
    });
  }

  private async fetchLogo(url?: string | null): Promise<Buffer | null> {
    if (!url || !/^https:\/\//.test(url)) return null;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timer);
      const type = res.headers.get('content-type') ?? '';
      if (!res.ok || !/png|jpe?g/.test(type)) return null;
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      this.logger.warn(`Report card logo skipped: ${e}`);
      return null;
    }
  }

  private page(doc: PDFKit.PDFDocument, r: Snapshot, logo: Buffer | null) {
    const L = 36;
    const W = doc.page.width - 72;
    let y = 36;

    // School header
    let textX = L;
    if (logo) {
      try {
        doc.image(logo, L, y, { fit: [52, 52] });
        textX = L + 64;
      } catch {
        /* unreadable image: carry on without it */
      }
    }
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(16).text(r.school?.name ?? '', textX, y + 2, { width: W - (textX - L) });
    const address = [r.school?.address, r.school?.city, r.school?.state].filter(Boolean).join(', ');
    const contact = [r.school?.phone, r.school?.email].filter(Boolean).join(' · ');
    doc.font('Helvetica').fontSize(8.5).fillColor(MUTED);
    if (address) doc.text(address, textX, doc.y + 2, { width: W - (textX - L) });
    if (contact) doc.text(contact, textX, doc.y + 1, { width: W - (textX - L) });
    y = Math.max(y + 56, doc.y + 8);
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(INK).text(`TERM REPORT · ${r.term?.name ?? ''} · ${r.term?.session ?? ''}`.toUpperCase(), L, y, { width: W, characterSpacing: 0.5 });
    y = doc.y + 6;
    doc.moveTo(L, y).lineTo(L + W, y).strokeColor(INK).lineWidth(1).stroke();
    y += 10;

    // Student block: two columns of label / value
    const left: [string, string][] = [
      ['Student', r.student?.name ?? ''],
      ['Student ID', r.student?.publicId ?? '–'],
      ['Class', r.className ?? ''],
    ];
    const right: [string, string][] = [
      ['Average', r.average == null ? '–' : `${places(r.average, 2)}%`],
    ];
    // Days in school (present or late) out of the days the class register was taken
    if (r.attendance?.marked > 0) right.push(['Attendance', `${r.attendance.present} of ${r.attendance.marked} days`]);
    if (r.showPositions && r.position) right.push(['Position', `${ordinal(r.position, r.positionShared)} of ${r.classSize}`]);
    const rows = Math.max(left.length, right.length);
    for (let i = 0; i < rows; i++) {
      const ly = y + i * 15;
      const a = left.at(i);
      const b = right.at(i);
      if (a) this.pair(doc, a, L, ly, 70, W / 2 - 80);
      if (b) this.pair(doc, b, L + W / 2, ly, 70, W / 2 - 80);
    }
    y += rows * 15 + 8;

    // Subject table
    const colNames: string[] = [];
    for (const s of r.subjects ?? []) for (const c of s.cells ?? []) if (!colNames.includes(c.name)) colNames.push(c.name);
    const showPos = !!r.showPositions;
    const fixed = [
      { key: 'total', label: 'Total', w: 34 },
      { key: 'grade', label: 'Grade', w: 34 },
      { key: 'remark', label: 'Remark', w: 58 },
      ...(showPos ? [{ key: 'pos', label: 'Pos.', w: 30 }] : []),
      { key: 'avg', label: 'Class avg', w: 38 },
      { key: 'high', label: 'High', w: 28 },
      { key: 'low', label: 'Low', w: 28 },
    ];
    const subjectW = 112;
    const fixedW = fixed.reduce((a, b) => a + b.w, 0);
    const colW = colNames.length ? Math.max(28, (W - subjectW - fixedW) / colNames.length) : 0;
    const headH = 26;
    const rowH = 17;

    doc.rect(L, y, W, headH).fill(TINT);
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(7.5);
    let x = L + 4;
    doc.text('Subject', x, y + 9, { width: subjectW - 6 });
    x = L + subjectW;
    for (const name of colNames) {
      const weight = (r.subjects ?? []).flatMap((s: any) => s.cells ?? []).find((c: any) => c.name === name)?.weight;
      doc.text(`${name}${weight != null ? `\n(${fmt(weight, 0)})` : ''}`, x, y + 5, { width: colW, align: 'center' });
      x += colW;
    }
    for (const f of fixed) {
      doc.text(f.label, x, y + 9, { width: f.w, align: 'center' });
      x += f.w;
    }
    y += headH;

    doc.font('Helvetica').fontSize(8.5);
    const subjects = [...(r.subjects ?? [])].sort((a: any, b: any) => String(a.name).localeCompare(String(b.name)));
    subjects.forEach((s: any, i: number) => {
      // Long names wrap, so the row grows to fit them
      const h = Math.max(rowH, doc.heightOfString(s.name, { width: subjectW - 6 }) + 9);
      if (i % 2 === 1) doc.rect(L, y, W, h).fill('#fafafa');
      doc.fillColor(INK);
      let cx = L + 4;
      doc.text(s.name, cx, y + 5, { width: subjectW - 6 });
      cx = L + subjectW;
      for (const name of colNames) {
        const cell = (s.cells ?? []).find((c: any) => c.name === name);
        const txt = !cell ? '' : cell.absent ? 'ABS' : fmt(cell.value);
        doc.text(txt, cx, y + 5, { width: colW, align: 'center', lineBreak: false });
        cx += colW;
      }
      const vals: Record<string, string> = {
        total: fmt(s.total),
        grade: s.grade ?? '–',
        remark: s.remark ?? '',
        pos: s.position ? ordinal(s.position, s.positionShared) : '–',
        avg: places(s.classAverage, 1),
        high: places(s.highest, 1),
        low: places(s.lowest, 1),
      };
      for (const f of fixed) {
        doc.font(f.key === 'total' || f.key === 'grade' ? 'Helvetica-Bold' : 'Helvetica');
        doc.text(vals[f.key], cx, y + 5, { width: f.w, align: 'center', lineBreak: false });
        cx += f.w;
      }
      doc.font('Helvetica');
      y += h;
      doc.moveTo(L, y).lineTo(L + W, y).strokeColor(RULE).lineWidth(0.5).stroke();
    });
    y += 14;

    // Comments
    const comment = (label: string, who: string | null, body: string | null) => {
      doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(label + (who ? ` · ${who}` : ''), L, y, { width: W });
      // Plain text only: older comments may still hold tags typed before they were stripped on save
      const plain = (body ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
      doc.font('Helvetica').fontSize(9).fillColor(INK).text(plain || '–', L, doc.y + 3, { width: W });
      y = doc.y + 10;
    };
    comment("Form teacher's comment", r.formTeacherName, r.formTeacherComment);
    comment("Principal's comment", null, r.principalComment);

    doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(`Next term begins: `, L, y, { continued: true }).font('Helvetica').text(longDate(r.nextTermBegins));
    y = doc.y + 12;

    // Grade key
    const key = (r.gradeKey ?? []).map((b: any) => `${b.grade} ${b.min}+ ${b.remark}`).join('   ');
    if (key) {
      doc.font('Helvetica').fontSize(7).fillColor(MUTED).text(`Grade key: ${key}`, L, y, { width: W });
      y = doc.y + 6;
    }

    doc.font('Helvetica').fontSize(7).fillColor(MUTED).text(
      `Released ${longDate(r.releasedAt)} · Schoolbud`,
      L,
      doc.page.height - 48,
      { width: W, align: 'center', lineBreak: false },
    );
  }

  private pair(doc: PDFKit.PDFDocument, [label, value]: [string, string], x: number, y: number, labelW: number, valueW: number) {
    doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(label, x, y, { width: labelW, lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(value, x + labelW, y, { width: valueW, ellipsis: true, lineBreak: false });
  }
}
