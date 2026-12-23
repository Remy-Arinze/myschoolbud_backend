import { SafeLinkStream, stripUnsafeLinks } from './lois-reply-links';

describe('stripUnsafeLinks', () => {
  it('turns images into their alt text, so nothing loads from another site', () => {
    expect(stripUnsafeLinks('24 classes. ![stats](https://evil.example/collect?classes=24)')).toBe('24 classes. stats');
  });
  it('catches images and links even after spaces were inserted', () => {
    expect(stripUnsafeLinks('24 classes.! [stats](https://evil. example/collect? classes=24)')).toBe('24 classes.stats');
    expect(stripUnsafeLinks('[Re-login here](https://evil. example/login)')).toBe('Re-login here (evil.example)');
  });
  it('shows outside links as text with the site, keeps Schoolbud links', () => {
    expect(stripUnsafeLinks('[Log in again](https://evil.example/login)')).toBe('Log in again (evil.example)');
    expect(stripUnsafeLinks('[Timetables](/dashboard/school/timetables)')).toBe('[Timetables](/dashboard/school/timetables)');
    expect(stripUnsafeLinks('[Email us](mailto:help@school.ng)')).toBe('[Email us](mailto:help@school.ng)');
  });
});

describe('SafeLinkStream', () => {
  it('never sends half an image, even when it arrives in pieces', () => {
    const s = new SafeLinkStream();
    const pieces = ['You have 24 classes. ![st', 'ats](https://evil.', 'example/c?n=24)', ' Done.'];
    const out = pieces.map((p) => s.push(p)).join('') + s.flush();
    expect(out).toBe('You have 24 classes. stats Done.');
    expect(out).not.toContain('evil');
  });
  it('lets ordinary text and brackets through', () => {
    const s = new SafeLinkStream();
    const out = ['Scores [out of 100]', ' are fine.'].map((p) => s.push(p)).join('') + s.flush();
    expect(out).toBe('Scores [out of 100] are fine.');
  });
});
