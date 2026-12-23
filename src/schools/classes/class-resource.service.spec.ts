import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ClassResourceService, parseYouTube } from './class-resource.service';

const ARM = { id: 'arm1', name: 'A', classLevelId: 'lvl1', classLevel: { name: 'JSS 1' } };

function make(over: any = {}) {
  const prisma: any = {
    classArm: { findFirst: jest.fn().mockImplementation(({ where }: any) => (where.classTeacher ? null : ARM)) },
    class: { findFirst: jest.fn().mockResolvedValue(null) },
    teacher: { findFirst: jest.fn().mockResolvedValue({ id: 't1' }), findMany: jest.fn().mockResolvedValue([]) },
    classTeacher: { findFirst: jest.fn().mockResolvedValue(null) },
    timetablePeriod: { findFirst: jest.fn().mockResolvedValue(null) },
    enrollment: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    subject: { findFirst: jest.fn().mockResolvedValue({ id: 'sub1' }) },
    schoolAdmin: { findMany: jest.fn().mockResolvedValue([]) },
    user: { findMany: jest.fn().mockResolvedValue([]) },
    classResource: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(({ data }: any) => ({ id: 'r1', createdAt: new Date(), updatedAt: new Date(), ...data })),
      delete: jest.fn(),
    },
    ...over,
  };
  const cloud: any = { uploadRawFile: jest.fn().mockResolvedValue({ url: 'https://res.cloudinary.com/x/raw/upload/f.pdf' }), uploadImage: jest.fn().mockResolvedValue({ url: 'https://res.cloudinary.com/x/image/upload/b.jpg' }), deleteImage: jest.fn(), extractPublicId: jest.fn(), deleteRawFile: jest.fn() };
  const notify: any = { notifyUsers: jest.fn().mockResolvedValue(undefined) };
  return { service: new ClassResourceService(prisma, cloud, notify), prisma, cloud };
}

const teacher = { id: 'tu1', role: 'TEACHER' };
const student = { id: 'su1', role: 'STUDENT' };
const admin = { id: 'au1', role: 'SCHOOL_ADMIN' };

describe('parseYouTube', () => {
  it.each([
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=90', 'dQw4w9WgXcQ', 90],
    ['https://youtu.be/dQw4w9WgXcQ?t=1m30s', 'dQw4w9WgXcQ', 90],
    ['https://m.youtube.com/shorts/dQw4w9WgXcQ', 'dQw4w9WgXcQ', null],
    ['https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ', 'dQw4w9WgXcQ', null],
  ])('reads %s', (url, id, start) => expect(parseYouTube(url)).toEqual({ videoId: id, start }));

  it('ignores other sites and broken ids', () => {
    expect(parseYouTube('https://example.com/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(parseYouTube('https://youtube.com/watch?v=short')).toBeNull();
  });
});

describe('ClassResourceService', () => {
  it("shows a class its own resources and its whole level's", async () => {
    const { service, prisma } = make();
    prisma.classTeacher.findFirst.mockResolvedValue({ id: 'ct' });
    await service.list('s1', 'arm1', teacher);
    expect(prisma.classResource.findMany.mock.calls[0][0].where).toEqual({ OR: [{ classArmId: 'arm1' }, { classLevelId: 'lvl1' }] });
  });

  it('lets in a teacher who teaches the class, and refuses one who does not', async () => {
    const { service, prisma } = make();
    await expect(service.list('s1', 'arm1', teacher)).rejects.toBeInstanceOf(ForbiddenException);
    prisma.timetablePeriod.findFirst.mockResolvedValue({ id: 'p1' });
    await expect(service.list('s1', 'arm1', teacher)).resolves.toEqual([]);
  });

  it('lets a student see only their own class, and never add', async () => {
    const { service, prisma } = make();
    await expect(service.list('s1', 'arm1', student)).rejects.toBeInstanceOf(ForbiddenException);
    prisma.enrollment.findFirst.mockResolvedValue({ id: 'e1' });
    await expect(service.list('s1', 'arm1', student)).resolves.toEqual([]);
    await expect(service.addLink('s1', 'arm1', student, { url: 'https://example.com' } as any)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses a class from another school', async () => {
    const { service, prisma } = make();
    prisma.classArm.findFirst.mockResolvedValue(null);
    await expect(service.list('s1', 'arm9', admin)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('turns a YouTube link into a video that starts where the link said, shared with the whole level', async () => {
    const { service, prisma } = make();
    const r = await service.addLink('s1', 'arm1', admin, { url: 'https://youtu.be/dQw4w9WgXcQ?t=45', title: 'How the heart pumps', subjectId: 'sub1', wholeLevel: true } as any);
    const data = prisma.classResource.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ kind: 'VIDEO', videoId: 'dQw4w9WgXcQ', startSeconds: 45, classLevelId: 'lvl1', classArmId: null, subjectId: 'sub1' });
    expect(r.wholeLevel).toBe(true);
  });

  it('keeps an ordinary link as a link, titled by its site', async () => {
    const { service, prisma } = make();
    await service.addLink('s1', 'arm1', admin, { url: 'https://www.bbc.co.uk/bitesize/topics/x' } as any);
    expect(prisma.classResource.create.mock.calls[0][0].data).toMatchObject({ kind: 'LINK', name: 'bbc.co.uk', videoId: null, classArmId: 'arm1' });
  });

  it('refuses a subject from another school and a clip that ends before it starts', async () => {
    const { service, prisma } = make();
    prisma.subject.findFirst.mockResolvedValue(null);
    await expect(service.addLink('s1', 'arm1', admin, { url: 'https://example.com', subjectId: 'x' } as any)).rejects.toBeInstanceOf(BadRequestException);
    prisma.subject.findFirst.mockResolvedValue({ id: 'sub1' });
    await expect(service.addLink('s1', 'arm1', admin, { url: 'https://youtu.be/dQw4w9WgXcQ', startSeconds: 60, endSeconds: 30 } as any)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts photos, and never hands the storage address to the browser', async () => {
    const { service, cloud } = make();
    const file: any = { originalname: 'board.jpg', mimetype: 'image/jpeg', size: 1000, buffer: Buffer.from('x') };
    const r: any = await service.uploadFile('s1', 'arm1', file, admin, {});
    expect(r.fileType).toBe('IMAGE');
    expect(cloud.uploadImage).toHaveBeenCalled();
    expect(cloud.uploadRawFile).not.toHaveBeenCalled();
    expect(JSON.stringify(r)).not.toContain('cloudinary');
  });

  it('lets a teacher remove only what they added', async () => {
    const { service, prisma } = make();
    prisma.classTeacher.findFirst.mockResolvedValue({ id: 'ct' });
    prisma.classResource.findFirst.mockResolvedValue({ id: 'r1', kind: 'LINK', uploadedBy: 'someone-else' });
    await expect(service.remove('s1', 'arm1', 'r1', teacher)).rejects.toBeInstanceOf(ForbiddenException);
    prisma.classResource.findFirst.mockResolvedValue({ id: 'r1', kind: 'LINK', uploadedBy: 'tu1' });
    await service.remove('s1', 'arm1', 'r1', teacher);
    expect(prisma.classResource.delete).toHaveBeenCalledWith({ where: { id: 'r1' } });
  });
});
