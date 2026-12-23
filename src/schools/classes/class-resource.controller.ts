import { Body, Controller, Delete, Get, Param, Post, Query, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { ClassResourceService } from './class-resource.service';
import { ClassResourceDto, CreateClassLinkDto, CreateClassResourceDto } from '../dto/class-resource.dto';
import { ResponseDto } from '../../common/dto/response.dto';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { SchoolDataAccessGuard } from '../../common/guards/school-data-access.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { OpenTo, RequirePermission } from '../../common/decorators/permission.decorator';
import { PermissionResource, PermissionType } from '../dto/permission.dto';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { UserWithContext } from '../../auth/types/user-with-context.type';
import { singleUpload } from '../../common/uploads/upload-limits';

/**
 * Class resources: files, links and videos. Admins need the RESOURCES permission; teachers and students
 * pass through to the service, which allows a teacher only their own classes and a student only their class.
 */
@ApiTags('schools')
@Controller('schools/:schoolId/classes/:classId/resources')
@UseGuards(JwtAuthGuard, SchoolDataAccessGuard, PermissionGuard)
@ApiBearerAuth()
export class ClassResourceController {
  constructor(private readonly resources: ClassResourceService) {}

  @Get()
  @RequirePermission(PermissionResource.RESOURCES, PermissionType.READ)
  @OpenTo('TEACHER', 'STUDENT')
  @ApiOperation({ summary: "A class's resources: its own and those shared with its whole level" })
  async list(
    @Param('schoolId') schoolId: string,
    @Param('classId') classId: string,
    @CurrentUser() user: UserWithContext,
    @Query('subjectId') subjectId?: string,
  ): Promise<ResponseDto<ClassResourceDto[]>> {
    return ResponseDto.ok(await this.resources.list(schoolId, classId, user, subjectId || undefined));
  }

  @Post('upload')
  @RequirePermission(PermissionResource.RESOURCES, PermissionType.WRITE)
  @OpenTo('TEACHER')
  @UseInterceptors(FileInterceptor('file', singleUpload(50)))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload a file (document or photo) to a class or its whole level' })
  async upload(
    @Param('schoolId') schoolId: string,
    @Param('classId') classId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: CreateClassResourceDto,
    @CurrentUser() user: UserWithContext,
  ): Promise<ResponseDto<ClassResourceDto>> {
    return ResponseDto.ok(await this.resources.uploadFile(schoolId, classId, file, user, dto), 'Resource added');
  }

  @Post('link')
  @RequirePermission(PermissionResource.RESOURCES, PermissionType.WRITE)
  @OpenTo('TEACHER')
  @ApiOperation({ summary: 'Add a web link or a YouTube video (played inside Schoolbud)' })
  async addLink(
    @Param('schoolId') schoolId: string,
    @Param('classId') classId: string,
    @Body() dto: CreateClassLinkDto,
    @CurrentUser() user: UserWithContext,
  ): Promise<ResponseDto<ClassResourceDto>> {
    return ResponseDto.ok(await this.resources.addLink(schoolId, classId, user, dto), 'Resource added');
  }

  @Get(':resourceId')
  @RequirePermission(PermissionResource.RESOURCES, PermissionType.READ)
  @OpenTo('TEACHER', 'STUDENT')
  @ApiOperation({ summary: 'One resource' })
  async getOne(
    @Param('schoolId') schoolId: string,
    @Param('classId') classId: string,
    @Param('resourceId') resourceId: string,
    @CurrentUser() user: UserWithContext,
  ): Promise<ResponseDto<ClassResourceDto>> {
    return ResponseDto.ok(await this.resources.getOne(schoolId, classId, resourceId, user));
  }

  @Get(':resourceId/download')
  @RequirePermission(PermissionResource.RESOURCES, PermissionType.READ)
  @OpenTo('TEACHER', 'STUDENT')
  @ApiOperation({ summary: 'Download a file (sent through Schoolbud, never as a storage link)' })
  async download(
    @Param('schoolId') schoolId: string,
    @Param('classId') classId: string,
    @Param('resourceId') resourceId: string,
    @CurrentUser() user: UserWithContext,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, name, mimeType } = await this.resources.fileFor(schoolId, classId, resourceId, user);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader('Content-Length', buffer.length);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buffer);
  }

  @Delete(':resourceId')
  @RequirePermission(PermissionResource.RESOURCES, PermissionType.ADMIN)
  @OpenTo('TEACHER')
  @ApiOperation({ summary: 'Remove a resource (admins: any; teachers: their own)' })
  async remove(
    @Param('schoolId') schoolId: string,
    @Param('classId') classId: string,
    @Param('resourceId') resourceId: string,
    @CurrentUser() user: UserWithContext,
  ): Promise<ResponseDto<void>> {
    await this.resources.remove(schoolId, classId, resourceId, user);
    return ResponseDto.ok(undefined, 'Resource removed');
  }
}
