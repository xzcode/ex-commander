import { createCipheriv, createDecipheriv, randomBytes, createHash, timingSafeEqual, scrypt as scryptCallback } from 'node:crypto';
import { promisify } from 'node:util';
import path from 'node:path';
import { fail } from './domain.js';
const scrypt = promisify(scryptCallback);
export const randomToken = () => randomBytes(32).toString('base64url');
export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const fingerprint = (key: Buffer) => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
export function equal(a: string, b: string): boolean {
  const aa = Buffer.from(a), bb = Buffer.from(b); return aa.length === bb.length && timingSafeEqual(aa, bb);
}
export async function passwordHash(password: string): Promise<string> {
  if (password.length < 14 || password.length > 256) fail('PASSWORD_POLICY', 'Password must contain 14–256 characters');
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await scrypt(password, salt, 64) as Buffer).toString('hex')}`;
}
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  if (password.length > 256) return false;
  const [salt, hash] = encoded.split(':'); if (!salt || !hash) return false;
  return equal((await scrypt(password, salt, 64) as Buffer).toString('hex'), hash);
}
export function seal(value: string, master: Buffer, context: string): string {
  const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', master, iv);
  cipher.setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}
export function unseal(value: string, master: Buffer, context: string): string {
  const [version, iv, tag, data] = value.split('.');
  if (version !== 'v1' || !iv || !tag || !data) fail('INVALID_CIPHERTEXT', 'Invalid encrypted credential');
  const cipher = createDecipheriv('aes-256-gcm', master, Buffer.from(iv, 'base64'));
  cipher.setAAD(Buffer.from(context)); cipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([cipher.update(Buffer.from(data, 'base64')), cipher.final()]).toString('utf8');
}
export function normalizePath(input: string): string {
  if (!input.startsWith('/') || /[\0\r\n]/.test(input)) fail('INVALID_PATH', 'Use an absolute SFTP path without control characters');
  return path.posix.normalize(input);
}
export function isWithin(root: string, candidate: string): boolean {
  root = normalizePath(root); candidate = normalizePath(candidate);
  return root === '/' || candidate === root || candidate.startsWith(`${root.replace(/\/$/, '')}/`);
}
export function exactEdit(text: string, old: string, replacement: string, expected = 1): string {
  if (!old || !Number.isSafeInteger(expected) || expected < 1 || expected > 100) fail('EDIT_ARGUMENT', 'Supply a nonempty exact block and 1–100 expected matches');
  const parts = text.split(old), count = parts.length - 1;
  if (count !== expected) fail('EDIT_CONFLICT', `Expected ${expected} matches; found ${count}`, 409);
  return parts.join(replacement);
}
export function shellQuote(value: string): string { return `'${value.replace(/'/g, `'"'"'`)}'`; }
export function pkce(value: string): string { return createHash('sha256').update(value).digest('base64url'); }
