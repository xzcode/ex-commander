import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline, finished } from 'node:stream/promises';
import { createTwoFilesPatch } from 'diff';
import type { SFTPWrapper, Stats } from 'ssh2';
import { type Host, fail } from './domain.js';
import { Ssh, sftpCall, noSuchFile } from './ssh.js';
import { exactEdit, isWithin, normalizePath, sha256 } from './security.js';

export const TEXT_LIMIT = 4 * 1024 * 1024;
export const BINARY_LIMIT = 32 * 1024 * 1024;
export class Files {
  private locks = new Map<string, Promise<unknown>>();
  constructor(readonly ssh: Ssh) {}
  async locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn); this.locks.set(key, next);
    try { return await next; } finally { if (this.locks.get(key) === next) this.locks.delete(key); }
  }
  async boundPath(sftp: SFTPWrapper, host: Host, input: string, allowNew = false): Promise<string> {
    const requested = normalizePath(input);
    const roots: string[] = [];
    for (const root of host.roots) roots.push(normalizePath(await sftpCall<string>(sftp, 'realpath', normalizePath(root))));
    let real: string;
    try { real = await sftpCall<string>(sftp, 'realpath', requested); }
    catch (error) {
      if (!allowNew || !noSuchFile(error)) throw error;
      const parent = await sftpCall<string>(sftp, 'realpath', path.posix.dirname(requested));
      real = path.posix.join(parent, path.posix.basename(requested));
    }
    real = normalizePath(real);
    if (!roots.some(root => isWithin(root, real))) fail('PATH_FORBIDDEN', 'Path resolves outside the allowed roots', 403);
    return real;
  }
  async bytes(sftp: SFTPWrapper, name: string, limit = TEXT_LIMIT): Promise<Buffer> {
    const stat = await sftpCall<Stats>(sftp, 'stat', name);
    if (!stat.isFile()) fail('NOT_FILE', 'Only regular files can be read');
    if (stat.size > limit) fail('FILE_TOO_LARGE', `File exceeds ${limit} bytes`, 413);
    const chunks: Buffer[] = []; let size = 0; const stream = sftp.createReadStream(name);
    // ssh2 may deliver a final SFTP read failure after the async iterator exits.
    // Keep the error listener during teardown so late channel cleanup cannot crash Node.
    // The async iterator still rejects for errors raised while actively reading.
    stream.on('error', () => undefined);
    try {
      for await (const raw of stream) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw); size += chunk.length;
        if (size > limit) fail('FILE_TOO_LARGE', 'File grew beyond the read limit', 413);
        chunks.push(chunk);
      }
      await finished(stream);
      return Buffer.concat(chunks);
    } finally {
      if (!stream.destroyed) stream.destroy();
      await finished(stream).catch(() => undefined);
    }
  }
  async read(host: Host, input: string, offset = 0, length = 1000) {
    if (host.transport === 'native') return this.ssh.agents!.rpc(host._id, 'read_file', { path: input, offset, length, roots: host.roots });
    return this.ssh.withSftp(host, async sftp => {
      const real = await this.boundPath(sftp, host, input), bytes = await this.bytes(sftp, real);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.includes('\0')) fail('BINARY_FILE', 'Use download_file for binary files');
      const lines = text.split('\n'), start = offset < 0 ? Math.max(0, lines.length + offset) : offset;
      const end = Math.min(lines.length, start + length);
      return { path: real, sha256: sha256(bytes), size: bytes.length, totalLines: lines.length, offset: start,
        nextOffset: end < lines.length ? end : null, complete: start === 0 && end === lines.length, content: lines.slice(start, end).join('\n') };
    });
  }
  async list(host: Host, input: string, offset = 0, length = 200) {
    if (host.transport === 'native') return this.ssh.agents!.rpc(host._id, 'list_directory', { path: input, offset, length, roots: host.roots });
    return this.ssh.withSftp(host, async sftp => {
      const real = await this.boundPath(sftp, host, input);
      const entries = await sftpCall<any[]>(sftp, 'readdir', real);
      entries.sort((a, b) => a.filename.localeCompare(b.filename));
      return { path: real, total: entries.length, offset, nextOffset: offset + length < entries.length ? offset + length : null,
        entries: entries.slice(offset, offset + length).map(e => ({ name: e.filename, path: path.posix.join(real, e.filename),
          type: e.attrs.isDirectory() ? 'directory' : e.attrs.isSymbolicLink() ? 'symlink' : 'file', size: e.attrs.size, mode: e.attrs.mode, modifiedAt: new Date(e.attrs.mtime * 1000) })) };
    });
  }
  async info(host: Host, input: string) {
    if (host.transport === 'native') return this.ssh.agents!.rpc(host._id, 'get_file_info', { path: input, roots: host.roots });
    return this.ssh.withSftp(host, async sftp => {
      const real = await this.boundPath(sftp, host, input), stat = await sftpCall<Stats>(sftp, 'stat', real);
      return { path: real, size: stat.size, mode: stat.mode, type: stat.isDirectory() ? 'directory' : 'file', modifiedAt: new Date(stat.mtime * 1000) };
    });
  }
  private async replace(sftp: SFTPWrapper, real: string, data: Buffer, expected?: string) {
    let existing: Stats | undefined;
    try { existing = await sftpCall<Stats>(sftp, 'stat', real); } catch (e) { if (!noSuchFile(e)) throw e; }
    if (existing && (!existing.isFile() || !expected)) fail('WRITE_CONFLICT', 'An existing regular file requires expected_sha256', 409);
    if (!existing && expected) fail('WRITE_CONFLICT', 'Expected file no longer exists', 409);
    if (existing && sha256(await this.bytes(sftp, real, BINARY_LIMIT)) !== expected) fail('WRITE_CONFLICT', 'File changed since it was read', 409);
    const temp = path.posix.join(path.posix.dirname(real), `.rcm-${randomUUID()}.tmp`);
    try {
      await pipeline(Readable.from([data]), sftp.createWriteStream(temp, { flags: 'wx', mode: existing ? existing.mode & 0o777 : 0o600 }));
      // Recheck immediately before replacement; this is optimistic conflict detection, not an OS-level CAS.
      if (existing && sha256(await this.bytes(sftp, real, BINARY_LIMIT)) !== expected) fail('WRITE_CONFLICT', 'File changed during upload', 409);
      if (existing) {
        try { await sftpCall<void>(sftp, 'ext_openssh_rename', temp, real); }
        catch { fail('ATOMIC_RENAME_REQUIRED', 'Server must support POSIX atomic rename to replace files; original retained', 409); }
      } else await sftpCall<void>(sftp, 'rename', temp, real);
      return { path: real, size: data.length, sha256: sha256(data) };
    } finally { await sftpCall<void>(sftp, 'unlink', temp).catch(() => undefined); }
  }
  async write(host: Host, input: string, data: Buffer, expected?: string) {
    if (host.transport === 'native') {
      if (data.length > BINARY_LIMIT) fail('FILE_TOO_LARGE', 'Upload exceeds 32 MiB', 413);
      return this.locked(host._id + ':' + normalizePath(input), () => this.ssh.agents!.rpc(host._id, 'write_file', { path: input, data_base64: data.toString('base64'), expected_sha256: expected, roots: host.roots }));
    }
    if (data.length > BINARY_LIMIT) fail('FILE_TOO_LARGE', 'Upload exceeds 32 MiB', 413);
    return this.locked(`${host._id}:${normalizePath(input)}`, () => this.ssh.withSftp(host, async sftp => {
      const real = await this.boundPath(sftp, host, input, true); return this.replace(sftp, real, data, expected);
    }));
  }
  async edit(host: Host, input: string, old: string, replacement: string, expectedHash: string, expectedCount = 1) {
    if (host.transport === 'native') return this.locked(host._id + ':' + normalizePath(input), () => this.ssh.agents!.rpc(host._id, 'edit_block', { path: input, old_string: old, new_string: replacement, expected_sha256: expectedHash, expected_replacements: expectedCount, roots: host.roots }));
    return this.locked(`${host._id}:${normalizePath(input)}`, () => this.ssh.withSftp(host, async sftp => {
      const real = await this.boundPath(sftp, host, input), before = await this.bytes(sftp, real);
      if (sha256(before) !== expectedHash) fail('WRITE_CONFLICT', 'File changed since it was read', 409);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(before), after = exactEdit(text, old, replacement, expectedCount);
      if (Buffer.byteLength(after) > TEXT_LIMIT) fail('FILE_TOO_LARGE', 'Edited file exceeds 4 MiB', 413);
      const result = await this.replace(sftp, real, Buffer.from(after), expectedHash);
      const diff = createTwoFilesPatch(input, input, text, after);
      return { ...result, diff: diff.slice(0, 20000), diffTruncated: diff.length > 20000 };
    }));
  }
  async mkdir(host: Host, input: string) {
    if (host.transport === 'native') return this.ssh.agents!.rpc(host._id, 'create_directory', { path: input, roots: host.roots });
    return this.ssh.withSftp(host, async sftp => {
      const real = await this.boundPath(sftp, host, input, true); await sftpCall<void>(sftp, 'mkdir', real, { mode: 0o750 }); return { path: real };
    });
  }
  async move(host: Host, source: string, destination: string) {
    if (host.transport === 'native') return this.ssh.agents!.rpc(host._id, 'move_file', { source, destination, roots: host.roots });
    return this.ssh.withSftp(host, async sftp => {
      const from = await this.boundPath(sftp, host, source), to = await this.boundPath(sftp, host, destination, true);
      if (host.roots.some(r => normalizePath(r) === from)) fail('ROOT_MOVE', 'Cannot move an authorized root');
      try { await sftpCall(sftp, 'lstat', to); fail('DESTINATION_EXISTS', 'Destination already exists', 409); }
      catch (e) { if (!noSuchFile(e)) throw e; }
      await sftpCall<void>(sftp, 'rename', from, to); return { source: from, destination: to };
    });
  }
  async download(host: Host, input: string, maxBytes = BINARY_LIMIT) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > BINARY_LIMIT)
      fail('FILE_LIMIT_INVALID', 'Download limit must be between 1 and 32 MiB', 400);
    if (host.transport === 'native') {
      const result = await this.ssh.agents!.rpc(host._id, 'download_file', { path: input, roots: host.roots, maxBytes });
      const data = Buffer.from(result.data_base64, 'base64');
      if (data.length > maxBytes) fail('FILE_TOO_LARGE', 'Download exceeds the configured byte limit', 413);
      return data;
    }
    return this.ssh.withSftp(host, async sftp => this.bytes(sftp, await this.boundPath(sftp, host, input), maxBytes));
  }
}
