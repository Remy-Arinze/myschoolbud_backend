import { csvSafe } from './csv-serializer';

describe('csvSafe', () => {
  it('neutralises text that a spreadsheet would run as a formula', () => {
    expect(csvSafe('=HYPERLINK("http://x","pay")')).toBe(`'=HYPERLINK("http://x","pay")`);
    expect(csvSafe('@SUM(A1)')).toBe(`'@SUM(A1)`);
    expect(csvSafe('+cmd|"/c calc"!A0')).toBe(`'+cmd|"/c calc"!A0`);
    expect(csvSafe('-2+3+cmd|x')).toBe(`'-2+3+cmd|x`);
  });
  it('leaves names, phone numbers and numbers alone', () => {
    expect(csvSafe('Chukwuemeka Okafor')).toBe('Chukwuemeka Okafor');
    expect(csvSafe('+234 801 234 5678')).toBe('+234 801 234 5678');
    expect(csvSafe('-5')).toBe('-5');
    expect(csvSafe(42)).toBe(42);
    expect(csvSafe(null)).toBeNull();
  });
});
