import { BadRequestException } from '@nestjs/common';
import { SchemeOfWorkStatus } from '@prisma/client';

/** Statuses an admin may move a scheme to by hand, and from where. Generation statuses belong to Schoolbud. */
const STATUS_FROM: Partial<Record<SchemeOfWorkStatus, SchemeOfWorkStatus[]>> = {
  [SchemeOfWorkStatus.APPROVED]: [SchemeOfWorkStatus.DRAFT],
  [SchemeOfWorkStatus.PUBLISHED]: [SchemeOfWorkStatus.DRAFT, SchemeOfWorkStatus.APPROVED],
  [SchemeOfWorkStatus.DRAFT]: [SchemeOfWorkStatus.APPROVED, SchemeOfWorkStatus.PUBLISHED],
  [SchemeOfWorkStatus.ARCHIVED]: [
    SchemeOfWorkStatus.DRAFT,
    SchemeOfWorkStatus.APPROVED,
    SchemeOfWorkStatus.PUBLISHED,
    SchemeOfWorkStatus.FAILED,
    SchemeOfWorkStatus.CANCELLED,
  ],
};

export function assertStatusChange(from: SchemeOfWorkStatus, to: SchemeOfWorkStatus, weekCount: number) {
  if (from === to) return;
  const allowed = STATUS_FROM[to];
  if (!allowed) throw new BadRequestException('Schoolbud sets that status itself while a scheme is being written.');
  if (!allowed.includes(from)) {
    const what: Partial<Record<SchemeOfWorkStatus, string>> = {
      QUEUED: 'still waiting to be written',
      VERIFYING: 'still being written',
      GENERATING: 'still being written',
      FAILED: 'failed to generate; set it up again',
      CANCELLED: 'cancelled; set it up again',
      ARCHIVED: 'archived; set up a new one instead',
    };
    throw new BadRequestException(`This scheme is ${what[from] ?? from.toLowerCase()}, so it can't be ${to.toLowerCase()}.`);
  }
  if ((to === SchemeOfWorkStatus.PUBLISHED || to === SchemeOfWorkStatus.APPROVED) && weekCount === 0) {
    throw new BadRequestException('This scheme has no weeks yet, so it can\'t be approved or published.');
  }
}
