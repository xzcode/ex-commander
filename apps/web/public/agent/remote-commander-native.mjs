#!/usr/bin/env node
// Native Remote Commander Agent — Node.js 22+ / user-space, outbound WSS only.
// No SSH daemon, passwords, inbound listener, automatic elevated permissions, or background installation.
import os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';

const origin = new URL(process.env.RCM_CONTROLLER_URL ?? '');
const hostId = process.env.RCM_HOST_ID ?? '';
const tokenFile = path.resolve(process.env.RCM_AGENT_TOKEN_FILE ?? '');
if (!['https:', 'http:'].includes(origin.protocol) || (origin.protocol !== 'https:' && !['localhost','127.0.0.1','[::1]'].includes(origin.hostname)) ||
  origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) throw Error('Controller must be an HTTPS origin');
if (!/^[a-zA-Z0-9_-]{1,80}$/.test(hostId)) throw Error('Missing RCM_HOST_ID');
const stat = fs.statSync(tokenFile);
if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw Error('Agent credential must be a protected regular file');
const token = fs.readFileSync(tokenFile, 'utf8').trim();
if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error('Agent credential invalid');
const win = process.platform === 'win32';
const configuredRoot = process.env.RCM_ALLOWED_ROOT ?? os.homedir();
const root = await fsp.realpath(path.resolve(configuredRoot));
if (!(await fsp.stat(root)).isDirectory()) throw Error('Agent root must be a directory');
// File-root synchronization is a separate, explicit LOCAL root-owner decision.
// Ordinary users are still restricted to their locally approved root. On Linux
// a root Agent can opt in by creating a private marker in its own token directory.
// The controller still enforces the per-host roots and the caller's read/write grants.
const rootSyncMarker = path.join(path.dirname(tokenFile), 'trust-controller-roots');
function rootFileSyncEnabled() {
  if (win || process.platform !== 'linux' || process.getuid?.() !== 0) return false;
  try {
    for (const folder of [path.dirname(tokenFile), path.dirname(path.dirname(tokenFile))]) {
      const stat = fs.lstatSync(folder);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== 0 || (stat.mode & 0o077)) return false;
    }
    const marker = fs.lstatSync(rootSyncMarker);
    return marker.isFile() && !marker.isSymbolicLink() && marker.uid === 0 && !(marker.mode & 0o077) &&
      fs.readFileSync(rootSyncMarker, 'utf8') === 'RCM_TRUST_CONTROLLER_ROOTS_V1\n';
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}
const trustControllerRoots = rootFileSyncEnabled();
const rootName = (s) => win ? s.toLowerCase() : s;
const inside = (parent, child) => {
  const relation = path.relative(rootName(parent), rootName(child));
  return relation === '' || (relation !== '..' && !relation.startsWith('..' + path.sep) && !path.isAbsolute(relation));
};
const clean = v => {
  if (typeof v !== 'string' || !v || /[\0\r\n]/.test(v)) throw Error('INVALID_PATH');
  if (win && /^\/[A-Za-z]:\//.test(v)) v = v.slice(1);
  if (!path.isAbsolute(v)) throw Error('ABSOLUTE_PATH_REQUIRED');
  return path.resolve(v);
};
const allowed = async (provided, allowNew = false, serverRoots = [configuredRoot]) => {
  const name = clean(provided);
  let actual;
  if (allowNew) {
    const parent = await fsp.realpath(path.dirname(name));
    actual = path.join(parent, path.basename(name));
    if (fs.existsSync(actual) && (await fsp.lstat(actual)).isSymbolicLink()) throw Error('SYMLINK_NOT_ALLOWED');
  } else {
    actual = await fsp.realpath(name);
    if ((await fsp.lstat(name)).isSymbolicLink()) throw Error('SYMLINK_NOT_ALLOWED');
  }
  // Backend roots can expand outside the home directory ONLY if the physical
  // root account explicitly enabled sync. A normal Agent cannot bypass its
  // local root, even if a Web administrator changes the host configuration.
  if (!trustControllerRoots && !inside(root, actual)) throw Error('PATH_OUTSIDE_LOCAL_ROOT');
  if (!Array.isArray(serverRoots) || serverRoots.length < 1 || serverRoots.length > 20) throw Error('ROOTS_REQUIRED');
  const trustedRoots = serverRoots.map(clean).filter(p => trustControllerRoots || inside(root, p));
  if (!trustedRoots.some(p => inside(p, actual))) throw Error('PATH_OUTSIDE_HOST_ROOTS');
  return actual;
};
const sha = data => createHash('sha256').update(data).digest('hex');
const MAX_TEXT = 4 * 1024 * 1024, MAX_BINARY = 32 * 1024 * 1024;
const sessions = new Map();
let pythonPtyChecked = false;
const verifyPty = () => {
  if (pythonPtyChecked) return;
  if (win) fail('NATIVE_PTY_UNAVAILABLE_WINDOWS');
  const helper = path.join(path.dirname(fileURLToPath(import.meta.url)), 'native-pty.py');
  let st;
  try { st = fs.lstatSync(helper); }
  catch { fail('NATIVE_PTY_HELPER_MISSING'); }
  if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o022))
    fail('NATIVE_PTY_HELPER_UNTRUSTED');
  const probe = spawnSync('python3', ['-c', 'import pty, fcntl, termios, selectors'],
    { stdio: 'ignore', timeout: 3000, windowsHide: true });
  if (probe.error || probe.status !== 0) fail('NATIVE_PTY_PYTHON3_REQUIRED');
  pythonPtyChecked = true;
};
let closed = false, socket;
process.on('SIGTERM', () => { closed = true; socket?.close(); });
process.on('SIGINT', () => { closed = true; socket?.close(); });
const log = (...args) => console.log('[rcm-native]', ...args);
const fail = code => { throw Error(code); };
const requireSize = (buf, limit) => { if (buf.length > limit) fail('FILE_TOO_LARGE'); return buf; };
async function readBuffer(p, roots, limit = MAX_TEXT) {
  const filename = await allowed(p, false, roots);
  const st = await fsp.stat(filename);
  if (!st.isFile() || st.size > limit) fail('FILE_TOO_LARGE_OR_NOT_FILE');
  const fd = await fsp.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st2 = await fd.stat(); if (!st2.isFile() || st2.size > limit) fail('FILE_TOO_LARGE_OR_NOT_FILE');
    return { filename, bytes: requireSize(await fd.readFile(), limit) };
  } finally { await fd.close(); }
}
async function writeBuffer(p, data, expected, roots) {
  const filename = await allowed(p, true, roots);
  requireSize(data, MAX_BINARY);
  let before, mode = 0o600;
  try {
    const st = await fsp.lstat(filename);
    if (!st.isFile() || st.isSymbolicLink() || !expected) fail('WRITE_CONFLICT');
    before = (await readBuffer(filename, roots, MAX_BINARY)).bytes;
    if (sha(before) !== expected) fail('WRITE_CONFLICT');
    mode = st.mode & 0o777;
  } catch (e) { if (e?.code !== 'ENOENT') throw e; if (expected) fail('WRITE_CONFLICT'); }
  const temp = path.join(path.dirname(filename), '.rcm-' + randomUUID() + '.tmp');
  try {
    const fd = await fsp.open(temp, 'wx', mode);
    try { await fd.writeFile(data); await fd.sync(); } finally { await fd.close(); }
    if (before) {
      if (sha((await readBuffer(filename, roots, MAX_BINARY)).bytes) !== expected) fail('WRITE_CONFLICT');
    } else {
      try { await fsp.lstat(filename); fail('WRITE_CONFLICT'); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
    }
    await fsp.rename(temp, filename);
    return { path: p, size: data.length, sha256: sha(data) };
  } finally { await fsp.unlink(temp).catch(() => undefined); }
}
function stringsOnly(a) { if (!a || typeof a !== 'object' || Array.isArray(a)) fail('ARGUMENTS_REQUIRED'); return a; }
function outputOf(session, cursor = 0, length = 32000) {
  const base = session.base, end = base + session.output.length;
  const begin = Math.min(Math.max(Number(cursor) || 0, base), end);
  const limit = Math.min(Math.max(Number(length) || 32000, 1), 64000);
  return { session_id: session.id, state: session.state, exitCode: session.code,
    output: session.output.slice(begin - base, begin - base + limit), cursor: Math.min(begin + limit, end),
    earliestCursor: base, truncated: cursor < base };
}
const append = (session, chunk) => {
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
  session.output += text;
  if (session.output.length > 1024 * 1024) {
    const cut = session.output.length - 1024 * 1024;
    session.output = session.output.slice(cut); session.base += cut;
  }
};
const cleanupSessions = () => {
  for (const s of sessions.values()) { try { s.child?.kill(); } catch {} }
  sessions.clear();
};
function spawnProcess(a) {
  const active = [...sessions.values()].filter(s => s.state === 'running');
  if (active.length >= 4) fail('SESSION_LIMIT');
  if (a.durable) fail('NATIVE_DURABLE_UNSUPPORTED');
  const winShell = win ? 'powershell.exe' : (process.env.SHELL ?? '/bin/sh');
  const command = typeof a.command === 'string' && a.command.length ? a.command : undefined;
  if (command && command.length > 65536) fail('COMMAND_TOO_LONG');
  const usePty = !win && (a.pty === true || !command);
  const cwd = a.cwd ? clean(a.cwd) : root;
  if (!inside(root, cwd) || !fs.statSync(cwd).isDirectory()) fail('CWD_FORBIDDEN');
  if (usePty) verifyPty();

  const args = win
    ? (command ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command] : ['-NoLogo','-NoProfile','-Command','-'])
    : command ? ['-c', command] : ['-i'];
  const helper = path.join(path.dirname(fileURLToPath(import.meta.url)), 'native-pty.py');
  // File descriptor 3 is a private pipe for initial launch and subsequent
  // resize commands. Terminal bytes travel over stdin/stdout and never appear
  // in process arguments or controller audit metadata.
  const child = usePty
    ? spawn('python3', ['-u', helper], { cwd, stdio: ['pipe','pipe','pipe','pipe'], windowsHide: true })
    : spawn(winShell, args, { cwd, stdio: ['pipe','pipe','pipe'], windowsHide: true });
  const control = usePty ? child.stdio[3] : undefined;
  const id = randomUUID();
  const session = { id, child, control, pty: usePty, state: 'running', code: null, output: '', base: 0, createdAt: Date.now() };
  sessions.set(id, session);
  const stdoutDecoder = new StringDecoder('utf8'), stderrDecoder = new StringDecoder('utf8');
  child.stdout.on('data', b => append(session, stdoutDecoder.write(b)));
  child.stderr.on('data', b => append(session, stderrDecoder.write(b)));
  child.on('error', () => { session.state = 'disconnected'; session.code = 1; });
  child.on('close', code => {
    append(session, stdoutDecoder.end() + stderrDecoder.end());
    if (session.state === 'running') session.state = 'exited';
    session.code = typeof code === 'number' ? code : session.code;
  });
  if (usePty) {
    if (!control || typeof control.write !== 'function') {
      child.kill(); fail('NATIVE_PTY_CONTROL_UNAVAILABLE');
    }
    if (!path.isAbsolute(winShell)) { child.kill(); fail('NATIVE_PTY_SHELL_NOT_ABSOLUTE'); }
    control.write(JSON.stringify({ type: 'start', shell: winShell, command, cols: 100, rows: 30 }) + '\n');
  }
  const timeout = setTimeout(() => {
    if (session.state === 'running') { session.state = 'terminated'; child.kill(); }
  }, Math.min(Math.max(Number(a.timeout_ms) || 3600000, 1000), 3600000));
  timeout.unref(); child.once('close', () => clearTimeout(timeout));
  return { session_id: id, state: session.state, pty: usePty, output: outputOf(session) };
}

async function search(a) {
  const start = Date.now(), scanned = { value: 0 }, matches = [], queue = [await allowed(a.path, false, a.roots)];
  const maxResults = Math.min(Math.max(Number(a.maxResults) || 500, 1), 2000);
  const needle = a.ignoreCase ? String(a.pattern).toLowerCase() : String(a.pattern);
  if (!needle || needle.length > 500) fail('PATTERN_REQUIRED');
  if (a.literalSearch === false) fail('NATIVE_REGEX_UNSUPPORTED');
  let bytes = 0, truncated = false;
  while (queue.length) {
    if (Date.now() - start > 30000 || scanned.value >= 5000 || bytes > 8 * 1024 * 1024 || matches.length >= maxResults) { truncated = true; break; }
    const folder = queue.shift();
    let list; try { list = await fsp.readdir(folder, { withFileTypes: true }); } catch { continue; }
    for (const item of list) {
      if (++scanned.value > 5000 || matches.length >= maxResults) { truncated = true; break; }
      if (['.','..','.git','node_modules'].includes(item.name) || (!a.includeHidden && item.name.startsWith('.')) || item.isSymbolicLink()) continue;
      const candidate = path.join(folder, item.name);
      if (!trustControllerRoots && !inside(root, candidate)) continue;
      if (!a.roots.some(r => inside(clean(r), candidate))) continue;
      if (item.isDirectory()) { if (queue.length < 1000) queue.push(candidate); else truncated = true; }
      const text = a.ignoreCase ? item.name.toLowerCase() : item.name;
      if (a.searchType === 'files') {
        if (text.includes(needle)) matches.push({ path: candidate }); continue;
      }
      if (!item.isFile()) continue;
      try {
        const st = await fsp.stat(candidate); if (st.size > 512 * 1024) continue;
        const data = (await readBuffer(candidate, a.roots, 512 * 1024)).bytes; bytes += data.length;
        if (data.includes(0)) continue;
        const lines = data.toString('utf8').split('\n');
        for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
          if ((a.ignoreCase ? lines[i].toLowerCase() : lines[i]).includes(needle)) matches.push({ path: candidate, line: i + 1, text: lines[i].slice(0, 500) });
        }
      } catch {}
    }
  }
  return { results: matches, scanned: scanned.value, truncated };
}
// Large uploads are staged beside their authorized destination and never held
// in a single Buffer. No shell execution or overwrite is needed.
const uploads = new Map();
const UPLOAD_CHUNK = 4 * 1024 * 1024;
const UPLOAD_IDLE = 15 * 60 * 1000;
let uploadGeneration = 0;
async function assertNewUploadPath(filename) {
  try { await fsp.lstat(filename); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  fail('DESTINATION_EXISTS');
}
async function discardUpload(u) {
  if (uploads.get(u.id) === u) uploads.delete(u.id);
  await u.fd.close().catch(() => undefined);
  // Only the exclusive temporary file created for this exact upload is removed.
  await fsp.unlink(u.temp).catch(() => undefined);
}
function cleanupUploads() {
  uploadGeneration++;
  for (const u of uploads.values()) void discardUpload(u);
}
const uploadTimer = setInterval(() => {
  for (const u of uploads.values()) if (!u.busy && Date.now() - u.touched > UPLOAD_IDLE) void discardUpload(u);
}, 30000);
uploadTimer.unref?.();
async function beginUpload(a) {
  if (typeof a.upload_id !== 'string' || !/^[0-9a-f-]{36}$/.test(a.upload_id) ||
      uploads.has(a.upload_id) || uploads.size >= 16) fail('UPLOAD_SESSION_INVALID');
  if (!Number.isSafeInteger(a.maxBytes) || a.maxBytes < 1 ||
      (a.size !== null && (!Number.isSafeInteger(a.size) || a.size < 0 || a.size > a.maxBytes))) fail('UPLOAD_SIZE_INVALID');
  if (!Array.isArray(a.roots) || !a.roots.length) fail('ROOTS_REQUIRED');
  const generation = uploadGeneration;
  const requested = a.path, filename = await allowed(requested, true, a.roots);
  await assertNewUploadPath(filename);
  const temp = path.join(path.dirname(filename), '.rcm-upload-' + a.upload_id + '.part');
  const fd = await fsp.open(temp, 'wx', 0o600);
  const u = { id: a.upload_id, requested, filename, temp, fd, maxBytes: a.maxBytes,
    size: a.size, received: 0, hash: createHash('sha256'), busy: false, touched: Date.now() };
  if (generation !== uploadGeneration || uploads.has(u.id) || uploads.size >= 16) {
    await discardUpload(u); fail('UPLOAD_INTERRUPTED');
  }
  uploads.set(u.id, u);
  return { received: 0 };
}
async function updateUpload(a, finish = false) {
  const u = uploads.get(a.upload_id);
  if (!u || u.busy) fail('UPLOAD_SESSION_INVALID');
  u.busy = true;
  try {
    if (!Array.isArray(a.roots) || !a.roots.length) fail('ROOTS_REQUIRED');
    if (await allowed(u.requested, true, a.roots) !== u.filename) fail('UPLOAD_PATH_CHANGED');
    await assertNewUploadPath(u.filename);
    if (finish) {
      if (a.size !== u.received || (u.size !== null && u.size !== u.received) ||
          a.sha256 !== u.hash.copy().digest('hex')) fail('UPLOAD_CHECKSUM_OR_SIZE_MISMATCH');
      await u.fd.sync();
      const opened = await u.fd.stat(), staged = await fsp.lstat(u.temp);
      if (!opened.isFile() || !staged.isFile() || staged.isSymbolicLink() ||
          opened.size !== u.received || staged.size !== u.received ||
          opened.ino !== staged.ino || opened.dev !== staged.dev) fail('UPLOAD_STAGED_FILE_CHANGED');
      await u.fd.close();
      if (await allowed(u.requested, true, a.roots) !== u.filename) fail('UPLOAD_PATH_CHANGED');
      // Hard link is an atomic no-replace publication on the same filesystem.
      // Fail closed on filesystems which do not support it.
      await fsp.link(u.temp, u.filename);
      uploads.delete(u.id);
      await fsp.unlink(u.temp).catch(() => undefined);
      return { size: u.received, sha256: a.sha256 };
    }
    if (a.offset !== u.received || typeof a.data_base64 !== 'string' ||
        a.data_base64.length > 4 * Math.ceil(UPLOAD_CHUNK / 3)) fail('UPLOAD_CHUNK_INVALID');
    const data = Buffer.from(a.data_base64, 'base64');
    if (!data.length || data.length > UPLOAD_CHUNK || data.toString('base64') !== a.data_base64) fail('UPLOAD_CHUNK_INVALID');
    const next = u.received + data.length;
    if (!Number.isSafeInteger(next) || next > u.maxBytes || (u.size !== null && next > u.size)) fail('FILE_TOO_LARGE');
    let written = 0;
    while (written < data.length) {
      const result = await u.fd.write(data, written, data.length - written, u.received + written);
      if (result.bytesWritten < 1) fail('UPLOAD_WRITE_FAILED');
      written += result.bytesWritten;
    }
    u.hash.update(data); u.received = next; u.touched = Date.now();
    return { received: next };
  } catch (e) { await discardUpload(u); throw e; }
  finally { u.busy = false; }
}

async function operate(input) {
  const { method, args } = stringsOnly(input), a = stringsOnly(args);
  const roots = a.roots;
  switch (method) {
    case 'host_probe': return { ok: true, hostId, checkedAt: new Date().toISOString(), native: true,
      fileRootPolicy: trustControllerRoots ? 'explicit_controller_roots' : 'local_root', localRoot: root };
    case 'read_file': {
      const { filename, bytes } = await readBuffer(a.path, roots);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.includes('\0')) fail('BINARY_FILE');
      const lines = text.split('\n');
      const offset = Number(a.offset) || 0;
      const start = offset < 0 ? Math.max(0, lines.length + offset) : offset;
      const end = Math.min(lines.length, start + (Number(a.length) || 1000));
      return { path: a.path, size: bytes.length, sha256: sha(bytes), totalLines: lines.length, offset: start,
        nextOffset: end < lines.length ? end : null, complete: start === 0 && end === lines.length, content: lines.slice(start, end).join('\n') };
    }
    case 'list_directory': {
      const p = await allowed(a.path, false, roots), entries = await fsp.readdir(p, { withFileTypes: true });
      const files = await Promise.all(entries.map(async e => { const st = await fsp.lstat(path.join(p, e.name)); return { name: e.name, path: path.join(p, e.name), type: e.isSymbolicLink() ? 'symlink' : e.isDirectory() ? 'directory' : 'file', size: st.size, mode: st.mode, modifiedAt: st.mtime.toISOString() }; }));
      files.sort((x,y) => x.name.localeCompare(y.name)); const off = Number(a.offset) || 0, n = Number(a.length) || 200;
      return { path: a.path, total: files.length, offset: off, nextOffset: off + n < files.length ? off + n : null, entries: files.slice(off, off + n) };
    }
    case 'get_file_info': {
      const p = await allowed(a.path, false, roots), st = await fsp.stat(p);
      return { path: a.path, size: st.size, mode: st.mode, type: st.isDirectory() ? 'directory' : 'file', modifiedAt: st.mtime.toISOString() };
    }
    case 'write_file': return writeBuffer(a.path, Buffer.from(a.data_base64, 'base64'), a.expected_sha256, roots);
    case 'edit_block': {
      const { bytes } = await readBuffer(a.path, roots);
      if (sha(bytes) !== a.expected_sha256) fail('WRITE_CONFLICT');
      const original = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const old = String(a.old_string ?? ''), replacement = String(a.new_string ?? '');
      if (!old) fail('EDIT_ARGUMENT');
      const parts = original.split(old), count = parts.length - 1;
      if (count !== Number(a.expected_replacements ?? 1)) fail('EDIT_CONFLICT');
      const edited = parts.join(replacement);
      if (Buffer.byteLength(edited) > MAX_TEXT) fail('FILE_TOO_LARGE');
      const r = await writeBuffer(a.path, Buffer.from(edited), a.expected_sha256, roots);
      const diff = '--- ' + a.path + '\n+++ ' + a.path + '\n@@ exact block replacement @@\n-' + old + '\n+' + replacement;
      return { ...r, diff: diff.slice(0, 20000), diffTruncated: diff.length > 20000 };
    }
    case 'create_directory': { const p = await allowed(a.path, true, roots); await fsp.mkdir(p, { mode: 0o750 }); return { path: a.path }; }
    case 'move_file': {
      const p = await allowed(a.source, false, roots), dest = await allowed(a.destination, true, roots);
      if (p === root || roots.map(clean).includes(p)) fail('ROOT_MOVE');
      try { await fsp.lstat(dest); fail('DESTINATION_EXISTS'); } catch(e) { if (e.code !== 'ENOENT') throw e; }
      await fsp.rename(p, dest); return { source: a.source, destination: a.destination };
    }
    case 'upload_begin': return beginUpload(a);
    case 'upload_chunk': return updateUpload(a);
    case 'upload_finish': return updateUpload(a, true);
    case 'upload_cancel': { const u = uploads.get(a.upload_id); if (u) { if (u.busy) fail('UPLOAD_BUSY'); await discardUpload(u); } return { cancelled: true }; }
    case 'download_file': {
      const maxBytes = Number.isInteger(a.maxBytes) && a.maxBytes > 0 ? Math.min(a.maxBytes, MAX_BINARY) : MAX_BINARY;
      const { bytes } = await readBuffer(a.path, roots, maxBytes);
      return { data_base64: bytes.toString('base64'), size: bytes.length };
    }
    case 'start_search': return search(a);
    case 'start_process': return spawnProcess(a);
    case 'read_process_output': { const s = sessions.get(a.session_id); if (!s) fail('SESSION_NOT_FOUND'); return outputOf(s, a.cursor, a.length); }
    case 'interact_with_process': {
      const s = sessions.get(a.session_id); if (!s || s.state !== 'running') fail('SESSION_ENDED');
      if (Buffer.byteLength(a.input ?? '') > 65536 || s.child.stdin.writableLength > 1024 * 1024) fail('INPUT_BACKPRESSURE');
      s.child.stdin.write(a.input); return { accepted: true };
    }
    case 'force_terminate': {
      const s = sessions.get(a.session_id); if (!s) fail('SESSION_NOT_FOUND');
      s.state = 'terminated'; s.child.kill(); return { stopped: true };
    }
    case 'resize_process': {
      const s = sessions.get(a.session_id);
      if (!s || s.state !== 'running') fail('SESSION_ENDED');
      if (!s.pty) return { resized: false, note: 'This session was started without a PTY' };
      const cols = Number(a.cols), rows = Number(a.rows);
      if (!Number.isInteger(cols) || cols < 20 || cols > 500 ||
          !Number.isInteger(rows) || rows < 5 || rows > 300) fail('PTY_INVALID_SIZE');
      if (!s.control || s.control.destroyed || s.control.writableLength > 32768)
        fail('PTY_CONTROL_BACKPRESSURE');
      s.control.write(JSON.stringify({ type: 'resize', cols, rows }) + '\n');
      return { resized: true, cols, rows };
    }
    default: fail('UNKNOWN_NATIVE_METHOD');
  }
}
const socketUrl = new URL('/agent/connect', origin);
socketUrl.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
socketUrl.searchParams.set('hostId', hostId);
const MAX_REQUEST = 48 * 1024 * 1024;
let tries = 0;
while (!closed) {
  const ws = new WebSocket(socketUrl, ['rcm-native-v1', 'auth.' + token]); socket = ws;
  const pending = new Map();
  const send = async value => {
    for (let n = 0; ws.bufferedAmount > 1024 * 1024; n++) {
      if (n > 300 || ws.readyState !== 1) throw Error('BACKPRESSURE');
      await sleep(10);
    }
    if (ws.readyState !== 1) throw Error('DISCONNECTED');
    ws.send(JSON.stringify(value));
  };
  const result = await new Promise(resolveDone => {
    let timer, settled = false;
    const finish = () => { if (settled) return; settled = true; clearInterval(timer); cleanupSessions(); cleanupUploads(); pending.clear(); resolveDone(); };
    ws.addEventListener('open', () => {
      tries = 0;
      log('Connected:', origin.host, 'host:', hostId, 'mode: native');
      timer = setInterval(() => { void send({ type: 'heartbeat' }).catch(() => ws.close()); }, 10000);
      timer.unref?.();
      void send({ type: 'heartbeat' }).catch(() => ws.close());
    });
    ws.addEventListener('message', event => {
      let frame;
      try { frame = JSON.parse(String(event.data)); }
      catch { ws.close(1008, 'Bad RPC JSON'); return; }
      const id = frame?.id;
      if (!/^[0-9a-f-]{36}$/.test(id ?? '')) { ws.close(1008, 'Invalid RPC ID'); return; }
      if (frame.type === 'rpc_begin') { if (pending.size >= 16) { ws.close(1008, 'Too many RPCs'); return; } pending.set(id, { parts: [], size: 0 }); return; }
      const p = pending.get(id); if (!p) { ws.close(1008, 'Unknown RPC'); return; }
      if (frame.type === 'rpc_part') {
        if (typeof frame.data !== 'string' || frame.data.length > 25000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(frame.data)) { ws.close(1008, 'Invalid frame'); return; }
        const part = Buffer.from(frame.data, 'base64'); p.size += part.length;
        if (p.size > MAX_REQUEST) { ws.close(1009, 'RPC too large'); return; }
        p.parts.push(part); return;
      }
      if (frame.type !== 'rpc_end') { ws.close(1008, 'Bad frame'); return; }
      pending.delete(id);
      void (async () => {
        let response;
        try {
          const request = JSON.parse(Buffer.concat(p.parts).toString('utf8'));
          response = { ok: true, value: await operate(request) };
        } catch(e) { response = { ok: false, code: typeof e?.message === 'string' ? e.message.slice(0, 100) : 'OPERATION_FAILED' }; }
        try {
          const b = Buffer.from(JSON.stringify(response));
          if (b.length > MAX_REQUEST) fail('RESPONSE_TOO_LARGE');
          await send({ type: 'rpc_begin', id });
          for (let at = 0; at < b.length; at += 12000) await send({ type: 'rpc_part', id, data: b.subarray(at,at+12000).toString('base64') });
          await send({ type: 'rpc_end', id });
        } catch { ws.close(); }
      })();
    });
    ws.addEventListener('error', () => undefined);
    ws.addEventListener('close', finish);
  });
  socket = undefined;
  if (!closed) { tries++; await sleep(Math.min(15000, 2000 + tries * 1500)); }
}
log('Stopped');
