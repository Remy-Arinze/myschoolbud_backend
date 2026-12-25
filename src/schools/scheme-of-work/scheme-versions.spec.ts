import { SchemeOfWorkStatus as S } from '@prisma/client';
import { isWaitingVersion, swapInVersion } from './scheme-versions';

const delivery = (over: object) => ({
  classArmId: 'arm1',
  classId: null,
  teacherId: 't1',
  status: 'DELIVERED',
  deliveredAt: null,
  deliveryNote: null,
  catchUpReason: null,
  lessonNoteUrl: null,
  lessonNotePublicId: null,
  lessonNoteFileName: null,
  deliveryConfidence: 0,
  combinedIntoWeekId: null,
  ...over,
});

function fakeDb() {
  const version = {
    id: 'v',
    schoolId: 's',
    subjectId: 'sub',
    termId: 'term',
    classLevelId: 'L1',
    replacesSchemeId: 'live',
    weeks: [
      { id: 'v1', weekNumber: 1, assessmentType: null },
      { id: 'v2', weekNumber: 2, assessmentType: null },
      { id: 'v3', weekNumber: 3, assessmentType: 'CATCH_UP' },
    ],
  };
  const live = {
    id: 'live',
    status: S.PUBLISHED,
    activeKey: 's:sub:term:L1',
    weeks: [
      { id: 'l1', weekNumber: 1, isDelivered: true, deliveries: [delivery({})] },
      // Combined into week 1: the link follows to the version's week 1
      { id: 'l2', weekNumber: 2, isDelivered: false, deliveries: [delivery({ status: 'COMBINED', combinedIntoWeekId: 'l1' })] },
      // Week 3 is a catch-up slot in the version: its mark stays with the old version
      { id: 'l3', weekNumber: 3, isDelivered: true, deliveries: [delivery({})] },
    ],
  };
  const calls: { op: string; args: any }[] = [];
  const db: any = {
    schemeOfWork: {
      findUnique: jest.fn(({ where }) => Promise.resolve(where.id === 'v' ? version : live)),
      update: jest.fn((args) => {
        calls.push({ op: 'scheme.update', args });
        return Promise.resolve({});
      }),
    },
    schemeOfWorkWeek: { update: jest.fn((args) => (calls.push({ op: 'week.update', args }), Promise.resolve({}))) },
    schemeOfWorkWeekDelivery: { createMany: jest.fn((args) => (calls.push({ op: 'delivery.createMany', args }), Promise.resolve({ count: 1 }))) },
    // One open suggestion on week 1 (moves) and one on catch-up week 3 (stays)
    schemeWeekSuggestion: {
      findMany: jest.fn(() => Promise.resolve([{ id: 's1', weekId: 'l1' }, { id: 's3', weekId: 'l3' }])),
      update: jest.fn((args) => (calls.push({ op: 'suggestion.update', args }), Promise.resolve({}))),
    },
  };
  db.$transaction = jest.fn((fn) => fn(db));
  return { db, calls };
}

describe('swapInVersion', () => {
  it('archives the live scheme first, then publishes the version in its slot', async () => {
    const { db, calls } = fakeDb();
    await swapInVersion(db, 'v', 'admin');
    const updates = calls.filter((c) => c.op === 'scheme.update');
    expect(updates[0].args).toMatchObject({ where: { id: 'live' }, data: { status: S.ARCHIVED, activeKey: null } });
    expect(updates[1].args).toMatchObject({ where: { id: 'v' }, data: { status: S.PUBLISHED, activeKey: 's:sub:term:L1', publishedBy: 'admin' } });
  });

  it('carries taught marks across by week number, never onto a catch-up week', async () => {
    const { db, calls } = fakeDb();
    await swapInVersion(db, 'v', 'admin');
    const weekUpdates = calls.filter((c) => c.op === 'week.update').map((c) => c.args.where.id);
    expect(weekUpdates).toEqual(['v1']);
    const moved = calls.filter((c) => c.op === 'delivery.createMany').flatMap((c) => c.args.data);
    expect(moved.map((d: any) => d.weekId)).toEqual(['v1', 'v2']);
    expect(moved[1].combinedIntoWeekId).toBe('v1');
  });

  it('moves open suggestions to the new version’s matching week', async () => {
    const { db, calls } = fakeDb();
    await swapInVersion(db, 'v', 'admin');
    const moved = calls.filter((c) => c.op === 'suggestion.update').map((c) => c.args);
    expect(moved).toEqual([{ where: { id: 's1' }, data: { weekId: 'v1', schemeId: 'v' } }]);
  });
});

describe('isWaitingVersion', () => {
  it('is a draft or approved copy with no slot of its own', () => {
    expect(isWaitingVersion({ replacesSchemeId: 'live', activeKey: null, status: S.DRAFT })).toBe(true);
    expect(isWaitingVersion({ replacesSchemeId: 'live', activeKey: 'k', status: S.PUBLISHED })).toBe(false);
    expect(isWaitingVersion({ replacesSchemeId: null, activeKey: null, status: S.DRAFT })).toBe(false);
  });
});
