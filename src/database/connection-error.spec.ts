import { isConnectionError } from './prisma.service';

describe('isConnectionError', () => {
  it('spots a database that could not be reached', () => {
    expect(isConnectionError({ code: 'P1001', message: 'x' })).toBe(true);
    expect(isConnectionError(new Error("Can't reach database server at `1.2.3.4:5433`"))).toBe(true);
    expect(isConnectionError({ code: 'P1017', message: 'Server has closed the connection.' })).toBe(true);
  });
  it('leaves real query errors alone, so they are never retried or hidden', () => {
    expect(isConnectionError({ code: 'P2002', message: 'Unique constraint failed' })).toBe(false);
    expect(isConnectionError(new Error('Unknown field `foo`'))).toBe(false);
    expect(isConnectionError(null)).toBe(false);
  });
});
