import { memoryStorage } from 'multer';

/**
 * Multer options for a single-file upload. Limits apply while the request is read, so an oversized file
 * or a flood of form fields is refused before it fills server memory (multer answers 413 Payload Too Large).
 */
export function singleUpload(maxMb: number) {
  return {
    storage: memoryStorage(),
    limits: {
      fileSize: maxMb * 1024 * 1024,
      files: 1,
      fields: 20,
      fieldSize: 64 * 1024,
      parts: 25,
      headerPairs: 200,
    },
  };
}
