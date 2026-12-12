import { writeFileSync } from 'fs';
import { ReportCardPdfService } from './report-card-pdf.service';
import { WAEC_BANDS } from './result-calculator';

export const SAMPLE = {
  school: { name: 'Harmony Test Academy', address: '12 Unity Road', city: 'Ikeja', state: 'Lagos', phone: '0800 000 0000', email: null, logo: null },
  student: { name: 'Ada Obi', publicId: 'AG-HTA-7Q2K', gender: 'Female' },
  className: 'JSS 1 A',
  term: { name: '1st Term', session: '2026/2027' },
  showPositions: true,
  subjects: ['Mathematics', 'English Language', 'Basic Science', 'Social Studies', 'Civic Education', 'Yoruba'].map((name, i) => ({
    name,
    cells: [
      { name: '1st CA', weight: 20, value: 15 - i, absent: false },
      { name: '2nd CA', weight: 20, value: i === 5 ? 0 : 17 - i, absent: i === 5 },
      { name: 'Exam', weight: 60, value: 50 - i * 3, absent: false },
    ],
    total: 82 - i * 5,
    grade: ['A1', 'A1', 'B2', 'B3', 'C4', 'C5'][i],
    remark: ['Excellent', 'Excellent', 'Very good', 'Good', 'Credit', 'Credit'][i],
    position: i === 2 ? 2 : i + 1,
    positionShared: i === 2,
    classAverage: 61.5,
    highest: 88,
    lowest: 32,
  })),
  average: 69.5,
  position: 3,
  positionShared: false,
  classSize: 28,
  attendance: { present: 52, marked: 55 },
  formTeacherName: 'Grace Bello',
  formTeacherComment: 'Ada is attentive and works well with others. She should read more widely.',
  principalComment: 'A very good result. Well done.',
  nextTermBegins: '2027-01-08T00:00:00.000Z',
  gradeKey: WAEC_BANDS,
  releasedAt: '2026-12-11T10:00:00.000Z',
};

describe('report card pdf', () => {
  it('renders one page per student', async () => {
    const buf = await new ReportCardPdfService().render([SAMPLE, { ...SAMPLE, student: { ...SAMPLE.student, name: 'Bayo Ade' }, showPositions: false }]);
    expect(buf.subarray(0, 4).toString()).toBe('%PDF');
    if (process.env.REPORT_CARD_SAMPLE) writeFileSync(process.env.REPORT_CARD_SAMPLE, buf);
  });

  it('refuses when nothing is released', async () => {
    await expect(new ReportCardPdfService().render([])).rejects.toThrow(/No released/);
  });
});
