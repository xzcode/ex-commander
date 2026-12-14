#!/usr/bin/env node
// Local, explicitly invoked EX Commander device manager. Never runs as a remote RPC.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';

const here = path.dirname(fileURLToPath(import.meta.url));
const idPattern = /^[A-Za-z0-9_-]{1,80}$/;
const protocol = 'rcm-native-v1';
const nativeName = 'remote-commander-native.mjs';
const ptyName = 'native-pty.py';
const win = process.platform === 'win32';
const baseDir = () => path.join(os.homedir(), '.config', 'remote-commander-agent');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function safeEntry(file, directory = false) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile())) throw Error('Untrusted local Agent path');
  if (!win && (stat.uid !== process.getuid() || (stat.mode & 0o077))) throw Error('Agent files must belong to the current user and be private');
  return stat;
}
function trustedOrigin(input) {
  const u = new URL(input);
  if ((u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname))) ||
      u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw Error('Supply a trusted HTTPS controller origin');
  return u.origin;
}
export function inspectProfile(id, base = baseDir()) {
  if (!idPattern.test(id)) throw Error('Invalid Agent ID');
  safeEntry(base, true);
  const folder = path.join(base, id);
  safeEntry(folder, true);
  const starter = path.join(folder, 'start-agent.mjs');
  const native = path.join(folder, nativeName);
  const token = path.join(folder, 'agent-token');
  const stat = safeEntry(starter); safeEntry(native); safeEntry(token);
  if (stat.size > 65536) throw Error('Unsupported Agent launcher');
  // Parse only the JSON in our generated launcher. Never evaluate its source or read the token.
  const match = /^const env=\{\.\.\.process\.env,\.\.\.(\{[^\r\n]*\})\};$/m.exec(fs.readFileSync(starter, 'utf8'));
  if (!match) throw Error('Unsupported Agent launcher; use the original local installation instructions');
  let env;
  try { env = JSON.parse(match[1]); } catch { throw Error('Invalid Agent launcher metadata'); }
  if (env.RCM_HOST_ID !== id || typeof env.RCM_AGENT_TOKEN_FILE !== 'string' ||
      path.resolve(env.RCM_AGENT_TOKEN_FILE) !== path.resolve(token)) throw Error('Agent launcher does not match this profile');
  return { id, folder, starter, origin: trustedOrigin(env.RCM_CONTROLLER_URL), native };
}
export function listProfiles(base = baseDir()) {
  if (!fs.existsSync(base)) return [];
  safeEntry(base, true);
  return fs.readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory() && idPattern.test(e.name))
    .sort((a,b) => a.name.localeCompare(b.name)).map(e => {
      try { const p = inspectProfile(e.name, base); return { id:p.id, controller:p.origin, state:'configured' }; }
      catch { return { id:e.name, state:'invalid-or-incomplete' }; }
    });
}
function ordinaryUser() {
  if (!win && process.getuid() === 0) throw Error('Use an ordinary local account. Existing explicit Linux root enrollment/service instructions remain separate.');
}
function checkedSpawn(exe, args, env = process.env) {
  const r = spawnSync(exe, args, { stdio:'inherit', env, windowsHide:false });
  if (r.error) throw Error('Unable to launch required local program');
  return r.status ?? 1;
}
async function boundedFetch(origin, name, maxBytes) {
  const response = await fetch(new URL('/agent/' + name, origin), { redirect:'error', signal:AbortSignal.timeout(20000) });
  if (!response.ok || !response.body) throw Error('Controller asset unavailable: ' + name + ' (HTTP ' + response.status + ')');
  const parts = []; let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) throw Error('Controller asset exceeds size limit');
      parts.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(parts, size);
}
export function validateManifest(value) {
  if (!value || value.schema !== 1 || value.protocol !== protocol ||
      typeof value.version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/.test(value.version) ||
      !value.files || typeof value.files !== 'object') throw Error('Unsupported controller Agent manifest');
  for (const name of [nativeName, ptyName]) {
    const f = value.files[name];
    if (!f || !Number.isInteger(f.bytes) || f.bytes < 1 || f.bytes > 1024*1024 ||
        typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) throw Error('Invalid manifest entry: ' + name);
  }
  return value;
}
async function remoteManifest(p) {
  const bytes = await boundedFetch(p.origin, 'manifest.json', 65536);
  return validateManifest(JSON.parse(bytes.toString('utf8')));
}
function fileHash(file) {
  try { safeEntry(file); return digest(fs.readFileSync(file)); } catch(e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
export function changesFor(p, manifest, windows = win) {
  return (windows ? [nativeName] : [nativeName,ptyName]).map(name => ({
    name, local:fileHash(path.join(p.folder,name)), available:manifest.files[name].sha256
  })).map(f => ({...f, differs:f.local !== f.available}));
}
async function checkedAsset(p, manifest, name) {
  const item = manifest.files[name];
  const data = await boundedFetch(p.origin, name, item.bytes);
  if (data.length !== item.bytes || digest(data) !== item.sha256) throw Error('Controller asset checksum mismatch: ' + name);
  return data;
}
function replaceFile(folder,name,data) {
  const temporary = path.join(folder, '.agent-update-' + randomUUID());
  try {
    fs.writeFileSync(temporary,data,{flag:'wx',mode:0o600});
    fs.renameSync(temporary,path.join(folder,name));
  } finally { fs.rmSync(temporary,{force:true}); }
}
async function update(p) {
  ordinaryUser();
  const manifest = await remoteManifest(p);
  const files = changesFor(p,manifest).filter(f => f.differs);
  if (!files.length) { console.log('Installed Agent components match this controller.'); return 0; }
  console.log('Controller version: ' + manifest.version + '. Changed components: ' + files.map(f=>f.name).join(', '));
  console.log('Stop this Agent and any service/supervisor first. This tool will not stop processes, elevate permissions, restart the Agent, or change its pairing token.');
  if (!process.stdin.isTTY) throw Error('An interactive local terminal is required for updates');
  const rl = createInterface({input:process.stdin,output:process.stdout});
  let answer;
  try { answer = await rl.question('After stopping the Agent, type UPDATE_STOPPED_AGENT to confirm: '); }
  finally { rl.close(); }
  if (answer !== 'UPDATE_STOPPED_AGENT') throw Error('Update cancelled');
  // A fresh local inspection protects against incomplete/symlinked profiles.
  const current = inspectProfile(p.id);
  if (current.origin !== p.origin || current.folder !== p.folder) throw Error('Pairing changed; retry');
  const prepared = [];
  for (const f of files) prepared.push({name:f.name,data:await checkedAsset(current,manifest,f.name)});
  const backup = path.join(current.folder,'backup-agent-' + randomUUID());
  fs.mkdirSync(backup,{mode:0o700});
  const previous = new Map();
  for (const item of prepared) {
    const file = path.join(current.folder,item.name);
    if (fileHash(file) !== null) {
      const data = fs.readFileSync(file);
      previous.set(item.name,data);
      fs.writeFileSync(path.join(backup,item.name),data,{flag:'wx',mode:0o600});
    }
    fs.writeFileSync(path.join(backup,'next-'+item.name),item.data,{flag:'wx',mode:0o600});
  }
  // Syntax-check the downloaded JS before replacing anything.
  for (const item of prepared) if (item.name === nativeName) {
    const check = spawnSync(process.execPath,['--check',path.join(backup,'next-'+nativeName)],{stdio:'ignore',timeout:10000});
    if (check.error || check.status !== 0) throw Error('Downloaded Agent did not pass syntax validation');
  }
  const applied = [];
  try {
    for (const item of prepared) {
      replaceFile(current.folder,item.name,item.data);
      applied.push(item.name);
    }
  } catch {
    let restored = true;
    for (const name of applied.reverse()) {
      try { if (previous.has(name)) replaceFile(current.folder,name,previous.get(name)); else fs.unlinkSync(path.join(current.folder,name)); }
      catch { restored = false; }
    }
    throw Error(restored ? 'Update failed; previous components restored' : 'Update failed; inspect the preserved local backup before restarting');
  }
  console.log('Updated Agent components. Backup: ' + backup);
  console.log('Pairing and launcher preserved. Restart explicitly when ready; verify actual connection in the controller.');
  return 0;
}
const help = [
 'EX Commander portable Agent manager',
 '  version                      Bundle version / Node runtime',
 '  list                         List local profiles (not online status)',
 '  doctor <host-id>             Check local pairing files; no token output',
 '  pair <controller-origin>     Explicit new device pairing',
 '  start <host-id>              Run existing Agent in foreground',
 '  service status|install|remove <host-id>  Existing opt-in user autostart',
 '  update-check <host-id>       Compare with paired controller manifest',
 '  update <host-id>             Explicit checksum-verified stopped-Agent update',
 'Keep the extracted bundle in a stable user-owned directory. Root services use the separate existing Linux workflow.'
].join('\n');
async function main(args) {
  const [command,...rest] = args;
  if (!command || command === 'help' || command === '--help') { console.log(help); return 0; }
  if (command === 'version' && rest.length === 0) {
    const manifest = validateManifest(JSON.parse(fs.readFileSync(path.join(here,'manifest.json'),'utf8')));
    console.log('EX Commander Agent bundle ' + manifest.version + ' / Node.js ' + process.versions.node + ' / ' + process.platform + '-' + process.arch);
    return 0;
  }
  if (command === 'list' && rest.length === 0) { console.log(JSON.stringify(listProfiles(),null,2)); return 0; }
  if (command === 'pair' && rest.length === 1) {
    ordinaryUser(); return checkedSpawn(process.execPath,[path.join(here,'quick-pair.mjs'),trustedOrigin(rest[0])]);
  }
  if (command === 'service' && rest.length === 2 && ['status','install','remove'].includes(rest[0])) {
    ordinaryUser(); const p = inspectProfile(rest[1]); const env = {...process.env,PATH:path.dirname(process.execPath)+path.delimiter+(process.env.PATH ?? '')};
    return win
      ? checkedSpawn('powershell.exe',['-NoProfile','-File',path.join(here,'autostart.ps1'),'-Action',rest[0],'-HostId',p.id],env)
      : checkedSpawn('bash',[path.join(here,'autostart.sh'),rest[0],p.id],env);
  }
  if (rest.length !== 1 || !['doctor','start','update-check','update'].includes(command)) throw Error('Invalid command; use help');
  const p = inspectProfile(rest[0]);
  if (command === 'doctor') {
    const python = win ? null : spawnSync('python3',['-c','import pty, fcntl, termios, selectors'],{stdio:'ignore',timeout:3000}).status === 0;
    console.log(JSON.stringify({id:p.id,controller:p.origin,configuration:'valid',node:process.versions.node,
      localNativeSha256:fileHash(p.native),ptyPythonAvailable:python,
      credentialProtection:win?'Check NTFS ACL manually':'owner/private mode checked',
      connection:'not tested; check controller'},null,2)); return 0;
  }
  if (command === 'start') { ordinaryUser(); return checkedSpawn(process.execPath,[p.starter]); }
  if (command === 'update-check') {
    const manifest = await remoteManifest(p);
    console.log(JSON.stringify({id:p.id,controllerVersion:manifest.version,components:changesFor(p,manifest)},null,2)); return 0;
  }
  return update(p);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code=>{process.exitCode=code;}).catch(error=>{console.error('EX Commander: '+error.message);process.exitCode=1;});
}
