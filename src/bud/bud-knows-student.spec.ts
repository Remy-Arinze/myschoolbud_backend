import { matchOpenWork, packToText, BudContextPack } from './bud-context.service';
import { keywordSafety, SAFETY_HELP } from './bud-safety.service';
import { BudService, MODERATION_REPLY } from './bud.service';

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
    function setup(reply: { reply: string; safety: string }, mod: { student?: string | null; replyUnfit?: boolean; recentFlags?: Date[] } = {}) {
      const prisma: any = {
        student: { findUnique: jest.fn().mockResolvedValue({ id: 'st1', firstName: 'Chioma' }) },
        budProfile: { findUnique: jest.fn().mockResolvedValue({ id: 'p1', memoryEnabled: false }), upsert: jest.fn().mockResolvedValue({ companionName: 'Ada' }), update: jest.fn(), create: jest.fn() },
        budSubscription: { findUnique: jest.fn() },
        budMessage: {
          createMany: jest.fn(),
          findMany: jest.fn().mockImplementation(({ where }: any) =>
            Promise.resolve(where?.moderation ? (mod.recentFlags ?? []).map((createdAt) => ({ createdAt })) : []),
          ),
        },
        studySession: { create: jest.fn() },
      };
      const ai: any = { generateBudTutorReply: jest.fn().mockResolvedValue({ ...reply, usage: {}, model: 'm' }) };
      const usage: any = { check: jest.fn().mockResolvedValue({ fromBoost: false }), record: jest.fn() };
      const context: any = { build: jest.fn().mockResolvedValue({ schoolName: 'Beulah', className: null, today: [], nextDay: null, taught: [], dueSoon: open, scores: [], termLine: null, memory: null, history: [], schoolId: 's1' }) };
      const safety: any = { raise: jest.fn().mockResolvedValue({}), recordQuiet: jest.fn().mockResolvedValue({}) };
      const moderation: any = {
        checkStudent: jest.fn().mockResolvedValue(mod.student ?? null),
        replyUnfit: jest.fn().mockResolvedValue(!!mod.replyUnfit),
      };
      const service = new BudService(prisma, ai, usage, context, safety, moderation);
      jest.spyOn(service, 'maybeRenameFromChat').mockResolvedValue(null);
      jest.spyOn(service, 'getOrCreateProfile').mockResolvedValue({ profile: { companionName: 'Ada' } } as any);
      jest.spyOn(service as any, 'assertCanStudy').mockResolvedValue(undefined);
      jest.spyOn(service as any, 'getOrBuildTodayPlan').mockResolvedValue({ stableKeys: [] });
      jest.spyOn(service, 'recordSession').mockResolvedValue({} as any);
      return { service, prisma, ai, safety, moderation };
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

    it('quietly declines a sexual, hateful or harassing message: no tutor call, no alert', async () => {
      const { service, prisma, ai, safety } = setup({ reply: 'x', safety: 'none' }, { student: 'HARASSMENT' });
      const out = await service.chat('u1', 'you are useless and so is my stupid teacher');
      expect(out.reply).toBe(MODERATION_REPLY.quiet);
      expect(ai.generateBudTutorReply).not.toHaveBeenCalled();
      expect(safety.raise).not.toHaveBeenCalled();
      expect(safety.recordQuiet).not.toHaveBeenCalled();
      expect(prisma.budMessage.createMany.mock.calls[0][0].data[0].moderation).toBe('HARASSMENT');
    });

    it('declines a threat and records it quietly for the safety contact', async () => {
      const { service, safety } = setup({ reply: 'x', safety: 'none' }, { student: 'VIOLENCE' });
      const out = await service.chat('u1', 'i will hurt him tomorrow after school');
      expect(out.reply).toBe(MODERATION_REPLY.threat);
      expect(safety.recordQuiet).toHaveBeenCalledWith(expect.objectContaining({ studentId: 'st1', schoolId: 's1' }));
      expect(safety.raise).not.toHaveBeenCalled();
    });

    it('answers a student in distress with care and raises the alert', async () => {
      const { service, ai, safety } = setup({ reply: 'I am really glad you told me.', safety: 'none' }, { student: 'SELF_HARM' });
      const out = await service.chat('u1', 'everything feels pointless lately');
      expect(ai.generateBudTutorReply).toHaveBeenCalled();
      expect(out.reply).toContain(SAFETY_HELP);
      expect(safety.raise).toHaveBeenCalledWith(expect.objectContaining({ category: 'SELF_HARM' }));
    });

    it('never shows an unfit reply from Bud', async () => {
      const { service } = setup({ reply: 'something unfit', safety: 'none' }, { replyUnfit: true });
      const out = await service.chat('u1', 'tell me about the solar system');
      expect(out.reply).toBe(MODERATION_REPLY.fallback);
    });

    it('pauses after three flagged messages in ten minutes, without calling the model', async () => {
      const now = Date.now();
      const { service, ai, moderation } = setup({ reply: 'x', safety: 'none' }, { recentFlags: [new Date(now - 60_000), new Date(now - 3 * 60_000), new Date(now - 6 * 60_000)] });
      const out = await service.chat('u1', 'hello');
      expect(out.reply).toBe(MODERATION_REPLY.pause);
      expect(ai.generateBudTutorReply).not.toHaveBeenCalled();
      expect(moderation.checkStudent).not.toHaveBeenCalled();
    });
  });
});
