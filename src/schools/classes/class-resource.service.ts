import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { PrismaService } from '../../database/prisma.service';
import { ClassResourceDto, CreateClassLinkDto, CreateClassResourceDto, ResourceKind } from '../dto/class-resource.dto';
import { CloudinaryService } from '../../storage/cloudinary/cloudinary.service';
import { safeResolvePath } from '../../common/utils/path-traversal';
import { NotificationService } from '../../notification/notification.service';
import { plainFileLabel } from '../../notification/notification-text';

/** Who is asking: admins have already passed the permission guard; teachers and students are checked here. */
export interface ResourceViewer {
  id: string;
  role: string;
}

/** The class a resource request is about: an arm (primary/secondary) or a tertiary class. */
type Target =
  | { kind: 'arm'; armId: string; levelId: string; label: string; levelName: string }
  | { kind: 'class'; classId: string; label: string };

const MAX_FILE = 50 * 1024 * 1024;
const ALLOWED_MIME = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'text/csv',
  // Photos of a board, a diagram, a worked example
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

/** A YouTube address in any common form -> its video id and start time, else null. */
export function parseYouTube(raw: string): { videoId: string; start: number | null } | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\.|^m\./, '');
  let id: string | null = null;
  if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0] || null;
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com' || host === 'music.youtube.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else {
      const m = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/?#]+)/);
      id = m ? m[1] : null;
    }
  }
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  const t = u.searchParams.get('t') ?? u.searchParams.get('start');
  return { videoId: id, start: t ? parseTime(t) : null };
}

/** "90", "90s", "1m30s", "1h2m3s" -> seconds */
function parseTime(t: string): number | null {
  if (/^\d+$/.test(t)) return Number(t);
  const m = t.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (!m || !m[0]) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

@Injectable()
export class ClassResourceService {
  private readonly logger = new Logger(ClassResourceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinaryService: CloudinaryService,
    private readonly notificationService: NotificationService,
  ) {}

  // ---------- who may do what ----------

  private isAdmin(viewer: ResourceViewer) {
    return viewer.role === 'SCHOOL_ADMIN' || viewer.role === 'SUPER_ADMIN';
  }

  /** The arm or tertiary class behind the id in the address, checked against the school. */
  private async target(schoolId: string, classId: string): Promise<Target> {
    const [arm, cls] = await Promise.all([
      this.prisma.classArm.findFirst({
        where: { id: classId, classLevel: { schoolId } },
        select: { id: true, name: true, classLevelId: true, classLevel: { select: { name: true } } },
      }),
      this.prisma.class.findFirst({ where: { id: classId, schoolId }, select: { id: true, name: true } }),
    ]);
    if (arm) {
      return { kind: 'arm', armId: arm.id, levelId: arm.classLevelId, label: `${arm.classLevel.name} ${arm.name}`.trim(), levelName: arm.classLevel.name };
    }
    if (cls) return { kind: 'class', classId: cls.id, label: cls.name };
    throw new NotFoundException('Class not found');
  }

  /** A teacher who teaches this class: form/class teacher, a subject teacher, or on its timetable (one round). */
  private async teaches(userId: string, schoolId: string, t: Target): Promise<boolean> {
    const teacher = { userId, schoolId };
    const where = t.kind === 'arm' ? { classArmId: t.armId } : { classId: t.classId };
    const [assigned, onTimetable, formTeacher] = await Promise.all([
      this.prisma.classTeacher.findFirst({ where: { teacher, ...where }, select: { id: true } }),
      this.prisma.timetablePeriod.findFirst({ where: { teacher, ...where }, select: { id: true } }),
      t.kind === 'arm' ? this.prisma.classArm.findFirst({ where: { id: t.armId, classTeacher: teacher }, select: { id: true } }) : null,
    ]);
    return !!(assigned || onTimetable || formTeacher);
  }

  private async inClass(userId: string, schoolId: string, t: Target): Promise<boolean> {
    const e = await this.prisma.enrollment.findFirst({
      where: {
        schoolId,
        isActive: true,
        student: { userId },
        ...(t.kind === 'arm' ? { classArmId: t.armId } : { classId: t.classId }),
      },
      select: { id: true },
    });
    return !!e;
  }

  private async assertCanRead(viewer: ResourceViewer, schoolId: string, t: Target) {
    if (this.isAdmin(viewer)) return;
    if (viewer.role === 'TEACHER' && (await this.teaches(viewer.id, schoolId, t))) return;
    if (viewer.role === 'STUDENT' && (await this.inClass(viewer.id, schoolId, t))) return;
    throw new ForbiddenException('You can only see resources for your own classes.');
  }

  private async assertCanAdd(viewer: ResourceViewer, schoolId: string, t: Target) {
    if (this.isAdmin(viewer)) return;
    if (viewer.role === 'TEACHER' && (await this.teaches(viewer.id, schoolId, t))) return;
    throw new ForbiddenException('Only teachers of this class and school admins can add resources.');
  }

  /** What this class can see: its own, plus everything shared with its whole level. */
  private scope(t: Target) {
    return t.kind === 'arm' ? { OR: [{ classArmId: t.armId }, { classLevelId: t.levelId }] } : { classId: t.classId };
  }

  // ---------- reading ----------

  async list(schoolId: string, classId: string, viewer: ResourceViewer, subjectId?: string): Promise<ClassResourceDto[]> {
    const t = await this.target(schoolId, classId);
    await this.assertCanRead(viewer, schoolId, t);
    const rows = await this.prisma.classResource.findMany({
      where: { ...this.scope(t), ...(subjectId ? { subjectId } : {}) },
      include: { subject: { select: { name: true } }, classLevel: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    const names = await this.uploaderNames(rows.map((r) => r.uploadedBy));
    return rows.map((r) => this.toDto(r, viewer, names.get(r.uploadedBy)));
  }

  /** One resource this class can see (its own or its level's), else 404. */
  private async findVisible(schoolId: string, classId: string, resourceId: string, viewer: ResourceViewer) {
    const t = await this.target(schoolId, classId);
    await this.assertCanRead(viewer, schoolId, t);
    const r = await this.prisma.classResource.findFirst({
      where: { id: resourceId, ...this.scope(t) },
      include: { subject: { select: { name: true } }, classLevel: { select: { name: true } } },
    });
    if (!r) throw new NotFoundException('Resource not found');
    return { r, t };
  }

  async getOne(schoolId: string, classId: string, resourceId: string, viewer: ResourceViewer): Promise<ClassResourceDto> {
    const { r } = await this.findVisible(schoolId, classId, resourceId, viewer);
    const names = await this.uploaderNames([r.uploadedBy]);
    return this.toDto(r, viewer, names.get(r.uploadedBy));
  }

  /** The file's bytes, through us: the storage address is never handed to the browser. */
  async fileFor(schoolId: string, classId: string, resourceId: string, viewer: ResourceViewer) {
    const { r } = await this.findVisible(schoolId, classId, resourceId, viewer);
    if (r.kind !== 'FILE' || !r.filePath) throw new BadRequestException('This resource is a link, not a file.');
    let buffer: Buffer;
    if (/^https?:\/\//.test(r.filePath)) {
      const res = await fetch(r.filePath);
      if (!res.ok) throw new NotFoundException('The file could not be found in storage.');
      buffer = Buffer.from(await res.arrayBuffer());
    } else {
      // Files saved on disk before cloud storage
      const safe = safeResolvePath(process.cwd(), r.filePath);
      if (!fs.existsSync(safe)) throw new NotFoundException('The file could not be found.');
      buffer = fs.readFileSync(safe);
    }
    return { buffer, name: r.name, mimeType: r.mimeType || 'application/octet-stream' };
  }

  // ---------- adding ----------

  async uploadFile(
    schoolId: string,
    classId: string,
    file: Express.Multer.File,
    viewer: ResourceViewer,
    dto: CreateClassResourceDto = {},
  ): Promise<ClassResourceDto> {
    if (!file) throw new BadRequestException('Choose a file to upload.');
    if (file.size > MAX_FILE) throw new BadRequestException('Files can be up to 50 MB.');
    if (!ALLOWED_MIME.has(file.mimetype)) {
      throw new BadRequestException('That file type is not supported. Use PDF, Word, Excel, PowerPoint, text, CSV or a photo (JPG, PNG, WebP, GIF).');
    }
    const t = await this.target(schoolId, classId);
    const [, placement] = await Promise.all([this.assertCanAdd(viewer, schoolId, t), this.placement(schoolId, t, dto)]);

    const folder = t.kind === 'arm' ? `schools/${schoolId}/class-arms/${t.armId}/resources` : `schools/${schoolId}/classes/${t.classId}/resources`;
    // Photos go through image storage (checked as images); documents through raw storage (signature-checked)
    const isImage = file.mimetype.startsWith('image/');
    const { url } = isImage
      ? await this.cloudinaryService.uploadImage(file, folder, `resource-${uuidv4()}`)
      : await this.cloudinaryService.uploadRawFile(file, folder, `resource-${uuidv4()}`);
    const created = await this.prisma.classResource.create({
      data: {
        schoolId,
        kind: 'FILE',
        name: file.originalname,
        fileName: `${uuidv4()}${path.extname(file.originalname)}`,
        filePath: url,
        fileSize: file.size,
        mimeType: file.mimetype,
        fileType: this.fileType(file.mimetype),
        description: dto.description ?? null,
        topic: dto.topic ?? null,
        ...placement,
        uploadedBy: viewer.id,
      },
      include: { subject: { select: { name: true } }, classLevel: { select: { name: true } } },
    });
    void this.tellStudents(schoolId, t, created.id, plainFileLabel(file.originalname), placement.classLevelId != null);
    return this.toDto(created, viewer, await this.nameOf(viewer.id));
  }

  async addLink(schoolId: string, classId: string, viewer: ResourceViewer, dto: CreateClassLinkDto): Promise<ClassResourceDto> {
    const t = await this.target(schoolId, classId);
    const [, placement] = await Promise.all([this.assertCanAdd(viewer, schoolId, t), this.placement(schoolId, t, dto)]);
    const yt = parseYouTube(dto.url);
    const start = dto.startSeconds ?? yt?.start ?? null;
    const end = dto.endSeconds ?? null;
    if (yt && start != null && end != null && end <= start) throw new BadRequestException('The end time must be after the start time.');
    const kind: ResourceKind = yt ? 'VIDEO' : 'LINK';
    const title = dto.title || (yt ? 'Video' : new URL(dto.url).hostname.replace(/^www\./, ''));
    const created = await this.prisma.classResource.create({
      data: {
        schoolId,
        kind,
        name: title,
        fileType: kind,
        url: dto.url,
        videoId: yt?.videoId ?? null,
        startSeconds: yt ? start : null,
        endSeconds: yt ? end : null,
        description: dto.description ?? null,
        topic: dto.topic ?? null,
        ...placement,
        uploadedBy: viewer.id,
      },
      include: { subject: { select: { name: true } }, classLevel: { select: { name: true } } },
    });
    void this.tellStudents(schoolId, t, created.id, title, placement.classLevelId != null);
    return this.toDto(created, viewer, await this.nameOf(viewer.id));
  }

  /** Where it goes (this arm or the whole level) and its subject, checked against the school. */
  private async placement(schoolId: string, t: Target, dto: CreateClassResourceDto) {
    if (dto.subjectId) {
      const subject = await this.prisma.subject.findFirst({ where: { id: dto.subjectId, schoolId }, select: { id: true } });
      if (!subject) throw new BadRequestException('That subject is not in this school.');
    }
    const subjectId = dto.subjectId ?? null;
    if (t.kind === 'class') return { classId: t.classId, classArmId: null, classLevelId: null, subjectId };
    return dto.wholeLevel
      ? { classId: null, classArmId: null, classLevelId: t.levelId, subjectId }
      : { classId: null, classArmId: t.armId, classLevelId: null, subjectId };
  }

  /** The students who can now see it: this arm's, or every arm of the level. Never blocks the upload. */
  private async tellStudents(schoolId: string, t: Target, resourceId: string, label: string, wholeLevel: boolean) {
    try {
      const enrollments = await this.prisma.enrollment.findMany({
        where: {
          schoolId,
          isActive: true,
          ...(t.kind === 'class' ? { classId: t.classId } : wholeLevel ? { classArm: { classLevelId: t.levelId } } : { classArmId: t.armId }),
        },
        select: { student: { select: { userId: true } } },
      });
      const ids = [...new Set(enrollments.map((e) => e.student?.userId).filter((id): id is string => !!id))];
      if (!ids.length) return;
      await this.notificationService.notifyUsers(ids, {
        schoolId,
        role: 'STUDENT',
        type: 'RESOURCE_UPLOADED',
        title: 'New resource',
        subtitle: label,
        body: `${label} was added to your class resources.`,
        link: '/dashboard/student/resources',
        metadata: { resourceId },
      });
    } catch (e) {
      this.logger.warn(`Resource notification failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  // ---------- removing ----------

  /** Admins remove anything; a teacher removes what they added. */
  async remove(schoolId: string, classId: string, resourceId: string, viewer: ResourceViewer): Promise<void> {
    const { r } = await this.findVisible(schoolId, classId, resourceId, viewer);
    if (!this.isAdmin(viewer) && r.uploadedBy !== viewer.id) {
      throw new ForbiddenException('Only the teacher who added this, or a school admin, can remove it.');
    }
    if (r.kind === 'FILE' && r.filePath) {
      if (/^https?:\/\//.test(r.filePath)) {
        const publicId = this.cloudinaryService.extractPublicId(r.filePath);
        if (publicId) {
          const drop = r.fileType === 'IMAGE' ? this.cloudinaryService.deleteImage(publicId) : this.cloudinaryService.deleteRawFile(publicId);
          await drop.catch((e) => this.logger.warn(`Storage delete failed: ${e?.message ?? e}`));
        }
      } else {
        try {
          const safe = safeResolvePath(process.cwd(), r.filePath);
          if (fs.existsSync(safe)) fs.unlinkSync(safe);
        } catch (e) {
          this.logger.warn(`Local file delete failed: ${e instanceof Error ? e.message : e}`);
        }
      }
    }
    await this.prisma.classResource.delete({ where: { id: r.id } });
  }

  // ---------- helpers ----------

  private fileType(mime: string): string {
    if (mime.startsWith('image/')) return 'IMAGE';
    if (mime === 'application/pdf') return 'PDF';
    if (mime.includes('wordprocessingml') || mime === 'application/msword') return 'DOCX';
    if (mime.includes('spreadsheetml') || mime === 'application/vnd.ms-excel' || mime === 'text/csv') return 'XLSX';
    if (mime.includes('presentationml') || mime === 'application/vnd.ms-powerpoint') return 'PPTX';
    if (mime === 'text/plain') return 'TXT';
    return 'OTHER';
  }

  private async nameOf(userId: string) {
    return (await this.uploaderNames([userId])).get(userId);
  }

  /** Display names in bulk: admin, then teacher, then the account email. */
  private async uploaderNames(userIds: string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    const ids = [...new Set(userIds.filter(Boolean))];
    if (!ids.length) return names;
    const [admins, teachers, users] = await Promise.all([
      this.prisma.schoolAdmin.findMany({ where: { userId: { in: ids } }, select: { userId: true, firstName: true, lastName: true } }),
      this.prisma.teacher.findMany({ where: { userId: { in: ids } }, select: { userId: true, firstName: true, lastName: true } }),
      this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, email: true } }),
    ]);
    for (const u of users) names.set(u.id, u.email || 'Unknown');
    for (const p of [...teachers, ...admins]) {
      const n = `${p.firstName} ${p.lastName}`.trim();
      if (n) names.set(p.userId, n);
    }
    return names;
  }

  private toDto(r: any, viewer: ResourceViewer, uploaderName?: string): ClassResourceDto {
    return {
      id: r.id,
      kind: (r.kind ?? 'FILE') as ResourceKind,
      name: r.name,
      fileType: r.fileType,
      fileSize: r.fileSize ?? null,
      mimeType: r.mimeType ?? null,
      description: r.description ?? null,
      url: r.kind === 'FILE' ? null : (r.url ?? null),
      videoId: r.videoId ?? null,
      startSeconds: r.startSeconds ?? null,
      endSeconds: r.endSeconds ?? null,
      subjectId: r.subjectId ?? null,
      subjectName: r.subject?.name ?? null,
      topic: r.topic ?? null,
      wholeLevel: !!r.classLevelId,
      classLevelName: r.classLevel?.name ?? null,
      classId: r.classId ?? null,
      classArmId: r.classArmId ?? null,
      uploadedBy: r.uploadedBy,
      uploadedByName: uploaderName ?? 'Unknown',
      canDelete: this.isAdmin(viewer) || r.uploadedBy === viewer.id,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }
}
