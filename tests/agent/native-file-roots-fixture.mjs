#!/usr/bin/env node
// Root-only, network-isolated fixture. No real controller, external network, or game containers.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';

assert.equal(process.env.RCM_ROOT_FIXTURE, '1');
assert.equal(process.getuid(), 0);
const hostId = 'fixture-native-files', token = 'A'.repeat(43);
const folder = '/root/.config/remote-commander-agent/' + hostId;
const sampleRoot = '/tmp/rcm-native-root-check';
const example = sampleRoot + '/sample.txt';
const marker = folder + '/trust-controller-roots';
const nativeScript = '/tmp/remote-commander-native.mjs';
fs.mkdirSync(folder, {recursive: true, mode: 0o700});
fs.chmodSync('/root/.config/remote-commander-agent', 0o700);
fs.chmodSync(folder, 0o700);
fs.writeFileSync(folder + '/agent-token', token + '\n', {mode: 0o600});
fs.mkdirSync(sampleRoot, {recursive: true});
fs.writeFileSync(example, 'outside-home-fixture\n');
fs.symlinkSync('/etc/passwd', sampleRoot + '/external-link');
const frame = obj => {
  const data = Buffer.from(JSON.stringify(obj));
  if (data.length >= 65536) throw Error('Unexpected frame length');
  const header = data.length < 126 ? Buffer.from([0x81, data.length]) :
    Buffer.from([0x81, 126, data.length >>> 8, data.length & 255]);
  return Buffer.concat([header, data]);
};
async function session() {
  const server = createServer();
  let socket, pending = new Map(), accumulator = Buffer.alloc(0), logged = '';
  let open;
  const opened = new Promise(resolve => { open = resolve; });
  server.on('upgrade', (req, ws) => {
    assert.equal(new URL(req.url, 'http://localhost').pathname, '/agent/connect');
    assert.equal(req.headers['sec-websocket-protocol']?.includes('rcm-native-v1'), true);
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) +
      '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    ws.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\nSec-WebSocket-Protocol: rcm-native-v1\r\n\r\n');
    socket = ws;
    ws.on('data', chunk => {
      accumulator = Buffer.concat([accumulator, chunk]);
      for (;;) {
        if (accumulator.length < 2) return;
        const op = accumulator[0] & 15;
        let n = accumulator[1] & 127, i = 2;
        if (n === 126) {
          if (accumulator.length < 4) return;
          n = accumulator.readUInt16BE(2); i = 4;
        } else if (n === 127) throw Error('Unexpected 64-bit frame');
        const masked = (accumulator[1] & 128) !== 0;
        if (!masked) throw Error('Unmasked client frame');
        if (accumulator.length < i + 4 + n) return;
        const mask = accumulator.subarray(i, i + 4); i += 4;
        const raw = Buffer.from(accumulator.subarray(i, i + n));
        for (let z = 0; z < raw.length; z++) raw[z] ^= mask[z % 4];
        accumulator = accumulator.subarray(i + n);
        if (op === 8) return;
        if (op !== 1) continue;
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'heartbeat') continue;
        const p = pending.get(msg.id);
        if (!p) continue;
        if (msg.type === 'rpc_part') p.chunks.push(Buffer.from(msg.data, 'base64'));
        if (msg.type === 'rpc_end') {
          clearTimeout(p.timer); pending.delete(msg.id);
          p.resolve(JSON.parse(Buffer.concat(p.chunks).toString('utf8')));
        }
      }
    });
    open();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const child = spawn(process.execPath, [nativeScript], {env: {
    ...process.env, RCM_CONTROLLER_URL:'http://127.0.0.1:' + port,
    RCM_HOST_ID:hostId, RCM_AGENT_TOKEN_FILE:folder + '/agent-token', RCM_ALLOWED_ROOT:'/root'
  }, stdio:['ignore','pipe','pipe']});
  child.stdout.on('data', data => { logged += data.toString().slice(0, 1200); });
  child.stderr.on('data', data => { logged += data.toString().slice(0, 1200); });
  await Promise.race([opened, new Promise((_,reject)=>setTimeout(()=>reject(Error('No Agent WebSocket connection: '+logged)), 7000))]);
  function call(method,args={}) {
    const id = randomUUID(), data = Buffer.from(JSON.stringify({method,args}));
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(Error('Native RPC timeout '+method));},5000);
      pending.set(id,{chunks:[],resolve,reject,timer});
      socket.write(frame({type:'rpc_begin',id}));
      socket.write(frame({type:'rpc_part',id,data:data.toString('base64')}));
      socket.write(frame({type:'rpc_end',id}));
    });
  }
  return {call,finish:async()=>{
    child.kill('SIGTERM');
    await Promise.race([once(child,'exit'),new Promise(resolve=>setTimeout(resolve,2000))]);
    socket.destroy();
    await new Promise(resolve=>server.close(resolve));
    for(const p of pending.values())clearTimeout(p.timer);
  }};
}
const args={path:example,roots:[sampleRoot]};
let t=await session();
let probe=await t.call('host_probe');
assert.equal(probe.ok,true);
assert.equal(probe.value.fileRootPolicy,'local_root');
assert.equal((await t.call('get_file_info',args)).code,'PATH_OUTSIDE_LOCAL_ROOT');
await t.finish();

fs.writeFileSync(marker,'RCM_TRUST_CONTROLLER_ROOTS_V1\n',{mode:0o600});
t=await session();
probe=await t.call('host_probe');
assert.equal(probe.value.fileRootPolicy,'explicit_controller_roots');
assert.equal((await t.call('get_file_info',args)).ok,true);
assert.equal((await t.call('download_file',{...args,maxBytes:1000})).value.data_base64,
  Buffer.from('outside-home-fixture\n').toString('base64'));
assert.equal((await t.call('get_file_info',{path:'/etc/passwd',roots:[sampleRoot]})).code,'PATH_OUTSIDE_HOST_ROOTS');
assert.equal((await t.call('get_file_info',{path:sampleRoot+'/external-link',roots:[sampleRoot]})).code,'SYMLINK_NOT_ALLOWED');
await t.finish();

fs.chmodSync(marker,0o644);
t=await session();
assert.equal((await t.call('host_probe')).value.fileRootPolicy,'local_root');
assert.equal((await t.call('get_file_info',args)).code,'PATH_OUTSIDE_LOCAL_ROOT');
await t.finish();
console.log('Native root path policy passed: local default, explicit host roots, symlink escape, unsafe marker fail-closed.');
