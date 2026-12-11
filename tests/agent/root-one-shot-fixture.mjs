#!/usr/bin/env node
// Disposable Linux root container only: no real systemd, no external network or production server.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';

assert.equal(process.env.RCM_ROOT_FIXTURE, '1', 'Root fixture must be explicitly scoped');
assert.equal(process.getuid(), 0, 'Only a disposable root container is supported');
const root = '/tmp/agent';
const id = '11111111-1111-4111-8111-111111111111';
const inviteToken = 'A'.repeat(43), claimToken = 'B'.repeat(43), agentToken = 'C'.repeat(43);
const hostId = 'linked-root-once-fixture';
const fakeDir = '/tmp/rcm-root-once-bin';
fs.mkdirSync(fakeDir, { recursive: true });
fs.writeFileSync(join(fakeDir, 'systemctl'),
  '#!/bin/sh\nprintf "%s\\n" "$*" >> /tmp/rcm-root-once-systemctl-calls\nexit 0\n', { mode: 0o755 });
let claimed = false, statusCount = 0;
const http = createServer(async (req, res) => {
  try {
    let body = '';
    for await (const chunk of req) body += chunk.toString();
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/agent/autostart-root.sh') {
      res.setHeader('Content-Type', 'text/x-shellscript');
      res.end(fs.readFileSync(join(root, 'autostart-root.sh'))); return;
    }
    if (req.url === '/agent/remote-commander-native.mjs') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end('// disconnected fixture Agent; never executed\n'); return;
    }
    if (req.url === '/agent/native-pty.py') {
      res.setHeader('Content-Type', 'text/plain');
      res.end('# fixture PTY\n'); return;
    }
    if (req.url === '/agent/pair/request') {
      const data = JSON.parse(body);
      assert.equal(data.id, id); assert.equal(data.inviteToken, inviteToken);
      assert.equal(data.platform, 'linux'); assert.equal(data.username, 'root');
      assert.equal(data.mode, 'native'); assert.equal(data.root, '/root');
      assert.equal(claimed, false, 'One-use invite must be consumed once');
      claimed = true;
      res.end(JSON.stringify({ id, claimToken, verificationCode: '319417', state: 'requested' })); return;
    }
    if (req.url === '/agent/pair/status') {
      const data = JSON.parse(body);
      assert.equal(data.id, id); assert.equal(data.claimToken, claimToken);
      statusCount += 1;
      res.end(JSON.stringify({ state: 'approved', hostId, agentToken })); return;
    }
    res.statusCode = 404; res.end(JSON.stringify({ message: 'Unexpected fixture endpoint' }));
  } catch (e) {
    res.statusCode = 500; res.end(JSON.stringify({ message: String(e) }));
  }
});
http.listen(0, '127.0.0.1');
await once(http, 'listening');
const address = http.address();
const origin = 'http://127.0.0.1:' + address.port;
let stdout = '', stderr = '', stage = 0;
const child = spawn(process.execPath, [join(root, 'quick-pair.mjs'), origin, '--linux-root-once'], {
  cwd: '/tmp',
  env: { ...process.env, PATH: fakeDir + ':' + process.env.PATH, HOME: '/root' },
  stdio: ['pipe', 'pipe', 'pipe']
});
child.stdout.on('data', data => {
  stdout += data.toString();
  if (stage === 0 && stdout.includes('ENABLE_ROOT_AGENT：')) {
    stage = 1;
    child.stdin.write('ENABLE_ROOT_AGENT\n');
  }
  if (stage === 1 && stdout.includes('一次性配对码：')) {
    stage = 2;
    child.stdin.write(id + '.' + inviteToken + '\n');
  }
});
child.stderr.on('data', data => { stderr += data.toString(); });
const timeout = setTimeout(() => child.kill('SIGKILL'), 17000);
const [code] = await once(child, 'exit');
clearTimeout(timeout);
await new Promise(resolve => http.close(resolve));
assert.equal(code, 0, 'One-shot pair failed: ' + stdout.slice(-1600) + stderr.slice(-1600));
assert.equal(stage, 2, 'Target must explicitly confirm and supply one-use code');
assert.equal(claimed, true, 'One-use code was never claimed');
assert.equal(statusCount, 1, 'Pair credential should be collected exactly once');
assert.ok(!stdout.includes(inviteToken), 'Do not echo the invitation in output');
assert.ok(!stdout.includes(agentToken), 'Do not echo long-term credentials');
const base = '/root/.config/remote-commander-agent/' + hostId;
assert.equal(fs.readFileSync(base + '/agent-token', 'utf8').trim(), agentToken);
assert.equal(fs.statSync(base + '/agent-token').mode & 0o077, 0, 'Token must not be world/group readable');
const unit = '/etc/systemd/system/remote-commander-agent-root-' + hostId + '.service';
const service = fs.readFileSync(unit, 'utf8');
assert.match(service, /User=root/);
assert.match(service, /NoNewPrivileges=true/);
assert.match(service, /Restart=always/);
const syscalls = fs.readFileSync('/tmp/rcm-root-once-systemctl-calls', 'utf8');
assert.match(syscalls, /enable remote-commander-agent-root-linked-root-once-fixture.service/);
assert.match(syscalls, /restart remote-commander-agent-root-linked-root-once-fixture.service/);
assert.match(stdout, /系统服务已启用/);
console.log('One-shot root pairing: code claimed once, administrator approval simulated, private token stored, systemd service enabled.');
