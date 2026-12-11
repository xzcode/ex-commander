import { randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Operations } from './operations.js';
import type { WebAuth } from './http.js';
import { fail, idSchema, hostSchema, requireAdmin } from './domain.js';
import { randomToken, seal, sha256, unseal } from './security.js';
import { validateCredential } from './ssh.js';

type Pairing = {
  _id: string;
  state: 'invited' | 'requested' | 'approving' | 'approved' | 'completed' | 'rejected';
  label: string; createdBy: string; createdAt: Date; expiresAt: Date;
  secretHash: string; hostId: string;
  claimHash?: string; pinHash?: string; privateKeyCiphertext?: string;
  device?: { name: string; platform: 'linux' | 'macos' | 'windows'; username: string; sshPort: number;
    fingerprint?: string; root: string; mode?: 'native' | 'agent' };
  tokenCiphertext?: string; approvedAt?: Date; completedAt?: Date;
};
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const deviceSchema = z.object({
  id: z.string().uuid(), inviteToken: z.string().regex(tokenPattern),
  name: z.string().trim().min(1).max(80),
  platform: z.enum(['linux', 'macos', 'windows']),
  username: z.string().min(1).max(80).regex(/^[^\s\x00-\x1f]+$/),
  mode: z.enum(['agent', 'native']).default('agent'),
  sshPort: z.number().int().min(1).max(65535),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}=?$/).optional(),
  root: z.string().min(1).max(1024).refine(v => v.startsWith('/') && !/[\0\r\n]/.test(v)),
  privateKey: z.string().min(100).max(16000).optional()
}).strict();
const claimSchema = z.object({ id: z.string().uuid(), claimToken: z.string().regex(tokenPattern) }).strict();
const publicRow = (p: Pairing) => ({
  id: p._id, label: p.label, hostId: p.hostId, state: p.expiresAt.getTime() <= Date.now() && p.state !== 'completed' ? 'expired' : p.state,
  createdAt: p.createdAt, expiresAt: p.expiresAt, device: p.device, approvedAt: p.approvedAt, completedAt: p.completedAt
});
const keyForPin = (pin: string, key: Buffer): string => sha256(Buffer.concat([key, Buffer.from(':pair-code:' + pin)]));
export async function registerPairing(app: FastifyInstance, ops: Operations, web: WebAuth) {
  const { store, agents } = ops;
  const records = () => store.col<Pairing & { [key: string]: any }>('pairings');
  const admin = async (req: FastifyRequest, write = false) => {
    const p = await web(req, write); requireAdmin(p); return p;
  };
  app.get('/api/pairings', async req => {
    await admin(req);
    const rows = await records().find({}, { projection: {
      _id: 1, state: 1, label: 1, hostId: 1, createdAt: 1, expiresAt: 1, device: 1, approvedAt: 1, completedAt: 1
    } }).sort({ createdAt: -1 }).limit(40).toArray();
    return rows.map(publicRow);
  });
  app.post('/api/pairings', { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, async req => {
    const p = await admin(req, true);
    await store.assertAvailable();
    const { name } = z.object({ name: z.string().trim().min(1).max(80) }).strict().parse(req.body);
    const pending = await records().countDocuments({ state: { $in: ['invited', 'requested', 'approved'] }, expiresAt: { $gt: new Date() } });
    if (pending >= 15) fail('PAIR_LIMIT', 'Too many outstanding invitations. Cancel unused links first.', 429);
    const id = randomUUID(), inviteToken = randomToken(), hostId = 'linked-' + randomUUID().replaceAll('-', '').slice(0, 20);
    const expiresAt = new Date(Date.now() + 15 * 60000);
    return store.audit(p, 'pair_invitation_create', {}, async () => {
      await records().insertOne({ _id: id, label: name, hostId, secretHash: sha256(inviteToken),
        state: 'invited', createdBy: p.userId, createdAt: new Date(), expiresAt });
      // The invitation secret stays in the URL fragment; it is not sent in HTTP access logs or referrers.
      return { id, expiresAt, invitationUrl: store.config.origin + '/pair/#' + id + '.' + inviteToken };
    });
  });
  app.post('/api/pairings/:id/reject', async req => {
    const p = await admin(req, true), { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return store.audit(p, 'pair_invitation_reject', {}, async () => {
      const r = await records().updateOne({ _id: id, state: { $in: ['invited', 'requested'] } },
        { $set: { state: 'rejected' }, $unset: { privateKeyCiphertext: '', claimHash: '', pinHash: '', secretHash: '' } });
      if (!r.matchedCount) fail('PAIR_STATE', 'Invitation cannot be rejected in this state', 409);
      return { ok: true };
    });
  });
  app.post('/agent/pair/request', { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async req => {
    await store.assertAvailable();
    const { id, inviteToken, privateKey, ...device } = deviceSchema.parse(req.body);
    if (device.mode === 'agent') {
      if (!privateKey || !device.fingerprint) fail('PAIR_SSH_REQUIRED', 'Legacy relay requires a key and fingerprint', 400);
      validateCredential({ kind: 'privateKey', privateKey });
    }
    const claimToken = randomToken(), verificationCode = String(randomInt(100000, 1000000));
    const result = await records().findOneAndUpdate({
      _id: id, secretHash: sha256(inviteToken), state: 'invited', expiresAt: { $gt: new Date() }
    }, { $set: {
      state: 'requested', claimHash: sha256(claimToken), pinHash: keyForPin(verificationCode, store.config.masterKey),
      ...(privateKey ? { privateKeyCiphertext: seal(privateKey, store.config.masterKey, id) } : {}), device, requestedAt: new Date()
    } }, { returnDocument: 'after' });
    if (!result) fail('PAIR_INVALID', 'Invitation expired, already used, or invalid', 401);
    return { id, claimToken, verificationCode, state: 'requested' };
  });
  app.post('/agent/pair/status', { config: { rateLimit: { max: 90, timeWindow: '1 minute' } } }, async req => {
    const { id, claimToken } = claimSchema.parse(req.body);
    const record = await records().findOne({ _id: id, claimHash: sha256(claimToken) });
    if (!record || record.expiresAt.getTime() <= Date.now()) fail('PAIR_INVALID', 'Pairing session expired or invalid', 401);
    if (record.state === 'requested' || record.state === 'approving') return { state: 'pending' };
    if (record.state === 'rejected') fail('PAIR_REJECTED', 'Pairing request was rejected', 403);
    if (record.state === 'completed') return { state: 'completed', hostId: record.hostId };
    if (record.state !== 'approved' || !record.tokenCiphertext) fail('PAIR_STATE', 'Invalid pairing state', 409);
    // Deliver the permanent Agent credential once, and never expose it to the admin browser.
    const result = await records().findOneAndUpdate({ _id: id, claimHash: sha256(claimToken), state: 'approved' },
      { $set: { state: 'completed', completedAt: new Date() }, $unset: { tokenCiphertext: '', privateKeyCiphertext: '', secretHash: '', pinHash: '' } },
      { returnDocument: 'before' });
    if (!result?.tokenCiphertext) return { state: 'completed', hostId: record.hostId };
    return { state: 'approved', hostId: record.hostId, agentToken: unseal(result.tokenCiphertext, store.config.masterKey, id) };
  });
  app.post('/api/pairings/:id/approve', { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, async req => {
    const p = await admin(req, true), { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { verificationCode } = z.object({ verificationCode: z.string().regex(/^\d{6}$/) }).strict().parse(req.body);
    await store.assertAvailable();
    const record = await records().findOne({ _id: id, state: 'requested', expiresAt: { $gt: new Date() } });
    if (!record?.device || (record.device.mode !== 'native' && !record.privateKeyCiphertext) || record.pinHash !== keyForPin(verificationCode, store.config.masterKey))
      fail('PAIR_VERIFICATION', 'Pairing code is incorrect, expired, or already confirmed', 403);
    const pinned = await records().updateOne({ _id: id, state: 'requested' }, { $set: { state: 'approving' } });
    if (!pinned.matchedCount) fail('PAIR_STATE', 'Pairing already being approved', 409);
    const credentialId = randomUUID(), agentToken = randomToken(), now = new Date();
    let credentialCreated = false, agentCreated = false, hostCreated = false;
    try {
      const privateKey = record.privateKeyCiphertext ? unseal(record.privateKeyCiphertext, store.config.masterKey, id) : undefined;
      const credentials = store.col('credentials');
      const host = hostSchema.parse({
        _id: record.hostId, name: record.label, transport: record.device.mode === 'native' ? 'native' : 'agent',
        address: '127.0.0.1', port: record.device.sshPort,
        username: record.device.username,
        ...(record.device.mode === 'native' ? {} : { credentialId, fingerprint: record.device.fingerprint }),
        platform: record.device.platform, roots: [record.device.root],
        enabled: true, allowExec: false, tags: ['quick-paired']
      });
      await store.audit(p, 'pair_invitation_approve', { host_id: record.hostId }, async () => {
        if (privateKey) {
          await credentials.insertOne({ _id: credentialId, name: 'Paired key for ' + record.label,
            kind: 'privateKey', ciphertext: seal(JSON.stringify({ kind: 'privateKey', privateKey }), store.config.masterKey, credentialId), createdAt: now });
          credentialCreated = true;
        }
        await store.col('agents').insertOne({ _id: record.hostId, credentialHash: sha256(agentToken), provisionedAt: now, createdAt: now });
        agentCreated = true;
        await store.col('hosts').insertOne({ ...host, revision: 1, createdAt: now });
        hostCreated = true;
        const changed = await records().updateOne({ _id: id, state: 'approving' },
          { $set: { state: 'approved', approvedAt: now,
            expiresAt: new Date(Date.now() + 15 * 60000), tokenCiphertext: seal(agentToken, store.config.masterKey, id) } });
        if (!changed.matchedCount) throw new Error('Pairing approval lost its reservation');
      });
      return { ok: true, hostId: record.hostId };
    } catch (error) {
      // Compensate partial writes; never leave a usable host when approval failed.
      if (hostCreated) await store.col('hosts').deleteOne({ _id: record.hostId }).catch(() => undefined);
      if (agentCreated) await store.col('agents').deleteOne({ _id: record.hostId }).catch(() => undefined);
      if (credentialCreated) await store.col('credentials').deleteOne({ _id: credentialId }).catch(() => undefined);
      await records().updateOne({ _id: id, state: 'approving' }, { $set: { state: 'requested' } }).catch(() => undefined);
      throw error;
    }
  });
}
