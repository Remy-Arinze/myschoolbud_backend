import { ClassService } from './class.service';

/** planArmSpread only reads the moving students, so a stub prisma is enough. */
function plan(moving: number, siblings: { id: string; students: number; capacity?: number | null }[]) {
  const svc = Object.create(ClassService.prototype) as any;
  svc.prisma = {
    enrollment: {
      findMany: async () =>
        Array.from({ length: moving }, (_, i) => ({ id: `e${i}`, student: { firstName: 'S', lastName: String(i).padStart(3, '0') } })),
    },
  };
  return svc.planArmSpread(
    'arm',
    siblings.map((s) => ({ id: s.id, capacity: s.capacity ?? null, _count: { enrollments: s.students } })),
  ) as Promise<Map<string, string[]>>;
}
const counts = (m: Map<string, string[]>) => Object.fromEntries([...m].map(([k, v]) => [k, v.length]));

describe('planArmSpread', () => {
  it('evens out class sizes', async () => {
    // C (30) removed; A has 28, B has 25 → sizes end within one of each other
    const r = counts(await plan(30, [{ id: 'A', students: 28 }, { id: 'B', students: 25 }]));
    expect(r.A + r.B).toBe(30);
    expect(Math.abs(28 + r.A - (25 + r.B))).toBeLessThanOrEqual(1);
  });

  it('fills arms with room before going over capacity', async () => {
    const r = counts(await plan(10, [{ id: 'A', students: 5, capacity: 8 }, { id: 'B', students: 20, capacity: 40 }]));
    expect(r).toEqual({ A: 3, B: 7 });
  });

  it('splits evenly between equal arms, every student placed once', async () => {
    const m = await plan(7, [{ id: 'A', students: 0 }, { id: 'B', students: 0 }, { id: 'C', students: 0 }]);
    expect(counts(m)).toEqual({ A: 3, B: 2, C: 2 });
    expect(new Set([...m.values()].flat()).size).toBe(7);
  });
});
