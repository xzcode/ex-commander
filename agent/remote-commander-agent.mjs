#!/usr/bin/env node
/**
 * Remote Commander outbound Agent (Node.js 22+).
 * Authenticated WSS -> multiplexed TCP tunnels -> localhost SSH.
 * It never starts a shell, executes a command, or opens a network listening port.
 */
import { readFileSync, writeFileSync, chmodSync, mkdirSync, existsSync, unlinkSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { connect as tcpConnect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const id = process.env.RCM_HOST_ID ?? '';
const origin = process.env.RCM_CONTROLLER_URL ?? '';
const tokenFile = resolve(process.env.RCM_AGENT_TOKEN_FILE ?? './agent-token');
const enrollmentFile = process.env.RCM_ENROLLMENT_TOKEN_FILE;
const port = Number(process.env.RCM_SSH_PORT ?? '22');
const localHost = process.env.RCM_SSH_HOST ?? '127.0.0.1';
const verbose = process.env.RCM_DEBUG === '1';
if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('Set RCM_HOST_ID (the configured host ID)');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('RCM_SSH_PORT must be a TCP port');
if (!['127.0.0.1', '::1'].includes(localHost)) throw new Error('RCM_SSH_HOST must be a loopback address');
const controller = new URL(origin);
if (controller.pathname !== '/' || controller.search || controller.hash || controller.username || controller.password) throw new Error('RCM_CONTROLLER_URL must be an origin');
if (controller.protocol !== 'https:' && !(controller.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(controller.hostname))) throw new Error('A non-local controller must use HTTPS');
if (typeof WebSocket !== 'function') throw new Error('Node.js 22 or newer is required');

const LOG = (...args) => console.log(new Date().toISOString(), '[rcm-agent]', ...args);
let closing = false, activeWs;
process.on('SIGTERM', () => { closing = true; activeWs?.close(); });
process.on('SIGINT', () => { closing = true; activeWs?.close(); });
const readSecret = path => {
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error('Credential must be a regular file');
  if (process.platform !== 'win32' && (stat.mode & 0o077)) throw new Error('Restrict credential file permissions to 0600');
  return readFileSync(path, 'utf8').trim();
};
async function getToken() {
  if (existsSync(tokenFile)) return readSecret(tokenFile);
  if (!enrollmentFile) throw new Error('Set RCM_ENROLLMENT_TOKEN_FILE for first enrollment or provide a protected RCM_AGENT_TOKEN_FILE');
  const code = readSecret(resolve(enrollmentFile));
  const response = await fetch(new URL('/agent/enroll', controller), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostId: id, enrollmentToken: code }), signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error('Agent enrollment was rejected (check host ID and enrollment expiry)');
  const result = await response.json();
  if (result.hostId !== id || !/^[A-Za-z0-9_-]{43}$/.test(result.agentToken)) throw new Error('Invalid enrollment response');
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, result.agentToken + '\n', { flag: 'wx', mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(tokenFile, 0o600);
  if (enrollmentFile && resolve(enrollmentFile) !== tokenFile) unlinkSync(resolve(enrollmentFile));
  LOG('Enrollment complete; the long-lived credential is stored in a protected local file');
  return result.agentToken;
}
const token = await getToken();
if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid Agent credential format');
const wsUrl = new URL('/agent/connect', controller);
wsUrl.protocol = controller.protocol === 'https:' ? 'wss:' : 'ws:';
wsUrl.searchParams.set('hostId', id);

async function onceConnected() {
  const ws = new WebSocket(wsUrl.toString(), ['rcm-agent-v1', 'auth.' + token]);
  activeWs = ws;
  const tunnels = new Map();
  let heartbeat, lastError = false;
  const send = value => {
    if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 4 * 1024 * 1024) return false;
    ws.send(JSON.stringify(value)); return true;
  };
  const closeTunnels = () => { for (const socket of tunnels.values()) socket.destroy(); tunnels.clear(); };
  const result = await new Promise(resolveResult => {
    let settled = false;
    const finish = () => {
      if (settled) return; settled = true;
      clearInterval(heartbeat); closeTunnels();
      resolveResult();
    };
    ws.addEventListener('open', () => {
      LOG('Connected to controller', controller.host, 'as', id);
      heartbeat = setInterval(() => { if (!send({ type: 'heartbeat' })) ws.close(); }, 10000);
      send({ type: 'heartbeat' });
    });
    ws.addEventListener('message', event => {
      let frame;
      try { frame = JSON.parse(event.data); } catch { ws.close(1008, 'Invalid frame'); return; }
      if (!frame || !['open', 'data', 'close'].includes(frame.type) || typeof frame.id !== 'string' || !/^[0-9a-f-]{36}$/.test(frame.id)) { ws.close(1008, 'Invalid frame'); return; }
      if (frame.type === 'open') {
        if (tunnels.has(frame.id) || tunnels.size >= 32) { send({ type: 'error', id: frame.id }); return; }
        const socket = tcpConnect({ host: localHost, port });
        tunnels.set(frame.id, socket);
        socket.once('connect', () => { if (!send({ type: 'opened', id: frame.id })) socket.destroy(); });
        socket.on('data', data => {
          for (let off = 0; off < data.length; off += 16384)
            if (!send({ type: 'data', id: frame.id, data: data.subarray(off, off + 16384).toString('base64') })) { socket.destroy(); break; }
        });
        socket.on('error', () => { send({ type: 'error', id: frame.id }); });
        socket.on('close', () => { tunnels.delete(frame.id); send({ type: 'close', id: frame.id }); });
      } else if (frame.type === 'data') {
        const socket = tunnels.get(frame.id);
        if (!socket || typeof frame.data !== 'string' || frame.data.length > 25000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(frame.data)) { ws.close(1008, 'Invalid data'); return; }
        const bytes = Buffer.from(frame.data, 'base64');
        if (bytes.length > 16384) { ws.close(1009, 'Frame too large'); return; }
        if (!socket.write(bytes) && socket.writableLength > 2 * 1024 * 1024) socket.destroy();
      } else {
        tunnels.get(frame.id)?.destroy();
      }
    });
    ws.addEventListener('error', () => { lastError = true; });
    ws.addEventListener('close', event => {
      if (!closing && (lastError || verbose)) LOG('Disconnected from controller', 'code', event.code);
      finish();
    });
  });
  if (activeWs === ws) activeWs = undefined;
  return result;
}
while (!closing) {
  try { await onceConnected(); }
  catch (error) { if (verbose) LOG('Connection failed', error instanceof Error ? error.name : 'unknown'); }
  if (!closing) await sleep(3000 + Math.floor(Math.random() * 2000));
}
LOG('Stopped');
