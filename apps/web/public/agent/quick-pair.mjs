#!/usr/bin/env node
// Remote Commander one-link Native Agent pairing, Node.js 22+.
// Ordinary mode is unprivileged. Explicit Linux root-once mode uses sudo and separate confirmation.
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import * as fs from 'node:fs';
import { join, dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const rootOneShot = process.argv[3] === '--linux-root-once';
if (process.argv[3] && !rootOneShot) throw Error('Unsupported pairing mode');
const controller = new URL(process.argv[2] ?? '');
if ((controller.protocol !== 'https:' && !(controller.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(controller.hostname))) ||
    controller.pathname !== '/' || controller.search || controller.hash || controller.username || controller.password)
  throw Error('Supply a trusted HTTPS controller origin');
if (Number(process.versions.node.split('.')[0]) < 22) throw Error('Node.js 22+ required');
const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
const home = rootOneShot ? os.userInfo().homedir : os.homedir(), username = os.userInfo().username;
const dataDir = join(home, '.config', 'remote-commander-agent');
const log = message => console.log('[Remote Commander] ' + message);
const rl = createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin.isTTY) });
async function ask(question) { return (await rl.question(question)).trim(); }
const toRemotePath = (p) => platform === 'windows' ? '/' + p.replaceAll('\\', '/') : p;
function protectDirectory(p) {
  if (fs.existsSync(p) && fs.lstatSync(p).isSymbolicLink()) throw Error('Symlinked configuration directories are not allowed');
  fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  if (platform !== 'windows') fs.chmodSync(p, 0o700);
}
function protectedFile(p, content) {
  const fd = fs.openSync(p, 'wx', 0o600);
  try { fs.writeFileSync(fd, content); } finally { fs.closeSync(fd); }
  if (platform !== 'windows') fs.chmodSync(p, 0o600);
}
async function post(uri, body) {
  const response = await fetch(new URL(uri, controller), { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(data.message ?? ('Controller rejected request: HTTP ' + response.status));
  return data;
}
try {
  let rootAutostartSource = '';
  if (rootOneShot) {
    if (platform !== 'linux' || process.getuid?.() !== 0) throw Error('Linux root 一次接入必须通过 sudo 运行');
    const rootDir = fs.lstatSync(home);
    if (!rootDir.isDirectory() || rootDir.isSymbolicLink() || rootDir.uid !== 0)
      throw Error('root 主目录不是 root 所有的可信目录');
    const serviceResponse = await fetch(new URL('/agent/autostart-root.sh', controller), { signal: AbortSignal.timeout(15000) });
    if (!serviceResponse.ok) throw Error('无法预下载 root systemd 安装脚本');
    rootAutostartSource = await serviceResponse.text();
    if (!rootAutostartSource.startsWith('#!/usr/bin/env bash') || rootAutostartSource.length > 128000)
      throw Error('root systemd 安装脚本格式不受支持');
    const syntax = spawnSync('bash', ['-n'], { input: rootAutostartSource, encoding: 'utf8', timeout: 5000 });
    if (syntax.error || syntax.status !== 0) throw Error('root systemd 安装脚本语法检查失败');
  }
  console.log('\n==== Remote Commander · 原生 Agent 快速配对 ====');
  log('自托管控制中心：' + controller.origin);
  log('设备：' + os.hostname() + ' · ' + platform + ' · ' + username);
  log(rootOneShot
    ? '使用已获本机 sudo 授权的 root 会话，不安装 SSH 或开放入站端口。'
    : '不会安装 SSH 服务、创建 SSH 密钥、开放公网端口或要求管理员密码。');
  log('Agent 只能使用当前系统用户的权限，默认仅访问其主目录；终端执行默认禁用。');
  log('配对成功后会在本机保存长期令牌；退出或删除 Agent 可以停止远程访问。');
  if (platform === 'windows') log('Windows 请运行在普通用户下，并检查 Agent 凭据目录的 NTFS ACL。');
  if (rootOneShot) {
    log('高风险：Agent 将在系统重启后以 root 身份持续运行；此主机的 exec 授权可能允许任意 root 命令。');
    log('root 一次接入还将允许后台授权的文件根目录同步到 /root 以外；具体目录仍由主机 roots 和 MCP read/write 授权限制。');
    if (await ask('确认 root 配对及系统自启，请输入 ENABLE_ROOT_AGENT：') !== 'ENABLE_ROOT_AGENT')
      throw Error('用户未授权 root 一次接入');
  } else if (platform === 'linux' && process.getuid?.() === 0) {
    log('高风险：当前是 Linux root。配对成功后远程 Agent 将拥有 root 账号的全部操作系统权限，终端执行不受文件根目录约束。');
    log('请仅在自己拥有或明确授权管理的服务器上使用 root Agent，建议使用独立 root 配对并限制 MCP exec 授权。');
    if (await ask('明确允许以 root 身份配对？请输入 PAIR_AS_ROOT：') !== 'PAIR_AS_ROOT')
      throw Error('未明确授权 root Agent 配对');
  }
  if (!rootOneShot && await ask('明确授权这台设备接受 Remote Commander 管理？输入 YES：') !== 'YES')
    throw Error('用户未授权，配对取消');
  const code = await ask('粘贴邀请网页中的一次性配对码：');
  const match = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(code);
  if (!match) throw Error('配对码格式不正确');
  const [, id, inviteToken] = match;
  const request = await post('/agent/pair/request', {
    id, inviteToken, name: os.hostname().slice(0,80), mode: 'native', platform,
    username, sshPort: 22, root: toRemotePath(home)
  });
  if (!/^[0-9]{6}$/.test(request.verificationCode) || !/^[A-Za-z0-9_-]{43}$/.test(request.claimToken))
    throw Error('Controller returned invalid pairing response');
  console.log('\n   设备验证码：' + request.verificationCode + '\n');
  log('管理员必须从设备所有者处确认这 6 位数字，然后在控制台批准。');
  let approved;
  for (let i = 0; i < 300; i++) {
    await sleep(2500);
    const result = await post('/agent/pair/status', { id, claimToken: request.claimToken });
    if (result.state === 'pending') continue;
    if (result.state !== 'approved' || !/^[A-Za-z0-9_-]{43}$/.test(result.agentToken) ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(result.hostId)) throw Error('配对被拒绝、已领取或已过期');
    approved = result; break;
  }
  if (!approved) throw Error('管理员确认超时，请重新申请链接');
  const folder = join(dataDir, approved.hostId);
  protectDirectory(dataDir); protectDirectory(folder);
  const nativeUrl = new URL('/agent/remote-commander-native.mjs', controller);
  const ptyUrl = new URL('/agent/native-pty.py', controller);
  const [agentResponse, ptyResponse] = await Promise.all([
    fetch(nativeUrl, { signal: AbortSignal.timeout(15000) }),
    platform === 'windows' ? Promise.resolve(null) : fetch(ptyUrl, { signal: AbortSignal.timeout(15000) })
  ]);
  if (!agentResponse.ok) throw Error('下载原生 Agent 失败');
  if (ptyResponse && !ptyResponse.ok) throw Error('下载原生 PTY 组件失败');
  const agentSource = await agentResponse.text();
  const ptySource = ptyResponse ? await ptyResponse.text() : null;
  const tokenPath = join(folder, 'agent-token');
  protectedFile(tokenPath, approved.agentToken + '\n');
  const agentFile = join(folder, 'remote-commander-native.mjs');
  protectedFile(agentFile, agentSource);
  // The user already gave explicit high-privilege ENABLE_ROOT_AGENT consent.
  // A root-only, owner-protected local marker allows the trusted controller to
  // supply file roots outside /root without silently changing ordinary Agents.
  if (rootOneShot) protectedFile(join(folder, 'trust-controller-roots'), 'RCM_TRUST_CONTROLLER_ROOTS_V1\n');
  if (ptySource) protectedFile(join(folder, 'native-pty.py'), ptySource);
  if (platform !== 'windows') log('交互式 PTY 终端需要设备具备 Python 3；普通文件和命令仍无需 Python 3。');
  const starter = join(folder, 'start-agent.mjs');
  const env = { RCM_CONTROLLER_URL: controller.origin, RCM_HOST_ID: approved.hostId,
    RCM_AGENT_TOKEN_FILE: tokenPath, RCM_ALLOWED_ROOT: home };
  protectedFile(starter, `import { spawn } from 'node:child_process';\nconst env={...process.env,...${JSON.stringify(env)}};\nconst child=spawn(process.execPath,[${JSON.stringify(agentFile)}],{stdio:'inherit',env});\nchild.once('exit',code=>{process.exitCode=code??0;});\n`);
  log('配对成功：' + approved.hostId);
  if (rootOneShot) {
    // The explicit ENABLE_ROOT_AGENT confirmation above covers both pairing and service setup.
    // The existing root installer still validates root-owned credentials and managed unit paths.
    const rootServiceScript = join(folder, 'autostart-root.sh');
    protectedFile(rootServiceScript, rootAutostartSource);
    rl.close();
    const child = spawn('bash', [rootServiceScript, 'install', approved.hostId],
      { stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.end('ENABLE_ROOT_AGENT\n');
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => resolve(code));
    });
    if (exitCode !== 0) throw Error('配对凭据已保存，但系统服务安装失败；无需重新配对，可在本机重新运行 autostart-root.sh install。');
    log('root 系统服务已启用，重启或断线后自动重连，不必再次输入配对码。');
    log('终端执行仍需管理员为此主机和 MCP 客户端显式授权 exec。');
  } else {
    log('再次启动：node ' + starter);
    log('现在将自动建立加密连接；此终端保持运行即可自动重连。');
    log('如需登录后自动运行，请在用户授权下配置系统用户级启动项。');
    rl.close();
    const child = spawn(process.execPath, [starter], { stdio: 'inherit' });
    child.once('exit', code => { process.exitCode = code ?? 0; });
  }
} catch (e) {
  rl.close(); console.error('[Remote Commander] ' + (e instanceof Error ? e.message : '配对失败'));
  process.exitCode = 1;
}
