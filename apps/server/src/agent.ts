import { Duplex } from 'node:stream';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import type { Operations } from './operations.js';
import type { WebAuth } from './http.js';
import type { Store } from './store.js';
import { AppError, fail, idSchema, requireAdmin, type Host, type Row } from './domain.js';
import { randomToken, sha256 } from './security.js';

type AgentRow = Row & {
  credentialHash?: string; enrollmentHash?: string; enrollmentExpiresAt?: Date;
  provisionedAt?: Date; lastSeen?: Date; lastConnectedAt?: Date;
};
type Tunnel = {
  stream: Duplex; settled: boolean; timer?: NodeJS.Timeout;
  resolve: (stream: Duplex) => void; reject: (error: Error) => void;
};
type PendingRpc = { chunks: Buffer[]; byteCount: number; resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type Session = {
  socket: WebSocket; hostId: string; credentialHash: string; mode: 'agent' | 'native'; tunnels: Map<string, Tunnel>;
  requests: Map<string, PendingRpc>;
  lastSeen: number; lastDbCheck: number; heartbeatTimer: NodeJS.Timeout;
};
const tunnelId = z.string().uuid();
const frameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('heartbeat') }).strict(),
  z.object({ type: z.literal('opened'), id: tunnelId }).strict(),
  z.object({ type: z.literal('data'), id: tunnelId, data: z.string().max(25000).regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict(),
  z.object({ type: z.literal('close'), id: tunnelId }).strict(),
  z.object({ type: z.literal('error'), id: tunnelId }).strict()
]);
const sameHash = (a: unknown, b: string): boolean => {
  if (typeof a !== 'string' || !/^[a-f0-9]{64}$/.test(a)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
};

export class AgentHub {
  private sessions = new Map<string, Session>();
  constructor(readonly store: Store) {}
  online(id: string): boolean {
    const s = this.sessions.get(id);
    return Boolean(s && s.socket.readyState === 1 && Date.now() - s.lastSeen < 60000);
  }
  private send(s: Session, message: object) {
    if (s.socket.readyState !== 1 || s.socket.bufferedAmount > 4 * 1024 * 1024)
      throw new AppError('AGENT_BACKPRESSURE', 'Agent is offline or receiving data too slowly', 503);
    s.socket.send(JSON.stringify(message));
  }
  drop(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    if (this.sessions.get(id) === s) this.sessions.delete(id);
    clearInterval(s.heartbeatTimer);
    for (const tunnel of s.tunnels.values()) {
      if (tunnel.timer) clearTimeout(tunnel.timer);
      if (!tunnel.settled) tunnel.reject(new AppError('AGENT_DISCONNECTED', 'Agent disconnected', 503));
      tunnel.stream.destroy();
    }
    s.tunnels.clear();
    for (const pending of s.requests.values()) { clearTimeout(pending.timer); pending.reject(new AppError('AGENT_DISCONNECTED', 'Native Agent disconnected', 503)); }
    s.requests.clear();
    try { s.socket.close(1000, 'Agent session closed'); } catch { s.socket.terminate(); }
  }
  closeAll() { for (const id of [...this.sessions.keys()]) this.drop(id); }
  attach(hostId: string, credentialHash: string, socket: WebSocket, mode: 'agent' | 'native' = 'agent') {
    this.drop(hostId); // A newly authenticated connection replaces an abandoned connection.
    const session: Session = { hostId, socket, credentialHash, mode, tunnels: new Map(), requests: new Map(), lastSeen: Date.now(), lastDbCheck: 0, heartbeatTimer: undefined as unknown as NodeJS.Timeout };
    this.sessions.set(hostId, session);
    const refresh = async () => {
      if (!this.store.writable) { this.drop(hostId); return; }
      const [agent, host] = await Promise.all([
        this.store.col<AgentRow>('agents').findOne({ _id: hostId }),
        this.store.col<Host>('hosts').findOne({ _id: hostId, enabled: true, transport: mode })
      ]);
      if (!agent || !host || !sameHash(agent.credentialHash, credentialHash)) { this.drop(hostId); return; }
      await this.store.col('agents').updateOne({ _id: hostId }, { $set: { lastSeen: new Date() } });
    };
    session.heartbeatTimer = setInterval(() => {
      if (this.sessions.get(hostId) !== session) return;
      if (Date.now() - session.lastSeen > 60000 || socket.readyState !== 1) { this.drop(hostId); return; }
      if (Date.now() - session.lastDbCheck > 30000) {
        session.lastDbCheck = Date.now();
        void refresh().catch(() => this.drop(hostId));
      }
    }, 10000);
    session.heartbeatTimer.unref();
    socket.on('message', (raw, isBinary) => {
      if (this.sessions.get(hostId) !== session) return;
      try {
        if (isBinary) throw new Error('Binary frames are not permitted');
        const decoded = JSON.parse(raw.toString());
        session.lastSeen = Date.now();
        if (decoded.type === 'heartbeat') return;
        if (mode === 'native') {
          if (this.receiveNative(session, decoded)) return;
          throw new Error('Invalid native RPC frame');
        }
        const frame = frameSchema.parse(decoded);
        if (frame.type === 'heartbeat') return;
        const t = session.tunnels.get(frame.id);
        if (!t) return;
        if (frame.type === 'opened') {
          if (t.settled) return;
          t.settled = true; if (t.timer) clearTimeout(t.timer);
          t.resolve(t.stream);
        } else if (frame.type === 'data') {
          if (!t.settled) throw new Error('Data arrived before TCP connection opened');
          const bytes = Buffer.from(frame.data, 'base64');
          if (bytes.length > 16384 || t.stream.readableLength > 2 * 1024 * 1024)
            throw new Error('Tunnel receive limit exceeded');
          t.stream.push(bytes);
        } else {
          if (!t.settled) t.reject(new AppError('AGENT_LOCAL_SSH', 'Agent cannot connect to its local SSH service', 503));
          if (t.timer) clearTimeout(t.timer);
          t.stream.destroy();
        }
      } catch {
        socket.close(1008, 'Invalid tunnel frame');
      }
    });
    socket.on('close', () => { if (this.sessions.get(hostId) === session) this.drop(hostId); });
    socket.on('error', () => { if (this.sessions.get(hostId) === session) this.drop(hostId); });
    void this.store.col('agents').updateOne({ _id: hostId }, { $set: { lastConnectedAt: new Date(), lastSeen: new Date() } }).catch(() => undefined);
  }
  private receiveNative(session: Session, frame: any): boolean {
    if (!frame || typeof frame.id !== 'string' || !/^[0-9a-f-]{36}$/.test(frame.id)) return false;
    const pending = session.requests.get(frame.id);
    if (!pending) return false;
    if (frame.type === 'rpc_part') {
      if (typeof frame.data !== 'string' || frame.data.length > 25000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(frame.data)) return false;
      const part = Buffer.from(frame.data, 'base64');
      pending.byteCount += part.length;
      if (pending.byteCount > 48 * 1024 * 1024) return false;
      pending.chunks.push(part); return true;
    }
    if (frame.type === 'rpc_end') {
      clearTimeout(pending.timer); session.requests.delete(frame.id);
      try {
        const result = JSON.parse(Buffer.concat(pending.chunks).toString('utf8'));
        if (result.ok === true) pending.resolve(result.value);
        else pending.reject(new AppError('NATIVE_AGENT_ERROR', typeof result.code === 'string' ? result.code.slice(0, 100) : 'Native operation rejected', 409));
      } catch (e) { pending.reject(new AppError('NATIVE_BAD_RESPONSE', 'Invalid Agent RPC response', 502)); }
      return true;
    }
    return frame.type === 'rpc_begin';
  }
  async rpc(hostId: string, method: string, args: Record<string, unknown>): Promise<any> {
    const session = this.sessions.get(hostId);
    if (!session || session.mode !== 'native' || !this.online(hostId)) fail('NATIVE_OFFLINE', 'Native Agent is offline', 503);
    if (session.requests.size >= 16) fail('NATIVE_RPC_LIMIT', 'Too many pending native operations', 429);
    const request = Buffer.from(JSON.stringify({ method, args }), 'utf8');
    if (request.length > 48 * 1024 * 1024) fail('NATIVE_REQUEST_TOO_LARGE', 'Native operation payload too large', 413);
    const id = randomUUID();
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.requests.delete(id); reject(new AppError('NATIVE_TIMEOUT', 'Native operation timed out', 504));
      }, 90000);
      timer.unref();
      session.requests.set(id, { chunks: [], byteCount: 0, resolve, reject, timer });
      void (async () => {
        try {
          await this.sendNative(session, { type: 'rpc_begin', id });
          for (let offset = 0; offset < request.length; offset += 12000)
            await this.sendNative(session, { type: 'rpc_part', id, data: request.subarray(offset, offset + 12000).toString('base64') });
          await this.sendNative(session, { type: 'rpc_end', id });
        } catch {
          if (session.requests.delete(id)) { clearTimeout(timer); reject(new AppError('NATIVE_TRANSPORT', 'Native Agent transport unavailable', 503)); }
        }
      })();
    });
  }
  private async sendNative(session: Session, message: object) {
    for (let n = 0; session.socket.bufferedAmount > 1024 * 1024; n++) {
      if (n > 300 || session.socket.readyState !== 1) throw new Error('Native RPC backpressure');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    this.send(session, message);
  }
  async open(hostId: string): Promise<Duplex> {
    const session = this.sessions.get(hostId);
    if (!session || session.mode !== 'agent' || !this.online(hostId)) fail('AGENT_OFFLINE', 'Agent is not connected. Start it on the target host.', 503);
    if (session.tunnels.size >= 32) fail('AGENT_TUNNEL_LIMIT', 'Too many tunnels for this host', 429);
    const id = randomUUID();
    const stream = new Duplex({
      allowHalfOpen: false,
      read() {},
      write: (chunk: Buffer, _encoding, callback) => {
        try {
          const bytes = Buffer.from(chunk);
          for (let offset = 0; offset < bytes.length; offset += 16384)
            this.send(session, { type: 'data', id, data: bytes.subarray(offset, offset + 16384).toString('base64') });
          callback();
        } catch (e) { callback(e as Error); }
      },
      final: callback => {
        try { this.send(session, { type: 'close', id }); } catch { /* already disconnected */ }
        callback();
      },
      destroy: (error, callback) => {
        const t = session.tunnels.get(id);
        if (t) { session.tunnels.delete(id); if (t.timer) clearTimeout(t.timer); }
        try { this.send(session, { type: 'close', id }); } catch { /* disconnected */ }
        callback(error);
      }
    });
    stream.on('error', () => undefined); // ssh2 owns its stream errors while connected.
    return new Promise<Duplex>((resolve, reject) => {
      const t: Tunnel = { stream, settled: false, resolve, reject };
      session.tunnels.set(id, t);
      t.timer = setTimeout(() => {
        if (session.tunnels.delete(id)) {
          t.reject(new AppError('AGENT_CONNECT_TIMEOUT', 'Agent local SSH did not connect within 15 seconds', 504));
          stream.destroy();
        }
      }, 15000);
      t.timer.unref();
      try { this.send(session, { type: 'open', id }); }
      catch (e) { if (t.timer) clearTimeout(t.timer); session.tunnels.delete(id); reject(e as Error); stream.destroy(); }
    });
  }
}
export async function registerAgent(app: FastifyInstance, ops: Operations, web: WebAuth) {
  const { store, agents } = ops;
  const admin = async (req: FastifyRequest) => { const p = await web(req, req.method !== 'GET'); requireAdmin(p); return p; };
  app.get('/api/agents', async req => {
    await admin(req);
    const hosts = await store.col<Host>('hosts').find({ transport: { $in: ['agent', 'native'] } }).toArray();
    const rows = await store.col<AgentRow>('agents').find({}, { projection: { _id: 1, credentialHash: 1, lastConnectedAt: 1, lastSeen: 1 } }).toArray();
    const byId = new Map(rows.map(r => [r._id, r]));
    return hosts.map(h => ({ hostId: h._id, connected: agents.online(h._id),
      provisioned: Boolean(byId.get(h._id)?.credentialHash), lastSeen: byId.get(h._id)?.lastSeen,
      lastConnectedAt: byId.get(h._id)?.lastConnectedAt }));
  });
  app.post('/api/agents/:id/enrollment', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async req => {
    const p = await admin(req), { id } = z.object({ id: idSchema }).parse(req.params);
    await store.assertAvailable();
    const host = await store.col<Host>('hosts').findOne({ _id: id, transport: { $in: ['agent', 'native'] }, enabled: true });
    if (!host) fail('AGENT_HOST_NOT_FOUND', 'Create and enable an Agent-mode host first', 404);
    const code = randomToken(), expiresAt = new Date(Date.now() + 15 * 60000);
    return store.audit(p, 'agent_enrollment_issue', { host_id: id }, async () => {
      await store.col('agents').updateOne({ _id: id }, {
        $set: { enrollmentHash: sha256(code), enrollmentExpiresAt: expiresAt, updatedAt: new Date() },
        $setOnInsert: { createdAt: new Date() }
      }, { upsert: true });
      return { hostId: id, enrollmentToken: code, expiresAt, controllerUrl: store.config.origin };
    });
  });
  app.post('/api/agents/:id/revoke', async req => {
    const p = await admin(req), { id } = z.object({ id: idSchema }).parse(req.params);
    return store.audit(p, 'agent_revoke', { host_id: id }, async () => {
      agents.drop(id);
      await store.col('agents').deleteOne({ _id: id });
      return { ok: true };
    });
  });
  app.post('/agent/enroll', { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, async req => {
    const { hostId, enrollmentToken } = z.object({ hostId: idSchema, enrollmentToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict().parse(req.body);
    await store.assertAvailable();
    const host = await store.col<Host>('hosts').findOne({ _id: hostId, transport: { $in: ['agent', 'native'] }, enabled: true });
    if (!host) fail('AGENT_UNAUTHORIZED', 'Invalid or expired enrollment', 401);
    const token = randomToken();
    const result = await store.col('agents').findOneAndUpdate({
      _id: hostId, enrollmentHash: sha256(enrollmentToken), enrollmentExpiresAt: { $gt: new Date() }
    }, {
      $set: { credentialHash: sha256(token), provisionedAt: new Date() },
      $unset: { enrollmentHash: '', enrollmentExpiresAt: '' }
    }, { returnDocument: 'after' });
    if (!result) fail('AGENT_UNAUTHORIZED', 'Invalid or expired enrollment', 401);
    agents.drop(hostId);
    return { hostId, agentToken: token };
  });
  app.get('/agent/connect', { websocket: true, preValidation: async req => {
    await store.assertAvailable();
    const { hostId } = z.object({ hostId: idSchema }).parse(req.query);
    const protocols = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map(s => s.trim());
    const credential = protocols.find(s => s.startsWith('auth.'));
    const token = credential?.slice(5);
    if (!['rcm-agent-v1', 'rcm-native-v1'].includes(protocols[0] ?? '') || !token || !/^[A-Za-z0-9_-]{43}$/.test(token))
      fail('AGENT_UNAUTHORIZED', 'Agent authentication required', 401);
    const [row, host] = await Promise.all([
      store.col<AgentRow>('agents').findOne({ _id: hostId }),
      store.col<Host>('hosts').findOne({ _id: hostId, enabled: true, transport: { $in: ['agent', 'native'] } })
    ]);
    if (!host || !row?.credentialHash || !sameHash(row.credentialHash, sha256(token)))
      fail('AGENT_UNAUTHORIZED', 'Agent authentication failed', 401);
    if (protocols[0] !== (host.transport === 'native' ? 'rcm-native-v1' : 'rcm-agent-v1'))
      fail('AGENT_TRANSPORT', 'Agent protocol does not match host transport', 403);
    req.agentHostId = hostId; req.agentCredentialHash = row.credentialHash;
    req.agentMode = host.transport === 'native' ? 'native' : 'agent';
  } }, (socket, req) => { agents.attach(req.agentHostId!, req.agentCredentialHash!, socket, req.agentMode ?? 'agent'); });
}
declare module 'fastify' {
  interface FastifyRequest { agentHostId?: string; agentCredentialHash?: string; agentMode?: 'agent' | 'native' }
}
