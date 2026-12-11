import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

export function secretFile(path: string): string { return readFileSync(resolve(path), 'utf8').trim(); }
export function loadConfig() {
  const e = z.object({
    PUBLIC_URL: z.string().url().default('http://localhost:3100'),
    HOST: z.string().default('127.0.0.1'), PORT: z.coerce.number().int().min(1).max(65535).default(3100),
    MONGO_URI: z.string().default('mongodb://127.0.0.1:27017/remote_commander'),
    MONGO_DB: z.string().regex(/^[a-zA-Z0-9_-]+$/).default('remote_commander'),
    MASTER_KEY_FILE: z.string().min(1), MONGO_PASSWORD_FILE: z.string().optional(),
    BOOTSTRAP_PASSWORD_FILE: z.string().optional(), BOOTSTRAP_USERNAME: z.string().default('admin'),
    REVERSE_PROXY: z.enum(['true', 'false']).default('false'),
    OAUTH_REDIRECT_HOSTS: z.string().default(''),
    SECONDARY_PUBLIC_URL: z.string().default(''),
    WEB_ROOT: z.string().default(resolve('apps/web/dist'))
  }).parse(process.env);
  const publicUrl = new URL(e.PUBLIC_URL);
  if (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash || publicUrl.username || publicUrl.password) throw new Error('PUBLIC_URL must be an origin, without path or credentials');
  if (publicUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname)) throw new Error('Non-loopback PUBLIC_URL must use HTTPS');
  const secondaryUrl = e.SECONDARY_PUBLIC_URL ? new URL(e.SECONDARY_PUBLIC_URL) : undefined;
  if (secondaryUrl && (secondaryUrl.pathname !== '/' || secondaryUrl.search || secondaryUrl.hash ||
    secondaryUrl.username || secondaryUrl.password || secondaryUrl.hostname !== publicUrl.hostname ||
    (secondaryUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(secondaryUrl.hostname))))
    throw new Error('SECONDARY_PUBLIC_URL must be an HTTPS origin on the canonical hostname');
  const allowedOrigins = [...new Set([publicUrl.origin, ...(secondaryUrl ? [secondaryUrl.origin] : [])])];
  const audiences = allowedOrigins.map(origin => origin + '/mcp');
  const masterKey = Buffer.from(secretFile(e.MASTER_KEY_FILE), 'base64');
  if (masterKey.length !== 32) throw new Error('MASTER_KEY_FILE must contain a base64-encoded 32-byte key');
  let mongoUri = e.MONGO_URI;
  if (e.MONGO_PASSWORD_FILE) {
    const uri = new URL(mongoUri); uri.password = secretFile(e.MONGO_PASSWORD_FILE); mongoUri = uri.toString();
  }
  return { ...e, mongoUri, masterKey, origin: publicUrl.origin, audience: `${publicUrl.origin}/mcp`, secure: publicUrl.protocol === 'https:',
    oauthRedirectHosts: e.OAUTH_REDIRECT_HOSTS.split(',').map(s => s.trim()).filter(Boolean),
    allowedOrigins, audiences };
}
export type Config = ReturnType<typeof loadConfig>;

/** Resolve a validated Host header to its exact configured public origin. */
export function publicOriginForHost(config: Config, host?: string): string {
  const origin = config.allowedOrigins.find(value => new URL(value).host === host);
  if (!origin) throw new Error('Unrecognized public Host header');
  return origin;
}
