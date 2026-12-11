import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Client, SFTPWrapper, Stats } from 'ssh2';
import { AppError, fail, ownerKey, type Host, type Principal } from './domain.js';
import type { Store } from './store.js';
import type { Files } from './files.js';
import { Ssh, sftpCall, noSuchFile } from './ssh.js';
import { normalizePath } from './security.js';
import { checkUploadSize, getUploadLimit, UPLOAD_CHUNK_BYTES, UPLOAD_IDLE_MS } from './upload-limits.js';

type Sink = {
  append(data: Buffer, offset: number): Promise<void>;
  finish(size: number, sha256: string): Promise<void>;
  abort(): Promise<void>;
};
type Upload = {
  id: string; owner: string; hostId: string; revision: number; path: string;
  size?: number; expectedDigest?: string; received: number; hash: ReturnType<typeof createHash>;
  sink: Sink; busy: boolean; touched: number;
};
const owner = (p: Principal) => ownerKey(p) + (p.channel === 'web' ? ':' + (p.sessionId ?? '') : '');
const MAX_SESSIONS = 16;
const MAX_PER_OWNER = 4;

async function notExists(sftp: SFTPWrapper, filename: string) {
  try { await sftpCall<Stats>(sftp, 'lstat', filename); }
  catch (e) { if (noSuchFile(e)) return; throw e; }
  fail('DESTINATION_EXISTS', 'Upload destination already exists; choose a new filename', 409);
}
async function deadline<T>(client: Client, task: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { client.destroy(); reject(new AppError('UPLOAD_TIMEOUT', 'Remote upload operation timed out', 504)); }, 90000);
      timer.unref();
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

export class Uploads {
  private readonly active = new Map<string, Upload>();
  private readonly pending = new Map<string, string>();
  private generation = 0;
  constructor(readonly store: Store, readonly ssh: Ssh, readonly files: Files) {
    const timer = setInterval(() => {
      for (const u of this.active.values()) if (!u.busy && Date.now() - u.touched > UPLOAD_IDLE_MS) void this.drop(u);
    }, 30000);
    timer.unref();
  }
  private async makeSink(host: Host, input: string, id: string, maxBytes: number, size?: number): Promise<Sink> {
    if (host.transport === 'native') {
      const rpc = (method: string, args: Record<string, unknown>) => this.ssh.agents!.rpc(host._id, method, { ...args, upload_id: id });
      try { await rpc('upload_begin', { path: input, roots: host.roots, size: size ?? null, maxBytes }); }
      catch (e) {
        if (e instanceof AppError && e.message.includes('UNKNOWN_NATIVE_METHOD'))
          fail('NATIVE_UPLOAD_UPGRADE_REQUIRED', 'Update the Native Agent before uploading large files', 409);
        throw e;
      }
      return {
        append: async (data, offset) => { await rpc('upload_chunk', { offset, data_base64: data.toString('base64'), roots: host.roots }); },
        finish: async (bytes, sha256) => { await rpc('upload_finish', { size: bytes, sha256, roots: host.roots }); },
        abort: async () => { await rpc('upload_cancel', {}).catch(() => undefined); }
      };
    }
    const client = await this.ssh.connect(host);
    let sftp: SFTPWrapper | undefined, handle: Buffer | undefined, temp: string | undefined, released = false;
    const release = () => { if (!released) { released = true; sftp?.end(); client.end(); } };
    const abort = async () => {
      if (released) return;
      try {
        if (sftp && handle) await deadline(client, sftpCall<void>(sftp, 'close', handle)).catch(() => undefined);
        handle = undefined;
        if (sftp && temp) await deadline(client, sftpCall<void>(sftp, 'unlink', temp)).catch(() => undefined);
      } finally { release(); }
    };
    try {
      sftp = await deadline(client, new Promise<SFTPWrapper>((resolve, reject) => client.sftp((err, result) => err ? reject(err) : resolve(result))));
      sftp.on('error', () => undefined);
      const channel = sftp;
      const requested = normalizePath(input);
      const dest = await deadline(client, this.files.boundPath(channel, host, requested, true));
      await deadline(client, notExists(channel, requested));
      await deadline(client, notExists(channel, dest));
      const temporary = path.posix.join(path.posix.dirname(dest), '.rcm-upload-' + id + '.part');
      handle = await deadline(client, sftpCall<Buffer>(channel, 'open', temporary, 'wx', { mode: 0o600 }));
      temp = temporary;
      const fd = handle;
      const check = async () => {
        if (await this.files.boundPath(channel, host, requested, true) !== dest)
          fail('UPLOAD_PATH_CHANGED', 'Upload destination changed', 409);
        await notExists(channel, requested);
      };
      return {
        append: async (data, offset) => {
          await deadline(client, (async () => {
            await check();
            await sftpCall<void>(channel, 'write', fd, data, 0, data.length, offset);
          })());
        },
        finish: async (size) => {
          await deadline(client, (async () => {
            const stat = await sftpCall<Stats>(channel, 'fstat', fd);
            if (!stat.isFile() || stat.size !== size) fail('UPLOAD_INCOMPLETE', 'Remote staged file size mismatch', 409);
            await sftpCall<void>(channel, 'close', fd); handle = undefined;
            await check();
            const staged = await sftpCall<Stats>(channel, 'lstat', temporary);
            if (!staged.isFile() || staged.size !== size) fail('UPLOAD_INCOMPLETE', 'Staged file changed', 409);
            // SFTP v3 rename is no-replace. Never use the overwrite-capable POSIX rename extension here.
            await sftpCall<void>(channel, 'rename', temporary, dest); temp = undefined;
          })());
          release();
        },
        abort
      };
    } catch (e) { await abort(); throw e; }
  }
  get(p: Principal, id: string): Upload {
    const u = this.active.get(id);
    if (!u || u.owner !== owner(p)) fail('UPLOAD_NOT_FOUND', 'Upload session not found or expired', 404);
    return u;
  }
  private async drop(u: Upload) {
    if (this.active.get(u.id) === u) this.active.delete(u.id);
    await u.sink.abort().catch(() => undefined);
  }
  private async validate(u: Upload, host: Host, next: number) {
    if (host._id !== u.hostId || host.revision !== u.revision || !host.enabled)
      fail('UPLOAD_HOST_CHANGED', 'Host settings changed; start a new upload', 409);
    const limit = await getUploadLimit(this.store);
    checkUploadSize(u.size ?? next, limit);
    checkUploadSize(next, limit);
  }
  async begin(p: Principal, host: Host, input: string, size?: number, expectedDigest?: string) {
    const key = owner(p), id = randomUUID(), generation = this.generation;
    const ownCount = [...this.active.values()].filter(u => u.owner === key).length + [...this.pending.values()].filter(o => o === key).length;
    if (this.active.size + this.pending.size >= MAX_SESSIONS || ownCount >= MAX_PER_OWNER)
      fail('UPLOAD_CONCURRENCY', 'Too many active uploads; finish or cancel an existing one', 429);
    this.pending.set(id, key);
    try {
      const limit = await getUploadLimit(this.store);
      if (size !== undefined) checkUploadSize(size, limit);
      const sink = await this.makeSink(host, input, id, limit, size);
      if (generation !== this.generation) {
        await sink.abort(); fail('UPLOAD_INTERRUPTED', 'Upload service restarted', 409);
      }
      const u: Upload = { id, owner: key, hostId: host._id, revision: host.revision, path: input, size, expectedDigest,
        received: 0, hash: createHash('sha256'), sink, busy: false, touched: Date.now() };
      this.active.set(id, u);
      return { upload_id: id, received: 0, total_bytes: size ?? null, chunk_bytes: UPLOAD_CHUNK_BYTES, max_upload_bytes: limit };
    } finally { this.pending.delete(id); }
  }
  async chunk(p: Principal, host: Host, id: string, offset: number, data: Buffer) {
    const u = this.get(p, id);
    if (u.busy) fail('UPLOAD_BUSY', 'An upload operation is already running', 409);
    if (offset !== u.received) fail('UPLOAD_OFFSET', 'Expected upload offset ' + u.received, 409);
    if (data.length < 1 || data.length > UPLOAD_CHUNK_BYTES) fail('UPLOAD_CHUNK_INVALID', 'Chunk must contain 1 to 4 MiB of bytes');
    const next = u.received + data.length;
    u.busy = true;
    try {
      await this.validate(u, host, next);
      if (u.size !== undefined && next > u.size) fail('UPLOAD_SIZE_MISMATCH', 'Chunk exceeds declared file size', 409);
      await u.sink.append(data, offset);
      u.hash.update(data); u.received = next; u.touched = Date.now();
      return { upload_id: id, received: next, total_bytes: u.size ?? null };
    } catch (e) { await this.drop(u); throw e; }
    finally { u.busy = false; }
  }
  async finish(p: Principal, host: Host, id: string) {
    const u = this.get(p, id);
    if (u.busy) fail('UPLOAD_BUSY', 'An upload operation is already running', 409);
    if (u.size !== undefined && u.received !== u.size) fail('UPLOAD_INCOMPLETE', 'Not all file bytes have been received', 409);
    u.busy = true;
    try {
      await this.validate(u, host, u.received);
      const digest = u.hash.copy().digest('hex');
      if (u.expectedDigest && digest !== u.expectedDigest) fail('UPLOAD_CHECKSUM_MISMATCH', 'Uploaded data SHA-256 does not match', 409);
      await u.sink.finish(u.received, digest);
      this.active.delete(id);
      return { path: u.path, size: u.received, sha256: digest };
    } catch (e) { await this.drop(u); throw e; }
    finally { u.busy = false; }
  }
  async cancel(p: Principal, id: string) {
    const u = this.get(p, id);
    if (u.busy) fail('UPLOAD_BUSY', 'Wait for the current chunk before cancelling', 409);
    await this.drop(u);
    return { cancelled: true };
  }
  closeAll() {
    this.generation++;
    for (const u of this.active.values()) void this.drop(u);
  }
}
