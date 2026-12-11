import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback } from 'node:crypto';
import { promisify } from 'node:util';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, open, mkdir, mkdtemp, rm, stat, link, unlink } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { BSON } from 'mongodb';
import { type Store, backupCollections } from './store.js';
import { fail, type Row } from './domain.js';
import { sha256 } from './security.js';

const scrypt = promisify(scryptCallback), MAGIC = Buffer.from('RCMB1'), HEADER_SIZE = 33, MAX_PLAIN = 512 * 1024 * 1024;
function requireLease(store: Store) { if (!store.writable) fail('LEASE_REQUIRED', 'Stop the controller and acquire the maintenance lease first'); }
function limiter() { let bytes = 0; return new Transform({ transform(chunk, _encoding, cb) { bytes += chunk.length; cb(bytes > MAX_PLAIN ? new Error('Backup exceeds 512 MiB plaintext limit') : null, chunk); } }); }
export async function writeBackup(store: Store, destination: string, passphrase: string) {
  requireLease(store); if (passphrase.length < 24) fail('BACKUP_PASSPHRASE', 'Backup passphrase must have at least 24 characters');
  const target = path.resolve(destination); if (!target.endsWith('.rcmb')) fail('BACKUP_PATH', 'Backup filename must end in .rcmb');
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomBytes(6).toString('hex')}.partial`, salt = randomBytes(16), iv = randomBytes(12), header = Buffer.concat([MAGIC, salt, iv]);
  const key = await scrypt(passphrase, salt, 32) as Buffer, cipher = createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(header);
  const counts: Record<string, number> = {};
  async function* records() {
    yield JSON.stringify({ kind: 'manifest', version: 1, applicationVersion: '0.1.0', at: new Date(), keyFingerprint: sha256(store.config.masterKey), collections: backupCollections }) + '\n';
    for (const collection of backupCollections) {
      counts[collection] = 0;
      for await (const row of store.col(collection).find({})) {
        requireLease(store);
        yield JSON.stringify({ kind: 'document', collection, bson: Buffer.from(BSON.serialize(row)).toString('base64') }) + '\n'; counts[collection]++;
      }
    }
    yield JSON.stringify({ kind: 'end', counts }) + '\n';
  }
  try {
    const output = createWriteStream(temp, { flags: 'wx', mode: 0o600 }); output.write(header);
    await pipeline(Readable.from(records()), limiter(), createGzip(), cipher, output);
    await appendFile(temp, cipher.getAuthTag()); requireLease(store);
    await link(temp, target); await unlink(temp);
    const size = (await stat(target)).size;
    await store.col('backup_records').insertOne({ _id: randomBytes(16).toString('hex'), filename: path.basename(target), size, counts, createdAt: new Date() });
    return { path: target, bytes: size, counts, encrypted: true, masterKeyIncluded: false };
  } finally { key.fill(0); await rm(temp, { force: true }); }
}
export async function restoreBackup(store: Store, source: string, passphrase: string, replace = false) {
  requireLease(store);
  const file = path.resolve(source), size = (await stat(file)).size;
  if (size < HEADER_SIZE + 16 || size > MAX_PLAIN) fail('BACKUP_FORMAT', 'Invalid or oversized backup');
  const handle = await open(file, 'r'); let header: Buffer, tag: Buffer;
  try { header = Buffer.alloc(HEADER_SIZE); tag = Buffer.alloc(16); await handle.read(header, 0, HEADER_SIZE, 0); await handle.read(tag, 0, 16, size - 16); } finally { await handle.close(); }
  if (!header.subarray(0, 5).equals(MAGIC)) fail('BACKUP_FORMAT', 'Unsupported backup format');
  const key = await scrypt(passphrase, header.subarray(5, 21), 32) as Buffer;
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(21)); decipher.setAAD(header); decipher.setAuthTag(tag);
  const tempDir = await mkdtemp(path.join(tmpdir(), 'rcm-restore-')), plaintext = path.join(tempDir, 'verified.jsonl');
  const prefix = `_restore_${randomBytes(6).toString('hex')}_`, staged: string[] = [];
  let publishing = false;
  try {
    await pipeline(createReadStream(file, { start: HEADER_SIZE, end: size - 17 }), decipher, createGunzip(), limiter(), createWriteStream(plaintext, { flags: 'wx', mode: 0o600 }));
    if (!replace) {
      for (const name of backupCollections.filter(n => n !== 'settings')) if (await store.col(name).countDocuments({}, { limit: 1 })) fail('DATABASE_NOT_EMPTY', 'Restore requires an empty database or explicit --replace after a safety backup', 409);
    }
    const lines = createInterface({ input: createReadStream(plaintext), crlfDelay: Infinity });
    let manifest = false, end = false; const counts: Record<string, number> = {};
    for await (const line of lines) {
      requireLease(store); if (line.length > 24 * 1024 * 1024) fail('BACKUP_FORMAT', 'Oversized backup record');
      const row = JSON.parse(line);
      if (!manifest) {
        if (row.kind !== 'manifest' || row.version !== 1 || row.keyFingerprint !== sha256(store.config.masterKey) || JSON.stringify(row.collections) !== JSON.stringify(backupCollections)) fail('BACKUP_MISMATCH', 'Schema, collection list or master key does not match; restore the original master key first');
        manifest = true;
        for (const name of backupCollections) { counts[name] = 0; await store.db.createCollection(prefix + name); staged.push(prefix + name); }
      } else if (row.kind === 'document' && !end) {
        if (!backupCollections.includes(row.collection) || typeof row.bson !== 'string') fail('BACKUP_FORMAT', 'Unexpected collection or document');
        const value = BSON.deserialize(Buffer.from(row.bson, 'base64')) as Row;
        if (typeof value._id !== 'string') fail('BACKUP_FORMAT', 'Invalid document ID');
        await store.col(prefix + row.collection).insertOne(value); counts[row.collection] = (counts[row.collection] ?? 0) + 1;
      } else if (row.kind === 'end' && !end) {
        if (JSON.stringify(row.counts) !== JSON.stringify(counts)) fail('BACKUP_FORMAT', 'Backup document counts do not match'); end = true;
      } else fail('BACKUP_FORMAT', 'Unexpected backup record');
    }
    if (!manifest || !end) fail('BACKUP_FORMAT', 'Incomplete backup');
    await store.col(prefix + 'users').createIndex({ username: 1 }, { unique: true });
    requireLease(store); publishing = true;
    // Empty indexed collections may already exist after connect(). They were checked above.
    // Publication is atomic per collection only. No other application may write during restore.
    for (const name of backupCollections) { requireLease(store); await store.col(prefix + name).rename(name, { dropTarget: true }); }
    await store.col('settings').updateOne({ _id: 'maintenance' }, { $set: { enabled: true } }, { upsert: true });
    await store.col('jobs').updateMany({ state: 'running' }, { $set: { state: 'disconnected', recoveryNote: 'Restored controller metadata; remote durable task state must be inspected.' } });
    for (const name of ['login_sessions', 'oauth_codes', 'oauth_requests', 'refresh_tokens', 'ws_tickets']) await store.col(name).deleteMany({});
    return { restored: true, counts, maintenance: true, loginRequired: true, oauthReauthorizationRequired: true };
  } catch (error) {
    if (publishing) throw new Error('Restore failed during collection publication. Keep the controller stopped and restore the pre-migration backup; do not assume the database is consistent.', { cause: error });
    throw error;
  } finally {
    key.fill(0); await rm(tempDir, { recursive: true, force: true });
    for (const name of staged) await store.db.dropCollection(name).catch(() => undefined);
  }
}
