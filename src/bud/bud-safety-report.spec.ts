import { ForbiddenException } from '@nestjs/common';
import { BudSafetyService, safetyReportPath } from './bud-safety.service';

function make(opts: { lead?: string | null; leaders?: string[]; recipientRole?: string } = {}) {
  const prisma: any = {
    school: { findUnique: jest.fn().mockResolvedValue({ safeguardingLeadUserId: opts.lead ?? null, name: 'Beulah' }) },
    student: {
      findUnique: jest.fn().mockResolvedValue({
        firstName: 'Ada',
        lastName: 'Okafor',
        enrollments: [{ classLevel: 'JSS 1', classArm: { name: 'A', classLevel: { name: 'JSS 1' } }, class: null }],
      }),
    },
    budSafetyFlag: {
      create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'f1', ...data })),
      findFirst: jest.fn().mockResolvedValue({ id: 'f1' }),
      update: jest.fn(),
    },
    loisInsight: {
      upsert: jest.fn().mockResolvedValue({ id: 'ins1' }),
      findUnique: jest.fn().mockResolvedValue({ id: 'ins1', evidence: { flagId: 'f1', handled: false } }),
      update: jest.fn(),
    },
    user: {
      findUnique: jest.fn().mockResolvedValue({ firstName: 'Ngozi', lastName: 'Eze' }),
      findMany: jest.fn().mockResolvedValue([{ id: 'principal', email: null, role: opts.recipientRole ?? 'SCHOOL_ADMIN', firstName: 'Ngozi', lastName: 'Eze' }]),
    },
  };
  const notifications: any = { notifyUsers: jest.fn().mockResolvedValue(undefined) };
  const inbox: any = { getSchoolLeaderUserIds: jest.fn().mockResolvedValue(opts.leaders ?? ['principal']) };
  const email: any = { sendFeeNoticeEmail: jest.fn().mockResolvedValue(undefined) };
  return { service: new BudSafetyService(prisma, notifications, inbox, email), prisma, notifications };
}

describe('Bud safety reports', () => {
  it('files a distress flag as a Lois heads-up from Bud: student, class, words, why, and who was alerted', async () => {
    const { service, prisma, notifications } = make();
    await service.raise({ studentId: 's1', schoolId: 'sch', category: 'SELF_HARM', excerpt: "I don't want to be alive", detectedBy: 'safety_check' });
    const created = prisma.loisInsight.upsert.mock.calls[0][0].create;
    expect(created).toMatchObject({
      type: 'STUDENT_SAFETY',
      severity: 'critical',
      title: 'Ada Okafor (JSS 1 A) may be thinking about harming themselves',
      askPrompt: null,
      fingerprint: 'bud-safety:f1',
      studentIds: ['s1'],
    });
    expect(created.summary).toContain('In a chat with Bud, Ada wrote');
    expect(created.evidence).toMatchObject({ source: 'bud', why: "Bud's safety check read the message as thoughts of self-harm.", alertedNames: ['Ngozi Eze'], handled: false });
    expect(notifications.notifyUsers.mock.calls[0][1].link).toBe(safetyReportPath('ins1'));
  });

  it('files a threat quietly: a report for the safety contact, no alert', async () => {
    const { service, prisma, notifications } = make();
    await service.recordQuiet({ studentId: 's1', schoolId: 'sch', excerpt: 'I will stab him' });
    const created = prisma.loisInsight.upsert.mock.calls[0][0].create;
    expect(created).toMatchObject({ severity: 'warning', title: 'Ada Okafor (JSS 1 A) wrote to Bud about hurting someone' });
    expect(created.evidence.budDid).toContain('No alert was sent');
    expect(notifications.notifyUsers).not.toHaveBeenCalled();
  });

  it('gives a teacher safety contact the alert without an admin-only link', async () => {
    const { service, notifications } = make({ lead: 'teacher1', recipientRole: 'TEACHER' });
    await service.raise({ studentId: 's1', schoolId: 'sch', category: 'ABUSE', excerpt: 'he hits me' });
    expect(notifications.notifyUsers.mock.calls[0][1]).toMatchObject({ role: 'TEACHER', link: undefined });
  });

  it('lets only the safety contact and principals mark a report handled, recording who', async () => {
    const { service, prisma } = make({ lead: 'lead', leaders: ['principal'] });
    await expect(service.setHandled('bursar', 'sch', 'f1', true)).rejects.toBeInstanceOf(ForbiddenException);
    await service.setHandled('lead', 'sch', 'f1', true);
    expect(prisma.budSafetyFlag.update.mock.calls[0][0].data).toMatchObject({ status: 'SEEN', seenById: 'lead' });
    expect(prisma.loisInsight.update.mock.calls[0][0].data.evidence).toMatchObject({ handled: true, handledByName: 'Ngozi Eze' });
    await service.setHandled('principal', 'sch', 'f1', false);
    expect(prisma.loisInsight.update.mock.calls[1][0].data.evidence).toMatchObject({ handled: false, handledByName: null });
  });
});
