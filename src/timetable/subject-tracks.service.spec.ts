import { armSubjectIds, guessTrackForArm, presetTracks } from './subject-tracks.service';

const E = (id: string, name: string, field: string | null) => ({ id, name, field });
const ELECTIVES = [
  E('bio', 'Biology', 'SCIENCE'),
  E('chm', 'Chemistry', 'SCIENCE'),
  E('phy', 'Physics', 'SCIENCE'),
  E('fm', 'Further Mathematics', 'SCIENCE'),
  E('geo', 'Geography', 'SCIENCE'),
  E('lit', 'Literature in English', 'HUMANITIES'),
  E('gov', 'Government', 'HUMANITIES'),
  E('crs', 'Christian Religious Studies', 'HUMANITIES'),
  E('acc', 'Financial Accounting', 'BUSINESS'),
  E('com', 'Commerce', 'BUSINESS'),
  E('eco', 'Economics', 'BUSINESS'),
];

describe('presetTracks', () => {
  it('picks the usual subjects for Science, Arts and Commercial, not every subject in the field', () => {
    const tracks = Object.fromEntries(presetTracks(ELECTIVES).map((t) => [t.name, t.subjectIds]));
    expect(tracks.Science).toEqual(['bio', 'chm', 'phy', 'fm']);
    expect(tracks.Arts).toEqual(['lit', 'gov', 'crs']);
    expect(tracks.Commercial).toEqual(['acc', 'com', 'eco']);
  });

  it('falls back to the field when names do not match, and skips a track with nothing in it', () => {
    const tracks = presetTracks([E('x', 'Applied Chemistry', 'SCIENCE'), E('y', 'Lab Science', 'SCIENCE')]);
    expect(tracks).toEqual([{ name: 'Science', subjectIds: ['x', 'y'] }]);
  });
});

describe('guessTrackForArm', () => {
  const tracks = [{ id: 's', name: 'Science' }, { id: 'a', name: 'Arts' }, { id: 'c', name: 'Commercial' }];
  it('reads the track from the arm name', () => {
    expect(guessTrackForArm('Science', tracks)).toBe('s');
    expect(guessTrackForArm('Sci A', tracks)).toBe('s');
    expect(guessTrackForArm('Art', tracks)).toBe('a');
    expect(guessTrackForArm('Comm', tracks)).toBe('c');
  });
  it('makes no guess for plain arm letters or colours', () => {
    expect(guessTrackForArm('A', tracks)).toBeNull();
    expect(guessTrackForArm('Gold', tracks)).toBeNull();
  });
});

describe('armSubjectIds', () => {
  const plan = [
    { subjectId: 'eng', kind: 'COMPULSORY' },
    { subjectId: 'bio', kind: 'ELECTIVE' },
    { subjectId: 'lit', kind: 'ELECTIVE' },
    { subjectId: 'crs', kind: 'FAITH' },
  ];
  it('keeps compulsory, faith and the arm track electives only', () => {
    expect(armSubjectIds(plan, ['bio'])).toEqual(['eng', 'bio', 'crs']);
  });
  it('keeps every planned subject when the arm has no track', () => {
    expect(armSubjectIds(plan, null)).toEqual(['eng', 'bio', 'lit', 'crs']);
  });
});
