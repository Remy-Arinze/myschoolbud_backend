import { SetMetadata } from '@nestjs/common';
import { PermissionResource, PermissionType } from '../../schools/dto/permission.dto';

export const PERMISSION_KEY = 'permission';

/**
 * Decorator to specify required permission for a route
 * @param resource The resource area (e.g., STUDENTS, STAFF)
 * @param type The permission type (READ, WRITE, ADMIN)
 */
export const RequirePermission = (resource: PermissionResource, type: PermissionType) =>
  SetMetadata(PERMISSION_KEY, { resource, type });

export const OPEN_TO_KEY = 'openToRoles';

/**
 * Routes guarded by RequirePermission are for school admins. Mark the ones teachers or students
 * also use; their service then decides what each of them may see or change (their own classes,
 * their own results). Anything not marked refuses teachers and students.
 */
export const OpenTo = (...roles: Array<'TEACHER' | 'STUDENT'>) => SetMetadata(OPEN_TO_KEY, roles);
