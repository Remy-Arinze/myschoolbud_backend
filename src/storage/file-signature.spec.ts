import { isRealImage, looksLikeText, signatureMatches } from './file-signature';

const ALLOWED = ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/plain'];

describe('signatureMatches', () => {
  it('accepts plain text and CSV, which have no signature', () => {
    expect(signatureMatches('txt', Buffer.from('Cell notes\nline two\n'), undefined, ALLOWED)).toBe(true);
    expect(signatureMatches('csv', Buffer.from('name,score\nAda,70\n'), undefined, ALLOWED)).toBe(true);
  });
  it('refuses a binary file renamed to .txt, or text whose bytes say otherwise', () => {
    expect(signatureMatches('txt', Buffer.from([0x4d, 0x5a, 0x00, 0x01, 0x02]), undefined, ALLOWED)).toBe(false);
    expect(signatureMatches('txt', Buffer.from('%PDF-1.4'), { mime: 'application/pdf' }, ALLOWED)).toBe(false);
  });
  it('accepts old Office files (one container format) and Office files seen only as zip', () => {
    expect(signatureMatches('doc', Buffer.from('x'), { mime: 'application/x-cfb' }, ALLOWED)).toBe(true);
    expect(signatureMatches('docx', Buffer.from('x'), { mime: 'application/zip' }, ALLOWED)).toBe(true);
  });
  it('refuses a zip or an executable named .pdf, and anything undetectable that is not text', () => {
    expect(signatureMatches('pdf', Buffer.from('x'), { mime: 'application/zip' }, ALLOWED)).toBe(false);
    expect(signatureMatches('pdf', Buffer.from('x'), { mime: 'application/x-msdownload' }, ALLOWED)).toBe(false);
    expect(signatureMatches('pdf', Buffer.from('x'), undefined, ALLOWED)).toBe(false);
  });
  it('tells text from binary', () => {
    expect(looksLikeText(Buffer.from('Ọ̀rọ̀ — naira ₦'))).toBe(true);
    expect(looksLikeText(Buffer.from([1, 2, 3, 4, 5, 6]))).toBe(false);
  });
});

describe('isRealImage', () => {
  it('accepts photos and icons by their bytes', () => {
    expect(isRealImage({ mime: 'image/jpeg' })).toBe(true);
    expect(isRealImage({ mime: 'image/x-icon' })).toBe(true);
  });
  it('refuses pages, scripts, SVGs and unknown bytes named as images', () => {
    expect(isRealImage(undefined)).toBe(false);
    expect(isRealImage({ mime: 'application/pdf' })).toBe(false);
    expect(isRealImage({ mime: 'image/svg+xml' })).toBe(false);
  });
});
