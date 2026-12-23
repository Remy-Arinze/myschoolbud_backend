/**
 * Does a document's content match its extension? `detected` is file-type's guess from the first bytes
 * (undefined when there is no signature to read).
 *
 * - Plain text and CSV have no signature: they pass when the bytes look like text (no NULs, valid UTF-8 or Latin-1).
 * - Old Office files (.doc, .xls, .ppt) are one container format, which file-type reports as application/x-cfb.
 * - New Office and OpenDocument files are zip archives; file-type usually names them, sometimes only "zip".
 */
const TEXT_EXT = new Set(['txt', 'csv']);
const CFB_EXT = new Set(['doc', 'xls', 'ppt']);
const ZIP_EXT = new Set(['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp']);

export function looksLikeText(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 64 * 1024);
  if (sample.includes(0)) return false;
  // Control characters other than tab, newline, carriage return and form feed suggest binary
  let odd = 0;
  for (const b of sample) if (b < 32 && b !== 9 && b !== 10 && b !== 13 && b !== 12) odd++;
  return odd <= sample.length * 0.01;
}

export function signatureMatches(ext: string, buffer: Buffer, detected: { mime: string } | undefined, allowedMimes: string[]): boolean {
  const mime = detected?.mime?.toLowerCase();
  if (TEXT_EXT.has(ext)) return !detected && looksLikeText(buffer);
  if (!mime) return false;
  if (CFB_EXT.has(ext) && mime === 'application/x-cfb') return true;
  if (ZIP_EXT.has(ext) && mime === 'application/zip') return true;
  return allowedMimes.includes(mime);
}

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/x-icon', 'image/vnd.microsoft.icon']);

/** Is this really a photo/icon (by its bytes, not its name or claimed type)? `detected` comes from file-type. */
export function isRealImage(detected: { mime: string } | undefined): boolean {
  return !!detected && IMAGE_MIMES.has(detected.mime.toLowerCase());
}
