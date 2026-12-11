import { randomUUID } from 'node:crypto';
import { secretFile } from './config.js';
import { type Store } from './store.js';
import { can, fail, dynamicCapabilitiesSchema, type Capability, type Grant, type Principal, type User } from './domain.js';
import { passwordHash, verifyPassword, randomToken, sha256, equal } from './security.js';

// Legacy tokens without authorizationMode remain fixed per-host snapshots.
function tokenScope(row: Record<string, any>) {
  if (row.authorizationMode === 'dynamic_all') {
    const capabilities = dynamicCapabilitiesSchema.safeParse(row.dynamicCapabilities);
    if (!capabilities.success || !Array.isArray(row.grants) || row.grants.length !== 0)
      fail('INVALID_TOKEN_SCOPE', 'Invalid stored dynamic authorization', 401);
    return { tokenGrants: [] as Grant[], tokenDynamicCapabilities: capabilities.data };
  }
  if (row.authorizationMode !== undefined && row.authorizationMode !== 'snapshot')
    fail('INVALID_TOKEN_SCOPE', 'Unknown stored token authorization mode', 401);
  return { tokenGrants: (Array.isArray(row.grants) ? row.grants : []) as Grant[], tokenDynamicCapabilities: undefined };
}
export class Auth {
  constructor(readonly store: Store) {}
  async bootstrap() {
    if (await this.store.col('users').countDocuments() !== 0) return;
    const file = this.store.config.BOOTSTRAP_PASSWORD_FILE;
    if (!file) fail('BOOTSTRAP_REQUIRED', 'Set BOOTSTRAP_PASSWORD_FILE for first startup');
    await this.store.col<User>('users').insertOne({ _id: randomUUID(), username: this.store.config.BOOTSTRAP_USERNAME,
      passwordHash: await passwordHash(secretFile(file)), role: 'admin', enabled: true, grants: [], createdAt: new Date() });
  }
  async user(id: string): Promise<User> {
    const user = await this.store.col<User>('users').findOne({ _id: id, enabled: true });
    if (!user) fail('UNAUTHORIZED', 'Account disabled or not found', 401); return user;
  }
  private principal(user: User, channel: Principal['channel'], expiresAt: Date, extra: Partial<Principal> = {}): Principal {
    return { userId: user._id, username: user.username, role: user.role, grants: user.grants, channel, expiresAt, ...extra };
  }
  async login(username: string, password: string) {
    const user = await this.store.col<User>('users').findOne({ username, enabled: true });
    // Equalize missing-user password work without revealing account existence.
    const valid = await verifyPassword(password, user?.passwordHash ?? `${'0'.repeat(32)}:${'0'.repeat(128)}`);
    if (!user || !valid) fail('UNAUTHORIZED', 'Invalid username or password', 401);
    const raw = randomToken(), csrf = randomToken(), expiresAt = new Date(Date.now() + 8 * 3600_000);
    await this.store.col('login_sessions').insertOne({ _id: sha256(raw), userId: user._id, csrf, expiresAt });
    return { raw, csrf, principal: this.principal(user, 'web', expiresAt, { sessionId: sha256(raw) }) };
  }
  async web(raw?: string, csrf?: string, mutating = false): Promise<Principal> {
    if (!raw) fail('UNAUTHORIZED', 'Login required', 401);
    const row = await this.store.col('login_sessions').findOne({ _id: sha256(raw), expiresAt: { $gt: new Date() } });
    if (!row) fail('UNAUTHORIZED', 'Session expired', 401);
    if (mutating && (!csrf || !equal(csrf, row.csrf))) fail('CSRF', 'Invalid CSRF token', 403);
    return this.principal(await this.user(row.userId), 'web', row.expiresAt, { sessionId: row._id });
  }
  async bearer(raw: string): Promise<Principal> {
    if (!raw || raw.length > 300) fail('UNAUTHORIZED', 'Bearer token required', 401);
    const row = await this.store.col('tokens').findOne({ _id: sha256(raw), revoked: { $ne: true }, audience: { $in: this.store.config.audiences }, expiresAt: { $gt: new Date() } });
    if (!row) fail('UNAUTHORIZED', 'Invalid or expired MCP token', 401);
    return this.principal(await this.user(row.userId), 'mcp', row.expiresAt, { tokenId: row._id, ...tokenScope(row) });
  }
  async refreshPrincipal(p: Principal): Promise<Principal> {
    if (p.expiresAt.getTime() <= Date.now()) fail('UNAUTHORIZED', 'Authorization expired', 401);
    const user = await this.user(p.userId);
    if (p.channel === 'web') {
      if (!await this.store.col('login_sessions').findOne({ _id: p.sessionId, expiresAt: { $gt: new Date() } })) fail('UNAUTHORIZED', 'Session revoked', 401);
    } else {
      const token = await this.store.col('tokens').findOne({ _id: p.tokenId, revoked: { $ne: true }, expiresAt: { $gt: new Date() } });
      if (!token) fail('UNAUTHORIZED', 'Token revoked', 401);
      p = { ...p, ...tokenScope(token) };
    }
    return { ...p, role: user.role, grants: user.grants };
  }
  async validateGrants(p: Principal, grants: Grant[]): Promise<void> {
    if (!grants.length || grants.length > 100) fail('INVALID_GRANTS', 'Select at least one host');
    const seen = new Set<string>();
    for (const g of grants) {
      if (seen.has(g.hostId)) fail('INVALID_GRANTS', 'Duplicate host authorization');
      seen.add(g.hostId);
      const host = await this.store.col('hosts').findOne({ _id: g.hostId, enabled: true });
      if (!host) fail('INVALID_GRANTS', 'Unknown or disabled host');
      if (g.capabilities.includes('exec') && !host.allowExec)
        fail('EXEC_DISABLED', 'Terminal execution is not enabled for this host', 403);
      for (const c of g.capabilities) if (!can(p, g.hostId, c)) fail('FORBIDDEN', 'Cannot grant permissions you do not have', 403);
    }
  }
  validateDynamic(p: Principal, capabilities: Capability[]): void {
    if (p.channel !== 'web' || p.role !== 'admin')
      fail('FORBIDDEN', 'Dynamic all-server grants require a Web administrator', 403);
    if (!dynamicCapabilitiesSchema.safeParse(capabilities).success)
      fail('INVALID_GRANTS', 'Choose 1–3 unique dynamic capabilities', 400);
  }
  async issue(userId: string, grants: Grant[], name: string, expiresAt: Date, extra: Record<string, unknown> = {}) {
    const raw = `rcm_${randomToken()}`;
    await this.store.col('tokens').insertOne({ _id: sha256(raw), userId, name, grants, expiresAt,
      audience: this.store.config.audience, createdAt: new Date(), ...extra });
    return raw;
  }
  async revokeUser(userId: string) {
    await Promise.all(['login_sessions', 'ws_tickets', 'oauth_codes', 'refresh_tokens'].map(c => this.store.col(c).deleteMany({ userId })));
    await this.store.col('tokens').updateMany({ userId }, { $set: { revoked: true } });
  }
}
