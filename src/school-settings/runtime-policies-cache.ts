/**
 * Runtime policies are read on nearly every request (they ride along with the school record)
 * but change only when an admin saves settings. Cache them per school; any write to a table
 * they come from clears the cache (see PrismaService), and entries expire after a minute so
 * another server instance's write is picked up too.
 */
export const RUNTIME_POLICY_MODELS = new Set([
  'School',
  'SchoolStructureConfig',
  'GradingPolicy',
  'AttendancePolicy',
  'TimetablePolicy',
  'BellScheduleTemplate',
  'AssessmentTemplate',
  'SecurityPolicy',
]);

const TTL_MS = 60_000;
type Entry<T> = { at: number; value: Promise<T>; generation: number };

class RuntimePoliciesCache<T> {
  private entries = new Map<string, Entry<T>>();
  private generation = 0;

  get(schoolId: string, load: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(schoolId);
    if (hit && hit.generation === this.generation && Date.now() - hit.at < TTL_MS) return hit.value;
    const generation = this.generation;
    const value = load();
    const entry = { at: Date.now(), value, generation };
    this.entries.set(schoolId, entry);
    // Don't keep a failure, and don't keep a load that a write overtook.
    value.then(
      () => {
        if (this.generation !== generation && this.entries.get(schoolId) === entry) this.entries.delete(schoolId);
      },
      () => {
        if (this.entries.get(schoolId) === entry) this.entries.delete(schoolId);
      },
    );
    if (this.entries.size > 5000) this.entries.clear();
    return value;
  }

  clear() {
    this.generation += 1;
    this.entries.clear();
  }
}

export const runtimePoliciesCache = new RuntimePoliciesCache<any>();
