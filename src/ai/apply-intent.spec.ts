import { asksToApply } from './ai-curator-tools.service';

describe('asksToApply', () => {
  it('is true when the person asks to save', () => {
    for (const m of ['apply', 'Apply all', 'save these', 'Yes, go ahead', 'ok do it', 'confirm for JSS 1 A', 'sure']) {
      expect(asksToApply(m)).toBe(true);
    }
  });
  it('is false for other questions, refusals, and empty text', () => {
    for (const m of ['show me the timetable for SS 1', "don't apply yet", 'wait', 'cancel that', '', null, undefined]) {
      expect(asksToApply(m)).toBe(false);
    }
  });
});
