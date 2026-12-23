import { AdmissionStagesService, DEFAULT_OFFER_LETTER, renderLetter } from './admission-stages.service';

describe('offer letter', () => {
  it('fills placeholders and leaves unknown ones', () => {
    expect(renderLetter('Dear {{ parentName }}, {{studentName}} — {{nope}}', { parentName: 'Mrs Okafor', studentName: 'Ada Okafor' })).toBe(
      'Dear Mrs Okafor, Ada Okafor — {{nope}}',
    );
    expect(DEFAULT_OFFER_LETTER).toContain('{{expiryDate}}');
  });
});

describe('admission stages', () => {
  const app = (over: Record<string, unknown> = {}) => ({
    id: 'a1',
    schoolId: 's1',
    firstName: 'Ada',
    middleName: null,
    lastName: 'Okafor',
    parentName: 'Ngozi Okafor',
    email: null,
    parentEmail: 'mum@x.com',
    statusToken: 'tok',
    status: 'PENDING',
    classLevel: 'JSS 1',
    classArmId: null,
    offerClassArmId: null,
    academicYear: null,
    timeline: null,
    offerExpiresAt: null,
    ...over,
  });
  const setup = (a: any, moved = 1) => {
    const prisma: any = {
      admissionApplication: {
        findUnique: jest.fn().mockResolvedValue(a),
        updateMany: jest.fn().mockResolvedValue({ count: moved }),
      },
      user: { findUnique: jest.fn().mockResolvedValue({ firstName: 'Grace', lastName: 'Eze' }) },
      school: { findUnique: jest.fn().mockResolvedValue({ name: 'Beulah' }) },
      admissionPolicy: { findUnique: jest.fn().mockResolvedValue(null) },
      classArm: { findFirst: jest.fn().mockResolvedValue({ id: 'arm', name: 'A', academicYear: '2026/2027', classLevel: { name: 'JSS 1' } }) },
      academicSession: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const email = { sendAdmissionUpdateEmail: jest.fn().mockResolvedValue(undefined) };
    const notifications = { notifySchoolAdmins: jest.fn().mockResolvedValue(undefined) };
    return { svc: new AdmissionStagesService(prisma, email as any, notifications as any), prisma, email, notifications };
  };
  const user = { id: 'u1' } as any;

  it('invites to an interview and emails the family', async () => {
    const { svc, prisma, email } = setup(app());
    const at = new Date(Date.now() + 3 * 86_400_000).toISOString();
    await svc.inviteToScreening('s1', 'a1', user, { type: 'interview', at, venue: 'Main hall' });
    const call = prisma.admissionApplication.updateMany.mock.calls[0][0];
    expect(call.where.status.in).toEqual(['PENDING', 'SCREENING']);
    expect(call.data.status).toBe('SCREENING');
    expect(call.data.timeline[0].stage).toBe('SCREENING');
    expect(email.sendAdmissionUpdateEmail).toHaveBeenCalledWith('mum@x.com', expect.stringContaining('interview'), expect.any(String), expect.stringContaining('Main hall'), 'tok', 's1');
  });

  it('refuses a result before any invitation', async () => {
    const { svc } = setup(app());
    await expect(svc.recordScreening('s1', 'a1', user, { result: 'PASSED' })).rejects.toThrow(/first/);
  });

  it('refuses a step that someone else already moved', async () => {
    const { svc } = setup(app({ status: 'SCREENING' }), 0);
    await expect(svc.recordScreening('s1', 'a1', user, { result: 'PASSED' })).rejects.toThrow(/moved on/);
  });

  it('sends an offer with the letter filled in', async () => {
    const { svc, prisma, email } = setup(app({ status: 'SCREENING' }));
    await svc.sendOffer('s1', 'a1', user, { classArmId: 'arm' });
    const data = prisma.admissionApplication.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe('OFFERED');
    expect(data.offerLetter).toContain('Dear Ngozi Okafor');
    expect(data.offerLetter).toContain('JSS 1 A at Beulah for the 2026/2027 session');
    expect(email.sendAdmissionUpdateEmail.mock.calls[0][3]).toContain('Dear Ngozi Okafor');
  });

  it('lets the family accept, and tells the school', async () => {
    const { svc, prisma, notifications } = setup(app({ status: 'OFFERED', offerExpiresAt: new Date(Date.now() + 86_400_000) }));
    const r = await svc.familyRespond('tok', { accept: true });
    expect(r.status).toBe('OFFER_ACCEPTED');
    expect(prisma.admissionApplication.updateMany.mock.calls[0][0].data.timeline[0].stage).toBe('OFFER_ACCEPTED');
    expect(notifications.notifySchoolAdmins).toHaveBeenCalledWith('s1', expect.objectContaining({ title: 'Ada Okafor accepted the offer' }));
  });

  it('refuses an answer after the offer expired', async () => {
    const { svc } = setup(app({ status: 'OFFERED', offerExpiresAt: new Date(Date.now() - 1000) }));
    await expect(svc.familyRespond('tok', { accept: true })).rejects.toThrow(/expired/);
  });
});
