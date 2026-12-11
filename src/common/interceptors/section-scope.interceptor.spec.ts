import { ForbiddenException } from '@nestjs/common';
import { of } from 'rxjs';
import { SectionScopeInterceptor } from './section-scope.interceptor';

function run(req: any) {
  const ctx: any = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => req }) };
  const handled = { called: false };
  new SectionScopeInterceptor().intercept(ctx, { handle: () => ((handled.called = true), of(null)) });
  return handled.called;
}

function adminReq(admin: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const req: any = {
    params: { schoolId: 's1' },
    body: undefined,
    user: { role: 'SCHOOL_ADMIN', currentSchoolId: 's1', schoolAdmins: [{ schoolId: 's1', ...admin }] },
    ...extra,
  };
  // Express 5: query is a getter on the request's prototype
  const query = (extra as any).query ?? {};
  delete req.query;
  Object.defineProperty(Object.getPrototypeOf(req) === Object.prototype ? req : req, 'query', { get: () => query, configurable: true });
  return req;
}

describe('SectionScopeInterceptor', () => {
  it('refuses a scoped admin asking for another section', () => {
    const req = adminReq({ schoolType: 'SECONDARY', role: 'Bursar' }, { query: { schoolType: 'PRIMARY' } });
    expect(() => run(req)).toThrow(ForbiddenException);
  });

  it('refuses another section named in the body', () => {
    const req = adminReq({ schoolType: 'SECONDARY', role: 'Vice principal' }, { body: { schoolType: 'PRIMARY' } });
    expect(() => run(req)).toThrow(ForbiddenException);
  });

  it('fills in the admin section when the request names none', () => {
    const req = adminReq({ schoolType: 'SECONDARY', role: 'Bursar' }, { body: { name: 'x' } });
    expect(run(req)).toBe(true);
    expect(req.query.schoolType).toBe('SECONDARY');
    expect(req.body.schoolType).toBe('SECONDARY');
  });

  it('lets a scoped admin through for their own section', () => {
    const req = adminReq({ schoolType: 'SECONDARY' }, { query: { schoolType: 'secondary' } });
    expect(run(req)).toBe(true);
  });

  it('does not restrict the owner or admins without a section', () => {
    expect(run(adminReq({ schoolType: 'SECONDARY', isOwner: true }, { query: { schoolType: 'PRIMARY' } }))).toBe(true);
    expect(run(adminReq({ schoolType: 'SECONDARY', role: 'school_owner' }, { query: { schoolType: 'PRIMARY' } }))).toBe(true);
    const open = adminReq({ schoolType: null }, { query: {} });
    expect(run(open)).toBe(true);
    expect(open.query.schoolType).toBeUndefined();
  });

  it('ignores teachers and students', () => {
    const req: any = { user: { role: 'TEACHER' }, query: { schoolType: 'PRIMARY' } };
    expect(run(req)).toBe(true);
  });
});
