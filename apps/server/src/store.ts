import { MongoClient, type Collection } from 'mongodb';
import { randomUUID } from 'node:crypto';
import type { Config } from './config.js';
import { AppError, fail, type Row, type Principal } from './domain.js';
import { sha256 } from './security.js';

export const backupCollections = ['users', 'hosts', 'agents', 'credentials', 'tokens', 'oauth_clients', 'jobs', 'audit_logs', 'settings'];
export class Store {
  readonly client: MongoClient;
  readonly instanceId = randomUUID();
  private leaseTimer?: NodeJS.Timeout;
  writable = false;
  constructor(readonly config: Config) { this.client = new MongoClient(config.mongoUri, { maxPoolSize: 12, serverSelectionTimeoutMS: 5000, appName: 'remote-commander' }); }
  get db() { return this.client.db(this.config.MONGO_DB); }
  col<T extends Row = Row>(name: string): Collection<T> { return this.db.collection<T>(name); }
  async connect() {
    await this.client.connect();
    await Promise.all([
      this.col('users').createIndex({ username: 1 }, { unique: true }),
      this.col('audit_logs').createIndex({ at: -1 }),
      this.col('jobs').createIndex({ owner: 1, createdAt: -1 }),
      ...['login_sessions', 'tokens', 'oauth_requests', 'oauth_codes', 'refresh_tokens', 'ws_tickets'].map(n => this.col(n).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }))
    ]);
    await this.col('pairings').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 86400 });
    const schema = await this.col('settings').findOne({ _id: 'schema' });
    if (schema && schema.version !== 1) fail('SCHEMA_VERSION', 'Unsupported database schema version');
    await this.col('settings').updateOne({ _id: 'schema' }, { $setOnInsert: { version: 1, createdAt: new Date() } }, { upsert: true });
  }
  async acquireLease(onLost: () => void) {
    const now = new Date();
    try {
      const row = await this.col('leases').findOneAndUpdate({ _id: 'controller', $or: [{ expiresAt: { $lt: now } }, { owner: this.instanceId }] },
        { $set: { owner: this.instanceId, expiresAt: new Date(Date.now() + 30000) } }, { upsert: true, returnDocument: 'after' });
      if (row?.owner !== this.instanceId) throw new Error('lease');
    } catch { fail('CONTROLLER_ACTIVE', 'Another controller holds the database lease; stop it before migration', 409); }
    this.writable = true;
    this.leaseTimer = setInterval(() => { void (async () => {
      try {
        const r = await this.col('leases').updateOne({ _id: 'controller', owner: this.instanceId, expiresAt: { $gt: new Date() } }, { $set: { expiresAt: new Date(Date.now() + 30000) } });
        if (r.modifiedCount !== 1) throw new Error('lease lost');
      } catch { this.writable = false; onLost(); }
    })(); }, 8000);
    this.leaseTimer.unref();
  }
  async assertAvailable() {
    if (!this.writable) fail('DRAINING', 'Controller is draining or has lost its lease', 503);
    const maintenance = await this.col('settings').findOne({ _id: 'maintenance' });
    if (maintenance?.enabled) fail('MAINTENANCE', 'Remote operations are disabled for maintenance', 503);
  }
  async audit<T>(p: Principal, action: string, target: Record<string, unknown>, operation: () => Promise<T>): Promise<T> {
    const id = randomUUID(), start = Date.now();
    // Do not persist commands, file contents, passwords, tokens or terminal output.
    const safe = { hostId: target.host_id, path: target.path, sessionId: target.session_id,
      commandHash: typeof target.command === 'string' ? sha256(target.command) : undefined };
    await this.col('audit_logs').insertOne({ _id: id, at: new Date(), userId: p.userId, username: p.username, channel: p.channel, tokenId: p.tokenId, action, target: safe, outcome: 'started' });
    try {
      const result = await operation();
      await this.col('audit_logs').updateOne({ _id: id }, { $set: { outcome: 'success', durationMs: Date.now() - start } });
      return result;
    } catch (error) {
      await this.col('audit_logs').updateOne({ _id: id }, { $set: { outcome: 'failed', code: error instanceof AppError ? error.code : 'INTERNAL', durationMs: Date.now() - start } }).catch(() => undefined);
      throw error;
    }
  }
  async close() {
    this.writable = false; if (this.leaseTimer) clearInterval(this.leaseTimer);
    await this.col('leases').deleteOne({ _id: 'controller', owner: this.instanceId }).catch(() => undefined);
    await this.client.close();
  }
}
