import { z } from 'zod';

export const capabilities = ['read', 'write', 'exec'] as const;
export type Capability = typeof capabilities[number];
export type Grant = { hostId: string; capabilities: Capability[] };
export type Row = { _id: string; [key: string]: any };
export type User = Row & {
  username: string; passwordHash: string; role: 'admin' | 'operator' | 'viewer';
  enabled: boolean; grants: Grant[];
};
export type Principal = {
  userId: string; username: string; role: User['role']; grants: Grant[];
  channel: 'web' | 'mcp'; tokenId?: string; sessionId?: string;
  tokenGrants?: Grant[]; tokenDynamicCapabilities?: Capability[]; expiresAt: Date;
};
export type Host = Row & {
  name: string; address: string; port: number; username: string; credentialId?: string;
  transport?: 'ssh' | 'agent' | 'native';
  fingerprint?: string; platform: 'linux' | 'windows' | 'macos'; roots: string[];
  enabled: boolean; allowExec: boolean; tags: string[]; revision: number;
};
export const idSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
export const sshAddressSchema = z.string().min(1).max(253).regex(/^[a-zA-Z0-9.:[\]_-]+$/);
export const hostSchema = z.object({
  _id: idSchema, name: z.string().min(1).max(100),
  address: sshAddressSchema,
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().min(1).max(80), credentialId: idSchema.optional(),
  transport: z.enum(['ssh', 'agent', 'native']).default('ssh'),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}=?$/).optional(),
  platform: z.enum(['linux', 'windows', 'macos']).default('linux'),
  roots: z.array(z.string().min(1).max(1024).refine(p => p.startsWith('/') && !p.includes('\0'), 'Use absolute SFTP paths')).min(1).max(20),
  enabled: z.boolean().default(true), allowExec: z.boolean().default(false),
  tags: z.array(z.string().max(40)).max(20).default([])
}).strict().superRefine((host, context) => {
  if (host.transport !== 'native' && (!host.credentialId || !host.fingerprint)) context.addIssue({ code: 'custom', message: 'SSH hosts require a credential and pinned host fingerprint' });
});
export const grantSchema = z.object({ hostId: idSchema, capabilities: z.array(z.enum(capabilities)).min(1) });
export const dynamicCapabilitiesSchema = z.array(z.enum(capabilities)).min(1).max(3)
  .refine(values => new Set(values).size === values.length, 'Duplicate dynamic capability');
export type AuthorizationMode = 'snapshot' | 'dynamic_all';
export class AppError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); }
}
export function fail(code: string, message: string, status = 400): never { throw new AppError(code, message, status); }
export function requireAdmin(p: Principal): void {
  if (p.channel !== 'web' || p.role !== 'admin') fail('FORBIDDEN', 'Web administrator access required', 403);
}
export function can(p: Principal, hostId: string, capability: Capability): boolean {
  const userAllowed = p.role === 'admin' || p.grants.some(g => g.hostId === hostId && g.capabilities.includes(capability));
  const roleAllowed = p.role !== 'viewer' || capability === 'read';
  // Dynamic grants are intentionally restricted to admin-owned MCP tokens.
  // They never alter Web permissions, and the host's enabled/allowExec checks still apply.
  const dynamicAllowed = p.role === 'admin' && p.tokenDynamicCapabilities?.includes(capability);
  const tokenAllowed = p.channel === 'web' ||
    Boolean(dynamicAllowed || p.tokenGrants?.some(g => g.hostId === hostId && g.capabilities.includes(capability)));
  return userAllowed && roleAllowed && tokenAllowed && p.expiresAt.getTime() > Date.now();
}
export const ownerKey = (p: Principal): string => `${p.userId}:${p.channel === 'web' ? 'web' : p.tokenId}`;
export function publicUser(u: User) { const { passwordHash, ...rest } = u; return rest; }
