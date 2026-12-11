import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Operations } from './operations.js';
import type { WebAuth } from './http.js';
import { fail, requireAdmin, hostSchema, sshAddressSchema, grantSchema, dynamicCapabilitiesSchema, publicUser, can, type Host, type User } from './domain.js';
import { passwordHash, seal, sha256 } from './security.js';
import { discoverSshHostFingerprint, validateCredential, type CredentialSecret } from './ssh.js';
import { generateSshEd25519KeyPair } from './ssh-keys.js';
import { getUploadLimit, MAX_UPLOAD_BYTES } from './upload-limits.js';
import { attachmentPolicySchema, DEFAULT_ATTACHMENT_POLICY, getAttachmentPolicy } from './attachment-policy.js';

const credentialSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('privateKey'), privateKey: z.string().min(1).max(65536), passphrase: z.string().max(4096).optional() }),
  z.object({ kind: z.literal('password'), password: z.string().min(1).max(4096) })
]);
export async function registerAdmin(app: FastifyInstance, ops: Operations, web: WebAuth) {
  const { store, auth } = ops, config = store.config;
  const admin = async (req: FastifyRequest, write = false) => { const p = await web(req, write); requireAdmin(p); return p; };
  app.get('/api/hosts', async req => { const p = await web(req); const hosts = await store.col<Host>('hosts').find().sort({ name: 1 }).toArray(); return hosts.filter(h => p.role === 'admin' || can(p, h._id, 'read')); });
  app.post('/api/hosts', async req => {
    const p = await admin(req, true), a = hostSchema.parse(req.body);
    if (a.transport !== 'native' && !await store.col('credentials').findOne({ _id: a.credentialId })) fail('CREDENTIAL_NOT_FOUND', 'Select a saved credential');
    return store.audit(p, 'host_create', { host_id: a._id }, async () => { await store.col('hosts').insertOne({ ...a, revision: 1, createdAt: new Date() }); return { id: a._id }; });
  });
  app.put('/api/hosts/:id', async req => {
    const p = await admin(req, true), { id } = req.params as { id: string };
    const body = z.object({ host: hostSchema, expectedRevision: z.number().int().min(1) }).parse(req.body), a = body.host;
    if (id !== a._id || (a.transport !== 'native' && !await store.col('credentials').findOne({ _id: a.credentialId }))) fail('INVALID_HOST', 'Invalid host ID or credential');
    return store.audit(p, 'host_update', { host_id: id }, async () => {
      const result = await store.col('hosts').updateOne({ _id: id, revision: body.expectedRevision }, { $set: { ...a, updatedAt: new Date() }, $inc: { revision: 1 } });
      if (!result.matchedCount) fail('REVISION_CONFLICT', 'Host was modified; reload before saving', 409);
      if (a.transport === 'ssh') await store.col('agents').deleteOne({ _id: id });
      ops.processes.closeHost(id); ops.agents.drop(id); return { ok: true };
    });
  });
  // First-use SSH trust: read the host key before any user authentication.
  // Admin-only and rate-limited. Never accept a client-supplied password here.
  app.post('/api/ssh/discover-host-key',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async req => {
      await admin(req, true);
      await store.assertAvailable();
      const input = z.object({
        address: sshAddressSchema,
        port: z.number().int().min(1).max(65535)
      }).strict().parse(req.body);
      return { fingerprint: await discoverSshHostFingerprint(input.address, input.port) };
    });
  // Direct SSH can be configured in one operation without a second, separate
  // credential-management step. Validate the host and fingerprint first, then
  // persist an AES-GCM-encrypted password credential and bind it to the host.
  // On insertion/update failure, remove the newly created credential.
  const inlinePasswordHostSchema = z.object({
    host: z.record(z.string(), z.unknown()),
    password: z.string().min(1).max(4096),
    expectedRevision: z.number().int().min(1).optional()
  }).strict();
  async function saveInlinePasswordHost(req: FastifyRequest, id?: string) {
    const p = await admin(req, true);
    const a = inlinePasswordHostSchema.parse(req.body);
    if (id && !a.expectedRevision || !id && a.expectedRevision !== undefined)
      fail('INVALID_HOST_REVISION', 'Revision is required only for existing hosts');
    if ('credentialId' in a.host) fail('INVALID_PASSWORD_HOST', 'Password mode cannot select an existing credential');
    const credentialId = randomUUID();
    const host = hostSchema.parse({ ...a.host, credentialId });
    if (host.transport !== 'ssh') fail('INVALID_PASSWORD_TRANSPORT', 'Inline password is supported only for direct SSH');
    if (id && id !== host._id) fail('INVALID_HOST_ID', 'Host ID cannot be changed');
    validateCredential({ kind: 'password', password: a.password });
    const name = (`${host.name} — ${host.username}@${host.address} (SSH password)`).slice(0, 100);
    return store.audit(p, id ? 'host_password_update' : 'host_password_create', { host_id: host._id }, async () => {
      await store.col('credentials').insertOne({
        _id: credentialId, name, kind: 'password',
        ciphertext: seal(JSON.stringify({ kind: 'password', password: a.password }), config.masterKey, credentialId),
        createdAt: new Date()
      });
      try {
        if (id) {
          const result = await store.col('hosts').updateOne({ _id: id, revision: a.expectedRevision }, {
            $set: { ...host, updatedAt: new Date() }, $inc: { revision: 1 }
          });
          if (!result.matchedCount) fail('REVISION_CONFLICT', 'Host was modified; reload before saving', 409);
        } else {
          await store.col('hosts').insertOne({ ...host, revision: 1, createdAt: new Date() });
        }
      } catch (error) {
        await store.col('credentials').deleteOne({ _id: credentialId });
        throw error;
      }
      if (id) {
        // Changing a Native/relayed host to direct SSH must invalidate its old
        // outbound Agent credentials, just like the existing host-edit route.
        await store.col('agents').deleteOne({ _id: id });
        ops.processes.closeHost(id);
        ops.agents.drop(id);
      }
      // Never return password or decrypted secret to the browser.
      return { id: host._id, credentialId };
    });
  }
  app.post('/api/hosts/with-password', { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async req => saveInlinePasswordHost(req));
  app.put('/api/hosts/:id/with-password', { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async req => saveInlinePasswordHost(req, (req.params as { id: string }).id));
  app.delete('/api/hosts/:id', async req => {
    const p = await admin(req, true), { id } = req.params as { id: string }, a = z.object({ confirmation: z.string() }).parse(req.body);
    if (a.confirmation !== id) fail('CONFIRMATION', 'Confirm the exact host ID');
    return store.audit(p, 'host_delete', { host_id: id }, async () => { ops.processes.closeHost(id); ops.agents.drop(id); await store.col('agents').deleteOne({ _id: id }); await store.col('hosts').deleteOne({ _id: id }); return { ok: true }; });
  });
  app.post('/api/hosts/:id/probe', async req => {
    const p = await web(req, true), { id } = req.params as { id: string };
    try { const result = await ops.call(p, 'host_probe', { host_id: id }); await store.col('hosts').updateOne({ _id: id }, { $set: { lastProbe: { ok: true, at: new Date() } } }); return result; }
    catch (e) { if (can(p, id, 'read')) await store.col('hosts').updateOne({ _id: id }, { $set: { lastProbe: { ok: false, at: new Date() } } }); throw e; }
  });
  app.get('/api/credentials', async req => { await admin(req); return store.col('credentials').find({}, { projection: { ciphertext: 0 } }).toArray(); });
  app.post('/api/credentials', async req => {
    const p = await admin(req, true), a = z.object({ name: z.string().min(1).max(100), secret: credentialSchema }).parse(req.body);
    validateCredential(a.secret as CredentialSecret); const id = randomUUID();
    return store.audit(p, 'credential_create', {}, async () => { await store.col('credentials').insertOne({ _id: id, name: a.name, kind: a.secret.kind, ciphertext: seal(JSON.stringify(a.secret), config.masterKey, id), createdAt: new Date() }); return { id }; });
  });
  app.post('/api/credentials/generate', { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, async req => {
    const p = await admin(req, true);
    await store.assertAvailable();
    const { name } = z.object({ name: z.string().trim().min(1).max(100) }).strict().parse(req.body);
    const id = randomUUID();
    const { privateKey, publicKey, publicKeyFingerprint } = generateSshEd25519KeyPair(id);
    validateCredential({ kind: 'privateKey', privateKey });
    return store.audit(p, 'credential_generate', {}, async () => {
      await store.col('credentials').insertOne({
        _id: id, name, kind: 'privateKey', generated: true, publicKey, publicKeyFingerprint,
        ciphertext: seal(JSON.stringify({ kind: 'privateKey', privateKey }), config.masterKey, id),
        createdAt: new Date()
      });
      return { id, publicKey, publicKeyFingerprint };
    });
  });
  app.put('/api/credentials/:id', async req => {
    const p = await admin(req, true), { id } = req.params as { id: string }, a = z.object({ name: z.string().min(1).max(100), secret: credentialSchema }).parse(req.body);
    validateCredential(a.secret as CredentialSecret);
    return store.audit(p, 'credential_rotate', {}, async () => { const r = await store.col('credentials').updateOne({ _id: id }, { $set: { name: a.name, kind: a.secret.kind, ciphertext: seal(JSON.stringify(a.secret), config.masterKey, id), updatedAt: new Date() }, $unset: { publicKey: '', publicKeyFingerprint: '', generated: '' } }); if (!r.matchedCount) fail('NOT_FOUND', 'Credential not found', 404); const hosts = await store.col('hosts').find({ credentialId: id }).toArray(); hosts.forEach(h => ops.processes.closeHost(h._id)); return { ok: true }; });
  });
  app.delete('/api/credentials/:id', async req => {
    const p = await admin(req, true), { id } = req.params as { id: string };
    if (await store.col('hosts').countDocuments({ credentialId: id })) fail('CREDENTIAL_IN_USE', 'Credential is referenced by a host', 409);
    return store.audit(p, 'credential_delete', {}, async () => { await store.col('credentials').deleteOne({ _id: id }); return { ok: true }; });
  });
  app.get('/api/users', async req => { await admin(req); return (await store.col<User>('users').find().toArray()).map(publicUser); });
  app.post('/api/users', async req => {
    const p = await admin(req, true), a = z.object({ username: z.string().min(1).max(80), password: z.string().min(14).max(256), role: z.enum(['admin', 'operator', 'viewer']), grants: z.array(grantSchema).max(100) }).parse(req.body);
    return store.audit(p, 'user_create', {}, async () => { const id = randomUUID(); await store.col<User>('users').insertOne({ _id: id, username: a.username, passwordHash: await passwordHash(a.password), role: a.role, grants: a.grants, enabled: true, createdAt: new Date() }); return { id }; });
  });
  app.put('/api/users/:id', async req => {
    const p = await admin(req, true), { id } = req.params as { id: string }, a = z.object({ role: z.enum(['admin', 'operator', 'viewer']), grants: z.array(grantSchema).max(100), enabled: z.boolean() }).parse(req.body);
    if (id === p.userId) fail('SELF_CHANGE', 'Use a second administrator to change your own role or grants');
    return store.audit(p, 'user_update', {}, async () => { await store.col('users').updateOne({ _id: id }, { $set: a }); await auth.revokeUser(id); ops.processes.closeUser(id); return { ok: true }; });
  });
  app.get('/api/tokens', async req => { const p = await web(req); return store.col('tokens').find({ userId: p.userId }, { projection: { grants: 1, name: 1, expiresAt: 1, revoked: 1, createdAt: 1, source: 1, authorizationMode: 1, dynamicCapabilities: 1 } }).sort({ createdAt: -1 }).limit(100).toArray(); });
  app.post('/api/tokens', async req => {
    const p = await web(req, true);
    const a = z.object({
      name: z.string().min(1).max(100), days: z.number().int().min(1).max(365).default(30),
      authorizationMode: z.enum(['snapshot', 'dynamic_all']).default('snapshot'),
      grants: z.array(grantSchema).max(100).optional(),
      dynamicCapabilities: dynamicCapabilitiesSchema.optional()
    }).strict().parse(req.body);
    if (a.authorizationMode === 'dynamic_all') {
      if (a.grants?.length || !a.dynamicCapabilities)
        fail('INVALID_GRANTS', 'Dynamic mode requires a capability set and no fixed host grants');
      auth.validateDynamic(p, a.dynamicCapabilities);
    } else {
      if (a.dynamicCapabilities) fail('INVALID_GRANTS', 'Fixed-host tokens cannot contain dynamic permissions');
      await auth.validateGrants(p, a.grants ?? []);
    }
    return store.audit(p, 'token_create', {}, async () => ({
      token: await auth.issue(p.userId, a.authorizationMode === 'dynamic_all' ? [] : a.grants!, a.name,
        new Date(Date.now() + a.days * 86400000),
        { source: 'personal', authorizationMode: a.authorizationMode,
          ...(a.authorizationMode === 'dynamic_all' ? { dynamicCapabilities: a.dynamicCapabilities } : {}) }),
      endpoint: config.audience
    }));
  });
  app.delete('/api/tokens/:id', async req => {
    const p = await web(req, true), { id } = req.params as { id: string };
    return store.audit(p, 'token_revoke', {}, async () => { await store.col('tokens').updateOne({ _id: id, userId: p.userId }, { $set: { revoked: true } }); return { ok: true }; });
  });
  app.get('/api/oauth/clients', async req => { await admin(req); return store.col('oauth_clients').find().toArray(); });
  app.post('/api/oauth/clients', async req => {
    const p = await admin(req, true), a = z.object({ name: z.string().min(1).max(100), redirectUris: z.array(z.string().url().max(2048)).min(1).max(5) }).parse(req.body);
    for (const value of a.redirectUris) { const u = new URL(value); if ((u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) || u.username || u.password || u.hash) fail('REDIRECT_INVALID', 'Use HTTPS or a loopback redirect without credentials or fragment'); }
    return store.audit(p, 'oauth_client_create', {}, async () => { const id = randomUUID(); await store.col('oauth_clients').insertOne({ _id: id, ...a, enabled: true, createdAt: new Date() }); return { client_id: id }; });
  });
  app.delete('/api/oauth/clients/:id', async req => {
    const p = await admin(req, true), { id } = req.params as { id: string };
    return store.audit(p, 'oauth_client_revoke', {}, async () => { await store.col('oauth_clients').updateOne({ _id: id }, { $set: { enabled: false } }); await Promise.all(['tokens', 'refresh_tokens'].map(c => store.col(c).updateMany({ clientId: id }, { $set: { revoked: true } }))); return { ok: true }; });
  });
  app.get('/api/audit', async req => {
    const p = await web(req), q = z.object({ offset: z.coerce.number().int().min(0).max(100000).default(0), length: z.coerce.number().int().min(1).max(100).default(50) }).parse(req.query);
    return store.col('audit_logs').find(p.role === 'admin' ? {} : { userId: p.userId }).sort({ at: -1 }).skip(q.offset).limit(q.length).toArray();
  });
  app.get('/api/settings', async req => { await admin(req); return { version: '0.1.0', endpoint: config.audience, oauthRegistrationHosts: config.oauthRedirectHosts, maintenance: Boolean((await store.col('settings').findOne({ _id: 'maintenance' }))?.enabled), keyFingerprint: sha256(config.masterKey).slice(0, 16), schemaVersion: 1, maxUploadBytes: await getUploadLimit(store), attachmentPolicy: await getAttachmentPolicy(store), defaultAttachmentPolicy: DEFAULT_ATTACHMENT_POLICY }; });
  app.put('/api/settings/attachment-provider', async req => {
    const p = await admin(req, true), policy = attachmentPolicySchema.parse(req.body);
    return store.audit(p, 'attachment_provider_settings_change', {}, async () => {
      await store.col('settings').updateOne({ _id: 'attachment-provider' }, { $set: { policy, updatedAt: new Date() } }, { upsert: true });
      return { attachmentPolicy: policy };
    });
  });
  app.put('/api/settings/file-transfer', async req => {
    const p = await admin(req, true);
    const a = z.object({ maxUploadBytes: z.number().int().min(1).max(MAX_UPLOAD_BYTES) }).strict().parse(req.body);
    return store.audit(p, 'file_transfer_settings_change', {}, async () => {
      await store.col('settings').updateOne({ _id: 'file-transfer' }, { $set: { maxUploadBytes: a.maxUploadBytes, updatedAt: new Date() } }, { upsert: true });
      return { maxUploadBytes: a.maxUploadBytes };
    });
  });
  app.put('/api/settings/maintenance', async req => {
    const p = await admin(req, true), a = z.object({ enabled: z.boolean() }).parse(req.body);
    return store.audit(p, 'maintenance_change', {}, async () => { await store.col('settings').updateOne({ _id: 'maintenance' }, { $set: { enabled: a.enabled } }, { upsert: true }); if (a.enabled) ops.close(); return { ok: true }; });
  });
}
