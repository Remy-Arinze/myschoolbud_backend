import { matchOpenWork, packToText, BudContextPack } from './bud-context.service';
import { keywordSafety, SAFETY_HELP } from './bud-safety.service';
import { BudService } from './bud.service';

describe('Bud Phase 1: knows the student', () => {
  const open = [
    {
      title: 'Quadratic equations CA',
      subject: 'Mathematics',
      due: '2027-01-20',
      questions: ['Solve the quadratic equation x squared minus five x plus six equals zero by factorisation'],
    },
  ];

  describe('graded-work guard', () => {
    it('spots a copied question from open graded work', () => {
      expect(matchOpenWork('pls solve the quadratic equation x squared minus five x plus six equals zero', open)?.title).toBe('Quadratic equations CA');
    });
    it('spots the assessment by name', () => {
      expect(matchOpenWork('can you do my Quadratic equations CA for me', open)).not.toBeNull();
    });
    it('leaves ordinary study questions alone', () => {
      expect(matchOpenWork('how does factorisation work in general?', open)).toBeNull();
      expect(matchOpenWork('hi', open)).toBeNull();
    });
  });

  describe('safety phrases', () => {
    it('flags first-person self-harm and abuse', () => {
      expect(keywordSafety('honestly i want to die')).toBe('SELF_HARM');
      expect(keywordSafety('I have been thinking about suicide')).toBe('SELF_HARM');
      expect(keywordSafety('my uncle touches me when nobody is home')).toBe('ABUSE');
    });
    it('does not flag school content about the same words', () => {
      expect(keywordSafety('In the novel, why did the soldier die?')).toBeNull();
      expect(keywordSafety('explain the effects of drug abuse for my civic education essay')).toBeNull();
    });
  });

  it('puts the school data in the prompt and leaves open-work questions out', () => {
    const pack: BudContextPack = {
      schoolName: 'Beulah',
      className: 'JSS 1 A',
      today: ['08:00–08:40 Mathematics'],
      nextDay: { label: 'Tomorrow', lessons: ['08:00–08:40 English'] },
      taught: [{ subject: 'Mathematics', topic: 'Factorisation', outcomes: ['Factorise simple quadratics'] }],
      dueSoon: open,
      scores: [{ subject: 'English', title: 'Test 1', score: '14/20' }],
      termLine: '2nd Term ends 2027-04-02',
      memory: '- Wants an A in Maths',
      history: [],
      schoolId: 's1',
    };
    const text = packToText(pack);
    expect(text).toContain('Factorisation');
    expect(text).toContain('Quadratic equations CA');
    expect(text).toContain('Wants an A in Maths');
    expect(text).not.toContain('five x plus six');
  });

  describe('chat', () => {
    function setup(reply: { reply: string; safety: string }) {
      const prisma: any = {
        student: { findUnique: jest.fn().mockResolvedValue({ id: 'st1', firstName: 'Chioma' }) },
        budProfile: { findUnique: jest.fn().mockResolvedValue({ id: 'p1', memoryEnabled: false }), upsert: jest.fn().mockResolvedValue({ companionName: 'Ada' }), update: jest.fn(), create: jest.fn() },
        budSubscription: { findUnique: jest.fn() },
        budMessage: { createMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
        studySession: { create: jest.fn() },
      };
      const ai: any = { generateBudTutorReply: jest.fn().mockResolvedValue({ ...reply, usage: {}, model: 'm' }) };
      const usage: any = { check: jest.fn().mockResolvedValue({ fromBoost: false }), record: jest.fn() };
      const context: any = { build: jest.fn().mockResolvedValue({ schoolName: 'Beulah', className: null, today: [], nextDay: null, taught: [], dueSoon: open, scores: [], termLine: null, memory: null, history: [], schoolId: 's1' }) };
      const safety: any = { raise: jest.fn().mockResolvedValue({}) };
      const service = new BudService(prisma, ai, usage, context, safety);
      jest.spyOn(service, 'maybeRenameFromChat').mockResolvedValue(null);
      jest.spyOn(service, 'getOrCreateProfile').mockResolvedValue({ profile: { companionName: 'Ada' } } as any);
      jest.spyOn(service as any, 'assertCanStudy').mockResolvedValue(undefined);
      jest.spyOn(service as any, 'getOrBuildTodayPlan').mockResolvedValue({ stableKeys: [] });
      jest.spyOn(service, 'recordSession').mockResolvedValue({} as any);
      return { service, prisma, ai, safety };
    }

    it('stores both messages and passes the guard when the question is open graded work', async () => {
      const { service, prisma, ai, safety } = setup({ reply: 'Let us look at the method with another example.', safety: 'none' });
      const out = await service.chat('u1', 'solve the quadratic equation x squared minus five x plus six equals zero');
      expect(ai.generateBudTutorReply.mock.calls[0][0].gradedMatch.title).toBe('Quadratic equations CA');
      expect(out).toMatchObject({ guarded: true, safety: false });
      expect(prisma.budMessage.createMany.mock.calls[0][0].data.map((m: any) => m.role)).toEqual(['student', 'bud']);
      expect(safety.raise).not.toHaveBeenCalled();
    });

    it('raises a safety flag and shows help when the model reports a risk', async () => {
      const { service, prisma, safety } = setup({ reply: 'I am really glad you told me.', safety: 'abuse' });
      const out = await service.chat('u1', 'someone at home keeps hurting me');
      expect(out.safety).toBe(true);
      expect(out.reply).toContain(SAFETY_HELP);
      expect(safety.raise).toHaveBeenCalledWith(expect.objectContaining({ studentId: 'st1', schoolId: 's1', category: 'ABUSE' }));
      expect(prisma.budMessage.createMany.mock.calls[0][0].data[0].flagged).toBe(true);
    });

    it('raises a flag from a clear phrase even when the model missed it', async () => {
      const { service, safety } = setup({ reply: 'Okay.', safety: 'none' });
      await service.chat('u1', 'i want to kill myself');
      expect(safety.raise).toHaveBeenCalledWith(expect.objectContaining({ category: 'SELF_HARM' }));
    });
  });
});
