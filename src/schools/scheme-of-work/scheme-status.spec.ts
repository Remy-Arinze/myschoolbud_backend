import { BadRequestException } from '@nestjs/common';
import { SchemeOfWorkStatus as S } from '@prisma/client';
import { assertStatusChange } from './scheme-status';

describe('assertStatusChange: what an admin may do to a scheme by hand', () => {
  it('publishes a draft or an approved scheme that has weeks', () => {
    expect(() => assertStatusChange(S.DRAFT, S.PUBLISHED, 12)).not.toThrow();
    expect(() => assertStatusChange(S.APPROVED, S.PUBLISHED, 12)).not.toThrow();
    expect(() => assertStatusChange(S.DRAFT, S.APPROVED, 12)).not.toThrow();
  });

  it('refuses to publish or approve a scheme with no weeks', () => {
    expect(() => assertStatusChange(S.DRAFT, S.PUBLISHED, 0)).toThrow(/no weeks/);
    expect(() => assertStatusChange(S.DRAFT, S.APPROVED, 0)).toThrow(/no weeks/);
  });

  it('refuses to publish while it is still being written, or after it failed or was archived', () => {
    for (const from of [S.QUEUED, S.GENERATING, S.VERIFYING, S.FAILED, S.CANCELLED, S.ARCHIVED]) {
      expect(() => assertStatusChange(from, S.PUBLISHED, 12)).toThrow(BadRequestException);
    }
    expect(() => assertStatusChange(S.ARCHIVED, S.PUBLISHED, 12)).toThrow(/archived/);
  });

  it('leaves generation statuses to Schoolbud', () => {
    expect(() => assertStatusChange(S.DRAFT, S.GENERATING, 12)).toThrow(/sets that status itself/);
    expect(() => assertStatusChange(S.DRAFT, S.QUEUED, 12)).toThrow(/sets that status itself/);
  });

  it('can unpublish, and archive from any live or dead state', () => {
    expect(() => assertStatusChange(S.PUBLISHED, S.DRAFT, 12)).not.toThrow();
    expect(() => assertStatusChange(S.FAILED, S.ARCHIVED, 0)).not.toThrow();
    expect(() => assertStatusChange(S.PUBLISHED, S.ARCHIVED, 12)).not.toThrow();
  });

  it('treats a no-op as fine', () => {
    expect(() => assertStatusChange(S.PUBLISHED, S.PUBLISHED, 12)).not.toThrow();
  });
});
