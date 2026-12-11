import type { Store } from './store.js';
import { fail } from './domain.js';
export const DEFAULT_UPLOAD_BYTES = 5_000_000_000;
export const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
export const UPLOAD_CHUNK_BASE64 = 4 * Math.ceil(UPLOAD_CHUNK_BYTES / 3);
// A convenience method for ordinary MCP clients; never a whole-file policy.
export const INLINE_UPLOAD_BYTES = 16 * 1024 * 1024;
export const INLINE_UPLOAD_BASE64 = 4 * Math.ceil(INLINE_UPLOAD_BYTES / 3);
export const INLINE_UPLOAD_BODY_LIMIT = 24 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = Number.MAX_SAFE_INTEGER - 1;
export const UPLOAD_IDLE_MS = 15 * 60 * 1000;
export function validUploadLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_UPLOAD_BYTES;
}
export async function getUploadLimit(store: Store): Promise<number> {
  const row = await store.col('settings').findOne({ _id: 'file-transfer' });
  if (!row) return DEFAULT_UPLOAD_BYTES;
  if (!validUploadLimit(row.maxUploadBytes)) fail('UPLOAD_CONFIG_INVALID', 'Invalid configured file upload limit', 503);
  return row.maxUploadBytes;
}
export function checkUploadSize(size: number, limit: number) {
  if (!Number.isSafeInteger(size) || size < 0) fail('UPLOAD_SIZE_INVALID', 'Invalid upload size');
  if (size > limit) fail('FILE_TOO_LARGE', 'Upload exceeds the configured single-file limit of ' + limit + ' bytes', 413);
}
function decodeUploadBytes(data: string, maxBytes: number): Buffer {
  if (data.length > 4 * Math.ceil(maxBytes / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
    fail('UPLOAD_CHUNK_INVALID', 'Invalid Base64 upload data');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > maxBytes || bytes.toString('base64') !== data)
    fail('UPLOAD_CHUNK_INVALID', 'Upload data must be canonical Base64, at most ' + maxBytes + ' decoded bytes');
  return bytes;
}
export function decodeUploadChunk(data: string): Buffer {
  return decodeUploadBytes(data, UPLOAD_CHUNK_BYTES);
}
export function decodeInlineUpload(data: string): Buffer {
  return decodeUploadBytes(data, INLINE_UPLOAD_BYTES);
}
