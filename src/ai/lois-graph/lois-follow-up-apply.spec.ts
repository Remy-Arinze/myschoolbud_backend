import { codedDesksFromAnaphora, isFollowUpApply } from './lois-routing';
import { isLoisSmallTalk } from '../lois-small-talk';
import type { LoisThreadMemory } from '../lois-thread-memory';

const ALL = ['operations', 'academic', 'finance', 'admissions', 'pedagogy', 'curator'] as any;
const mem = (tool: string | null): LoisThreadMemory =>
  ({ lastJob: tool ? { desk: 'curator', tool, artifact: 'timetable' } : null, classes: ['JSS 1 A'], people: [], range: null, pendingClarify: null }) as any;

describe('a go-ahead after a timetable or scheme preview', () => {
  it('goes back to the planner desk, which can save', () => {
    for (const m of ['Yes, go ahead', 'go ahead with it', 'use them', 'ok do it', 'sure, proceed']) {
      expect(isFollowUpApply(m, mem('propose_timetable'))).toBe(true);
      expect(codedDesksFromAnaphora({ userMessage: m, allowedWorkers: ALL, memory: mem('propose_scheme') })).toEqual({ desks: ['curator'], bound: true });
      expect(isLoisSmallTalk(m)).toBe(false);
    }
  });

  it('does not count refusals, new requests, or a go-ahead with no preview shown', () => {
    expect(isFollowUpApply("don't apply yet", mem('propose_timetable'))).toBe(false);
    expect(isFollowUpApply('wait, change Monday first', mem('propose_timetable'))).toBe(false);
    expect(isFollowUpApply('yes, generate a timetable for JSS 2 too', mem('propose_timetable'))).toBe(false);
    expect(isFollowUpApply('yes go ahead', mem('apply_pending_plans'))).toBe(false);
    expect(isFollowUpApply('yes go ahead', mem(null))).toBe(false);
    expect(codedDesksFromAnaphora({ userMessage: 'yes go ahead', allowedWorkers: ['operations'] as any, memory: mem('propose_timetable') }).bound).toBe(false);
  });
});
