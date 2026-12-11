import { createHash } from 'node:crypto';
import { fail } from './domain.js';

// MCP image content is base64 on the wire but is delivered to the assistant
// as a native image block, not as a textual terminal transcript.
export const MCP_IMAGE_LIMIT = 4 * 1024 * 1024;
export function identifyImage(bytes: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])))
    return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP')
    return 'image/webp';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)))
    return 'image/gif';
  fail('NOT_IMAGE', 'Only PNG, JPEG, WebP and GIF images can be returned as MCP image content', 415);
}
export function imagePayload(path: string, bytes: Buffer) {
  if (bytes.length > MCP_IMAGE_LIMIT) fail('FILE_TOO_LARGE', 'MCP inline image exceeds 4 MiB; resize locally or use the Web download endpoint', 413);
  const mimeType = identifyImage(bytes);
  return { path, mimeType, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    data_base64: bytes.toString('base64') };
}
