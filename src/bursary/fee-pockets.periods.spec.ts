import { FeePocketsService, PocketSetup } from './fee-pockets.service';

/**
 * Per-section billing: each section a plan covers bills on its own calendar, and a section whose
 * term has started bills without waiting for the others. These helpers are pure, so no database.
 */
const svc = new FeePocketsService({} as never, {} as never, {} as never, {} as never);

const day = (d: string) => new Date(`${d}T00:00:00Z`);
const now = Date.now();
const running = { status: 'ACTIVE', startDate: new Date(now - 10 * 86_400_000), endDate: new Date(now + 60 * 86_400_000) };
const ended = { status: 'COMPLETED', startDate: day('2026-09-01'), endDate: day('2026-12-01') };
const future = { status: 'UPCOMING', startDate: new Date(now + 30 * 86_400_000), endDate: new Date(now + 120 * 86_400_000) };

const levels = [
  { id: 'p1', type: 'PRIMARY', classArms: [{ id: 'p1a' }] },
  { id: 'j1', type: 'SECONDARY', classArms: [{ id: 'j1a' }] },
];
const both = { levels, runs: new Set(['PRIMARY', 'SECONDARY']) };
const everyone: PocketSetup = { targets: [{ scope: 'SCHOOL', scopeId: null }], lines: [{ categoryId: 'c', amount: 100, isOptional: false }] };

describe('fee plan periods per section', () => {
  it('bills a section whose term has started without waiting for the other', () => {
    const sessions = [
      { id: 'sp', name: '2026/2027', status: 'ACTIVE', schoolType: 'PRIMARY', startDate: day('2026-09-01'), terms: [{ id: 'tp1', name: '1st Term', ...ended }] },
      {
        id: 'ss',
        name: '2026/2027',
        status: 'ACTIVE',
        schoolType: 'SECONDARY',
        startDate: day('2026-09-01'),
        terms: [
          { id: 'ts1', name: '1st Term', ...ended },
          { id: 'ts2', name: '2nd Term', ...running },
        ],
      },
    ];
    const r = svc.nowFor('PER_TERM', everyone, sessions, both);
    expect(r.periods).toHaveLength(1);
    expect(r.periods[0]).toMatchObject({ termId: 'ts2', schoolType: 'SECONDARY', label: '2nd Term 2026/2027' });
    expect(r.waiting).toEqual(['PRIMARY']);
  });

  it('gives each section its own period when both are running', () => {
    const sessions = [
      { id: 'sp', name: '2026/2027', status: 'ACTIVE', schoolType: 'PRIMARY', startDate: day('2026-09-01'), terms: [{ id: 'tp2', name: '2nd Term', ...running }] },
      { id: 'ss', name: '2026/2027', status: 'ACTIVE', schoolType: 'SECONDARY', startDate: day('2026-09-01'), terms: [{ id: 'ts2', name: 'Second Term', ...running }] },
    ];
    const r = svc.nowFor('PER_TERM', everyone, sessions, both);
    expect(r.periods.map((p) => p.termId).sort()).toEqual(['tp2', 'ts2']);
    expect(r.waiting).toEqual([]);
  });

  it('uses one shared period when sections share a calendar', () => {
    const sessions = [{ id: 's', name: '2026/2027', status: 'ACTIVE', schoolType: null, startDate: day('2026-09-01'), terms: [{ id: 't2', name: '2nd Term', ...running }] }];
    const r = svc.nowFor('PER_TERM', everyone, sessions, both);
    expect(r.periods).toHaveLength(1);
    expect(r.periods[0]).toMatchObject({ termId: 't2', schoolType: null });
  });

  it('only looks at the sections a plan targets', () => {
    const sessions = [
      { id: 'sp', name: '2026/2027', status: 'ACTIVE', schoolType: 'PRIMARY', startDate: day('2026-09-01'), terms: [{ id: 'tp2', name: '2nd Term', ...running }] },
      { id: 'ss', name: '2026/2027', status: 'ACTIVE', schoolType: 'SECONDARY', startDate: day('2026-09-01'), terms: [{ id: 'ts2', name: '2nd Term', ...future }] },
    ];
    const primaryOnly: PocketSetup = { ...everyone, targets: [{ scope: 'CLASS_ARM', scopeId: 'p1a' }] };
    const r = svc.nowFor('PER_TERM', primaryOnly, sessions, both);
    expect(r.periods.map((p) => p.termId)).toEqual(['tp2']);
    expect(r.waiting).toEqual([]);
  });

  it('ignores a section the school does not run', () => {
    expect([...svc.planSections(everyone, { levels, runs: new Set(['PRIMARY']) })]).toEqual(['PRIMARY']);
  });

  it('treats an older all-section run as covering every section with the same term name', () => {
    const legacy = { id: 'c', termId: 'tp1', academicSessionId: 'sp', schoolType: null, term: { name: '1st Term' }, academicSession: { name: '2026/2027' } };
    const secondary1st = { termId: 'ts1', academicSessionId: 'ss', schoolType: 'SECONDARY', termName: '1st Term', sessionName: '2026/2027', label: '', start: new Date() };
    const secondary2nd = { ...secondary1st, termId: 'ts2', termName: '2nd Term' };
    expect(svc.covers(legacy, secondary1st)).toBe(true);
    expect(svc.covers(legacy, secondary2nd)).toBe(false);
    // A section's own run never stands in for another section.
    expect(svc.covers({ ...legacy, schoolType: 'PRIMARY' }, secondary1st)).toBe(false);
  });
});
