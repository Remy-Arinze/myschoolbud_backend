import { TeachingLoadAlertsService } from './teaching-load-alerts.service';

// These tests are about this service, not the plan: treat the school as paid up
jest.mock('../subscriptions/plan-access', () => ({
  ...jest.requireActual('../subscriptions/plan-access'),
  planAccess: jest.fn().mockResolvedValue({ tier: 'PRO', phase: 'OK', ai: true, paidExtras: true, overFreeLimits: false, movedToFreeAt: null }),
  assertRoomForNewTerm: jest.fn().mockResolvedValue(undefined),
  assertRoomForStudents: jest.fn().mockResolvedValue(undefined),
  hasRoomForStudents: jest.fn().mockResolvedValue(true),
}));

describe('TeachingLoadAlertsService', () => {
  const analysis = (states: Record<string, string>, summary: Record<string, number> = {}) => ({
    teachers: Object.entries(states).map(([teacherId, state]) => ({ teacherId, state, planned: 35, max: 30 })),
    summary: { over: 0, overApproved: 0, nearFull: 0, under: 0, healthy: 0, unstaffedLessons: 0, timetableDrift: 0, uncoveredLessons: 0, teachersNeeded: 0, ...summary },
  });
  const admins = [
    { userId: 'owner', accessTier: 'PRINCIPAL', isOwner: true, schoolType: null, permissions: [] },
    { userId: 'vp', accessTier: 'STAFF', isOwner: false, schoolType: null, permissions: [{ id: 'p' }] },
    { userId: 'bursar', accessTier: 'STAFF', isOwner: false, schoolType: null, permissions: [] },
    { userId: 'primaryHead', accessTier: 'PRINCIPAL', isOwner: false, schoolType: 'PRIMARY', permissions: [] },
  ];
  let prisma: any;
  let board: any;
  let notifications: any;
  let service: TeachingLoadAlertsService;

  beforeEach(() => {
    prisma = {
      classLevel: { count: jest.fn(({ where }: any) => Promise.resolve(where.type === 'SECONDARY' ? 6 : 0)) },
      timetablePolicy: { findUnique: jest.fn().mockResolvedValue({ loadAlertedTeacherIds: [] }), upsert: jest.fn() },
      schoolAdmin: { findMany: jest.fn().mockResolvedValue(admins) },
      term: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    board = {
      getBoard: jest.fn().mockResolvedValue({
        analysis: analysis({ ada: 'OVER', bayo: 'OVER_APPROVED', chi: 'HEALTHY' }),
        teachers: [
          { id: 'ada', name: 'Ada Okafor' },
          { id: 'bayo', name: 'Bayo Ade' },
          { id: 'chi', name: 'Chi Obi' },
        ],
      }),
    };
    notifications = { notifyUsers: jest.fn() };
    service = new TeachingLoadAlertsService(prisma, board, notifications);
  });

  it('alerts admins who can act (not the owner, not the bursar, not other sections) about a new overload', async () => {
    const r = await service.checkAfterSave('s1');
    expect(r).toEqual({ alerted: 1 });
    expect(notifications.notifyUsers).toHaveBeenCalledTimes(1);
    const [ids, data] = notifications.notifyUsers.mock.calls[0];
    expect(ids).toEqual(['vp']);
    expect(data.title).toBe('Ada Okafor has too many lessons');
    expect(data.body).toContain('35 lessons a week');
    expect(prisma.timetablePolicy.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { loadAlertedTeacherIds: ['ada'] } }));
  });

  it('does not repeat an alert for someone already reported', async () => {
    prisma.timetablePolicy.findUnique.mockResolvedValue({ loadAlertedTeacherIds: ['ada'] });
    expect(await service.checkAfterSave('s1')).toEqual({ alerted: 0 });
    expect(notifications.notifyUsers).not.toHaveBeenCalled();
    expect(prisma.timetablePolicy.upsert).not.toHaveBeenCalled();
  });

  it('falls back to the owner when no one else can act', async () => {
    prisma.schoolAdmin.findMany.mockResolvedValue([admins[0], admins[2]]);
    await service.checkAfterSave('s1');
    expect(notifications.notifyUsers.mock.calls[0][0]).toEqual(['owner']);
  });

  it('weekly digest goes to the owner too, and stays quiet when all is well', async () => {
    board.getBoard.mockResolvedValue({ analysis: analysis({}, { over: 2, teachersNeeded: 3, uncoveredLessons: 80 }), teachers: [] });
    await service.digestFor('s1');
    const [ids, data] = notifications.notifyUsers.mock.calls[0];
    expect(ids.sort()).toEqual(['owner', 'vp']);
    expect(data.title).toBe('Teaching load this week');
    expect(data.body).toContain('about 3 more teachers');

    notifications.notifyUsers.mockClear();
    board.getBoard.mockResolvedValue({ analysis: analysis({}, { healthy: 5 }), teachers: [] });
    expect(await service.digestFor('s1')).toEqual({ sent: 0 });
  });

  it('names the term in its first week', async () => {
    board.getBoard.mockResolvedValue({ analysis: analysis({}, { over: 1 }), teachers: [] });
    const now = new Date('2027-01-12T08:00:00Z');
    prisma.term.findFirst.mockResolvedValue({ name: '2nd Term', startDate: new Date('2027-01-10T00:00:00Z') });
    await service.digestFor('s1', now);
    expect(notifications.notifyUsers.mock.calls[0][1].title).toBe('Start of 2nd Term: teaching load');
  });
});
