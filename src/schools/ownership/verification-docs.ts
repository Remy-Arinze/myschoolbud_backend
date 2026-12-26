import { VerificationKind } from '@prisma/client';

/** What each document is, in the words people see */
export const DOC_TYPES = {
  CAC_CERTIFICATE: 'CAC certificate',
  STATE_APPROVAL: 'State approval letter',
  PROOF_OF_ADDRESS: 'Proof of address',
  OWNER_ID: 'Owner’s ID (NIN slip, passport or driver’s licence)',
  OWNERSHIP_PROOF: 'Document naming you as proprietor',
  OTHER: 'Other',
} as const;
export type DocType = keyof typeof DOC_TYPES;
export const isDocType = (v: unknown): v is DocType => typeof v === 'string' && v in DOC_TYPES;

const SCHOOL_DOCS: DocType[] = ['CAC_CERTIFICATE', 'STATE_APPROVAL', 'PROOF_OF_ADDRESS'];
const OWNER_DOCS: DocType[] = ['OWNER_ID', 'OWNERSHIP_PROOF'];

/** The checklist for each kind of review; every item must be uploaded before it can be sent */
export function checklist(kind: VerificationKind): DocType[] {
  if (kind === 'SCHOOL') return SCHOOL_DOCS;
  if (kind === 'OWNERSHIP') return OWNER_DOCS;
  return [...SCHOOL_DOCS, ...OWNER_DOCS];
}

/** The owner's own papers stay with the owner and Schoolbud; school staff never see them */
export const OWNER_PRIVATE: DocType[] = ['OWNER_ID', 'OWNERSHIP_PROOF'];

export const MAX_DOC_MB = 5;
export const MAX_DOCS = 12;
/** By the bytes, not the name */
export const DOC_MIMES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

export type CheckEntry = {
  at: string;
  by: string;
  byName: string;
  method: 'CALL' | 'VISIT';
  who: string;
  result: 'CONFIRMED' | 'NOT_CONFIRMED' | 'NO_ANSWER';
  note?: string;
};
