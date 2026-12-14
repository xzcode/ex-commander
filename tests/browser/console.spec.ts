import { test, expect, type APIRequestContext } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const password = readFileSync('secrets/admin_password', 'utf8').trim();
let csrf = '';
let sessionCookie: Awaited<ReturnType<APIRequestContext['storageState']>>['cookies'][number] | undefined;
const unique = randomUUID().slice(0, 8);
const hostId = `browser-fixture-${unique}`;
const filePath = `/home/commander/workspace/browser-sample-${unique}.txt`;
const post = async (request: APIRequestContext, url: string, data: unknown) => {
  const response = await request.post(url, { headers: { Origin: 'http://localhost:3100', 'X-CSRF-Token': csrf }, data });
  expect(response.ok(), await response.text()).toBeTruthy(); return response.json();
};
test.beforeAll(async ({ request }) => {
  const loggedIn = await post(request, '/api/login', { username: 'admin', password });
  csrf = loggedIn.csrf;
  sessionCookie = (await request.storageState()).cookies.find(c => c.name === 'rcm_session');
  if (!sessionCookie) throw Error('The isolated test admin session cookie was not stored');
  const credential = await post(request, '/api/credentials', { name: 'Disposable CI credential', secret: { kind: 'privateKey', privateKey: readFileSync(process.env.INTEGRATION_SSH_KEY!, 'utf8') } });
  await post(request, '/api/hosts', { _id: hostId, name: 'CI · Linux workspace', address: 'rcm-ssh-fixture', port: 22, username: 'commander', credentialId: credential.id, fingerprint: process.env.INTEGRATION_SSH_FINGERPRINT, platform: 'linux', roots: ['/home/commander/workspace'], allowExec: true, enabled: true, tags: ['isolated-ci'] });
  await post(request, '/api/tools/write_file', { host_id: hostId, path: filePath, content: 'browser-original\n' });
});
test.beforeEach(async ({ page }) => {
  page.on('pageerror', error => console.error('BROWSER_PAGE_ERROR:', error.message.slice(0, 800)));
  page.on('console', message => { if (message.type() === 'error') console.error('BROWSER_CONSOLE_ERROR:', message.text().slice(0, 800)); });
  if (!sessionCookie) throw Error('Missing fixture session cookie');
  // Seed a new isolated browser context with the *same* valid session rather
  // than posting /api/login for every test and tripping the production 8/min
  // login limiter. This cookie exists only in the disposable CI browser.
  await page.context().addCookies([sessionCookie]);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '欢迎回来，admin' })).toBeVisible();
});
test('EX Commander console follows browser language and persists language preference', async ({ page }) => {
  await expect(page).toHaveTitle('EX Commander');
  const picker = page.getByTestId('language-preference');
  await expect(picker).toHaveValue('auto');
  await picker.selectOption('en');
  await expect(page.getByRole('heading', { name: 'Welcome back, admin' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Hosts', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.reload();
  await expect(page.getByTestId('language-preference')).toHaveValue('en');
  await expect(page.getByRole('heading', { name: 'Welcome back, admin' })).toBeVisible();
  await page.getByTestId('language-preference').selectOption('zh-CN');
  await expect(page.getByRole('heading', { name: '欢迎回来，admin' })).toBeVisible();
  await page.getByTestId('language-preference').selectOption('auto');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
});

test('fresh English browser has English login and persistent Chinese override', async ({ browser }) => {
  const context = await browser.newContext({ locale: 'en-US', baseURL: 'http://localhost:3100' });
  try {
    const page = await context.newPage();
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'EX Commander' })).toBeVisible();
    await expect(page.getByLabel('Username', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await page.getByTestId('language-preference').selectOption('zh-CN');
    await expect(page.getByLabel('用户名', { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByTestId('language-preference')).toHaveValue('zh-CN');
    await expect(page.getByRole('button', { name: '登录控制台' })).toBeVisible();
  } finally { await context.close(); }
});

test('browser login form accepts valid administrator credentials', async ({ page }) => {
  await page.context().clearCookies();
  await page.goto('/');
  await page.getByLabel('用户名', { exact: true }).fill('admin');
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录控制台' }).click();
  await expect(page.getByRole('heading', { name: '欢迎回来，admin' })).toBeVisible();
});
test('Host Management guide covers agent setup, sudo and direct SSH with live navigation', async ({ page }) => {
  await page.getByRole('button', { name: '主机管理', exact: true }).click();
  await page.getByRole('button', { name: '使用帮助', exact: true }).click();
  await expect(page.getByRole('heading', { name: '主机管理使用帮助' })).toBeVisible();
  await expect(page.locator('[data-testid="help-agent-create-user"]')).toContainText('useradd -m -s /bin/bash agent');
  await expect(page.locator('[data-testid="help-agent-linger"]')).toContainText('loginctl enable-linger agent');
  await expect(page.locator('[data-testid="help-agent-autostart"]')).toContainText('/agent/autostart.sh');
  await expect(page.getByRole('button', { name: '复制命令' }).first()).toBeVisible();

  await page.getByRole('tab', { name: 'sudo 权限（高级）' }).click();
  await expect(page.locator('[data-testid="help-sudo-policy"]')).toContainText('NOPASSWD');
  await page.getByText('完整 sudo，需密码（高风险）', { exact: true }).click();
  await expect(page.locator('[data-testid="help-sudo-policy"]')).toContainText('ALL=(ALL:ALL) ALL');
  await expect(page.locator('[data-testid="help-sudo-install"]')).toContainText('install-sudo');
  await expect(page.getByText('ENABLE_AGENT_SUDO', { exact: false }).first()).toBeVisible();

  await page.getByRole('tab', { name: '直接 SSH（密码或密钥）' }).click();
  await expect(page.getByText('不安装 Agent，也可以直接连接服务器')).toBeVisible();
  await expect(page.getByText('首次确认服务器身份', { exact: false })).toBeVisible();

  await page.getByRole('tab', { name: '已有 Agent 与故障排查' }).click();
  await page.getByText('已经配对的 Agent 如何升级？需要重新配对吗？').click();
  await expect(page.locator('[data-testid="help-agent-upgrade"]')).toContainText('/agent/upgrade.sh');
  await page.getByText('需要完整 root Agent，应该怎么做？').click();
  await expect(page.locator('[data-testid="help-agent-root-install"]')).toContainText('/agent/autostart-root.sh');

  await page.getByRole('tab', { name: '创建 Agent 账号与配对' }).click();
  await page.getByRole('button', { name: '去生成一次性配对码' }).click();
  await expect(page.getByRole('heading', { name: '主机管理' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: '快速配对 · 无公网 IP 主机' })).toBeVisible();
});
test('dashboard and host management render real persisted configuration', async ({ page }) => {
  await expect(page.getByText('CI · Linux workspace', { exact: true }).first()).toBeVisible();
  await page.screenshot({ path: 'test-results/console-overview.png', fullPage: true });
  await page.getByRole('button', { name: '主机管理', exact: true }).click();
  await expect(page.getByRole('heading', { name: '主机管理' })).toBeVisible();
  await page.getByRole('button', { name: '检查连接', exact: true }).click(); await expect(page.getByText('SSH 身份认证与主机指纹校验成功')).toBeVisible();
  await page.screenshot({ path: 'test-results/console-hosts.png', fullPage: true });
});
test('direct SSH host can save and verify encrypted password without visiting credentials page', async ({ page }) => {
  const name = 'CI password SSH ' + unique;
  const id = 'ci-inline-password-' + unique;
  const fixturePassword = 'rcm-ci-password-test-only-2026';
  try {
  await page.getByRole('button', { name: '主机管理', exact: true }).click();
  await page.getByRole('button', { name: '手动添加主机' }).click();
  const dialog = page.getByRole('dialog', { name: '添加主机' });
  const inputOf = (label: string) => dialog.locator('.el-form-item').filter({ hasText: label }).locator('input').first();
  await expect(inputOf('主机 ID')).toHaveValue(/^ssh-[0-9a-f]{12}$/);
  await inputOf('主机 ID').fill('invalid.host.id');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog.getByText('主机 ID 只能使用', { exact: false })).toBeVisible();
  await inputOf('主机 ID').fill(id);
  await inputOf('显示名称').fill(name);
  await dialog.locator('.el-form-item').filter({ hasText: '连接方式' }).locator('.el-select').click();
  await page.getByText('直接 SSH（公网 IP / 内网 VPN / DDNS）', { exact: true }).click();
  await inputOf('地址').fill('rcm-ssh-fixture');
  await inputOf('登录账号').fill('commander');
  await dialog.getByText('直接输入 SSH 密码', { exact: true }).click();
  await dialog.getByPlaceholder('输入目标服务器的 SSH 登录密码').fill(fixturePassword);
  // User no longer needs to paste a host fingerprint. The server reads
  // only the SSH server key, then asks the owner to trust it *before* saving.
  await dialog.locator('.el-form-item').filter({ hasText: '允许的 SFTP 根目录' }).locator('textarea').fill('/home/commander/workspace');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  const trust = page.getByRole('dialog', { name: '首次连接 · 确认服务器身份' });
  await expect(trust).toBeVisible();
  await expect(trust).toContainText(process.env.INTEGRATION_SSH_FINGERPRINT!);
  await trust.getByRole('button', { name: '信任并保存' }).click();
  await expect(page.getByText('SSH 密码已加密存储', { exact: false })).toBeVisible();
  const host = page.getByRole('row').filter({ hasText: name });
  await expect(host).toBeVisible();
  await host.getByRole('button', { name: '检查连接' }).click();
  await expect(page.getByText('SSH 身份认证与主机指纹校验成功')).toBeVisible();
  const stored = await page.evaluate(async () => {
    const response = await fetch('/api/credentials', { credentials: 'same-origin' });
    if (!response.ok) throw Error('Could not list credentials');
    return response.text();
  });
  expect(stored).not.toContain(fixturePassword);
  expect(stored).not.toContain('ciphertext');
  } finally {
    // Browser tests share one isolated fixture database. A temporary test host
    // must not change which server later terminal tests select by default.
    await page.evaluate(async hostId => {
      const login = await fetch('/api/me', { credentials: 'same-origin' }).then(r => r.json());
      const hosts = await fetch('/api/hosts', { credentials: 'same-origin' }).then(r => r.json());
      const host = hosts.find((h: any) => h._id === hostId);
      if (!host) return;
      const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': login.csrf };
      const deleted = await fetch('/api/hosts/' + encodeURIComponent(hostId), {
        method: 'DELETE', credentials: 'same-origin', headers,
        body: JSON.stringify({ confirmation: hostId })
      });
      if (!deleted.ok) throw Error('Fixture host cleanup failed: HTTP ' + deleted.status);
      const credential = await fetch('/api/credentials/' + encodeURIComponent(host.credentialId), {
        method: 'DELETE', credentials: 'same-origin', headers, body: '{}'
      });
      if (!credential.ok) throw Error('Fixture password cleanup failed: HTTP ' + credential.status);
    }, id);
  }
});
test('quick pair creates a short-lived URL and opens the public installation page', async ({ page, context }) => {
  await page.getByRole('button', { name: '主机管理', exact: true }).click();
  await page.getByRole('button', { name: '快速配对新设备' }).click();
  const dialog = page.getByRole('dialog', { name: '快速配对 · 无公网 IP 主机' });
  await dialog.getByPlaceholder('给新设备取个名字').fill('CI quick link');
  await dialog.getByRole('button', { name: '生成一次性接入链接' }).click();
  const linkField = dialog.locator('input[readonly]').first();
  await expect(linkField).toHaveValue(/\/pair\/#/);
  const link = await linkField.inputValue();
  const invitation = new URL(link);
  expect(invitation.pathname).toBe('/pair/');
  expect(invitation.hash).toMatch(/^#[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
  await expect(dialog.locator('#admin-command')).toContainText('/agent/bootstrap.sh');
  await dialog.getByRole('button', { name: 'Linux sudo 一次接入（root）' }).click();
  await expect(dialog.locator('#admin-command')).toContainText('sudo bash -c');
  await expect(dialog.locator('#admin-command')).toContainText('--linux-root-once');
  await expect(dialog.locator('#admin-command')).not.toContainText(invitation.hash.slice(1));
  await expect(dialog.getByText('拥有该主机 exec 授权', { exact: false })).toBeVisible();
  await dialog.getByRole('button', { name: 'macOS / Linux' }).click();
  await expect(dialog.locator('#admin-invite')).toHaveText(invitation.hash.slice(1));
  await expect(dialog.locator('#admin-pty-upgrade')).toContainText('/agent/upgrade.sh');
  await expect(dialog.locator('#admin-autostart-install')).toContainText('/agent/autostart.sh');
  await expect(dialog.locator('#admin-autostart-status')).toContainText('status');
  await expect(dialog.locator('#admin-autostart-remove')).toContainText('remove');
  await dialog.getByRole('button', { name: 'Windows 自启' }).click();
  await expect(dialog.locator('#admin-autostart-install')).toContainText('/agent/autostart.ps1');
  await dialog.getByRole('button', { name: 'Linux 自启' }).click();
  await expect(dialog.locator('#admin-autostart-install')).toContainText('/agent/autostart.sh');
  await dialog.getByRole('button', { name: 'Linux sudo（高级）' }).click();
  await expect(dialog.locator('#admin-autostart-install')).toContainText('install-sudo');
  await expect(dialog.getByText('ENABLE_AGENT_SUDO', { exact: false })).toBeVisible();
  await dialog.getByRole('button', { name: 'Linux root（高级）' }).click();
  await expect(dialog.locator('#admin-autostart-install')).toContainText('/agent/autostart-root.sh');
  await expect(dialog.locator('section[aria-label="Agent 登录自启与掉线恢复"]')).toContainText('ENABLE_ROOT_AGENT');
  await dialog.getByRole('button', { name: 'Linux 自启' }).click();
  await dialog.getByRole('button', { name: 'Windows PowerShell' }).click();
  await expect(dialog.locator('#admin-command')).toContainText('/agent/bootstrap.ps1');
  await dialog.getByRole('button', { name: 'macOS / Linux' }).click();
  await expect(dialog.locator('#admin-command')).toContainText('/agent/bootstrap.sh');
  const devicePage = await context.newPage();
  await devicePage.goto(link);
  await expect(devicePage.getByRole('heading', { name: '连接这台电脑' })).toBeVisible();
  await expect(devicePage.locator('#ptyUpgradeCommand')).toContainText('/agent/upgrade.sh');
  await expect(devicePage.locator('#invite')).toHaveText(invitation.hash.slice(1));
  await expect(devicePage.locator('#command')).toContainText('/agent/bootstrap.sh');
  await devicePage.getByRole('button', { name: 'Linux sudo 一次接入（root）' }).click();
  await expect(devicePage.locator('#command')).toContainText('--linux-root-once');
  await expect(devicePage.locator('#command')).not.toContainText(invitation.hash.slice(1));
  await expect(devicePage.locator('#rootOnceWarning')).toBeVisible();
  await devicePage.getByRole('button', { name: 'Windows PowerShell' }).click();
  await expect(devicePage.locator('#rootOnceWarning')).toBeHidden();
  await expect(devicePage.locator('#command')).toContainText('/agent/bootstrap.ps1');
  await devicePage.getByRole('button', { name: 'macOS / Linux' }).click();
  await expect(devicePage.locator('#command')).toContainText('/agent/bootstrap.sh');
  await expect(devicePage.locator('#startupInstall')).toContainText('/agent/autostart.sh');
  await devicePage.locator('#windowsAutostart').click();
  await expect(devicePage.locator('#startupInstall')).toContainText('/agent/autostart.ps1');
  await devicePage.locator('#linuxAutostart').click();
  await expect(devicePage.locator('#startupStatus')).toContainText('status');
  await devicePage.locator('#linuxSudoAutostart').click();
  await expect(devicePage.locator('#startupInstall')).toContainText('install-sudo');
  await expect(devicePage.locator('#sudoWarning')).toBeVisible();
  await devicePage.locator('#rootAutostart').click();
  await expect(devicePage.locator('#startupInstall')).toContainText('/agent/autostart-root.sh');
  await expect(devicePage.locator('#rootWarning')).toBeVisible();
  await devicePage.locator('#linuxAutostart').click();
  await expect(devicePage.locator('#rootWarning')).toBeHidden();
  await devicePage.close();
});
test('Monaco saves a remote file with revision protection', async ({ page }) => {
  await page.getByRole('button', { name: '文件工作区', exact: true }).click();
  await page.getByRole('button', { name: filePath.split('/').pop()!, exact: true }).click();
  try {
    await expect(page.locator('.file-editor .code-editor')).toBeVisible({ timeout: 8000 });
  } catch (error) {
    console.log('FILE_EDITOR_DEBUG:', (await page.locator('body').innerText()).slice(-2500));
    throw error;
  }
  console.log('FILE_EDITOR_DEBUG:', (await page.locator('.file-editor').innerText()).slice(-500));
  const editor = page.locator('.monaco-editor'); await expect(editor).toBeVisible();
  await page.locator('.monaco-editor .view-lines').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText('browser-saved');
  await page.getByRole('button', { name: '保存修改', exact: true }).click(); await expect(page.getByText('文件已保存', { exact: true })).toBeVisible();
  const saved = await page.evaluate(async ({ hostId, filePath }) => {
    const identity = await (await fetch('/api/me')).json();
    return (await fetch('/api/tools/read_file', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': identity.csrf }, body: JSON.stringify({ host_id: hostId, path: filePath }) })).json();
  }, { hostId, filePath });
  expect(saved.content).toBe('browser-saved'); await page.screenshot({ path: 'test-results/console-files.png', fullPage: true });
});
test('browser terminal authenticates WebSocket and transmits interactive input', async ({ page }) => {
  await page.getByRole('button', { name: '远程终端', exact: true }).click();
  await page.locator('.topbar .el-select').click();
  await page.getByText('CI · Linux workspace', { exact: true }).last().click();
  await page.getByRole('button', { name: '启动会话', exact: true }).click();
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  const input = page.locator('.xterm-helper-textarea'); await input.focus(); await input.pressSequentially("printf 'BROWSER_%s\\n' OK"); await input.press('Enter');
  await expect.poll(async () => page.evaluate(async () => {
    const identity = await (await fetch('/api/me')).json(); const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': identity.csrf };
    const sessions = await (await fetch('/api/tools/list_sessions', { method: 'POST', headers, body: '{}' })).json();
    const session = sessions.find((s: any) => s.state === 'running'); if (!session) return '';
    const result = await (await fetch('/api/tools/read_process_output', { method: 'POST', headers, body: JSON.stringify({ session_id: session.session_id }) })).json(); return result.output ?? '';
  })).toContain('BROWSER_OK');
  await page.screenshot({ path: 'test-results/console-terminal.png', fullPage: true }); await page.getByRole('button', { name: '结束连接', exact: true }).click();
});

test('MCP bulk authorization selects current hosts with escalating permissions', async ({ page }) => {
  await page.getByRole('button', { name: 'MCP 接入', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'MCP 接入与授权' })).toBeVisible();
  const fixture = page.locator('.grant-row').filter({ hasText: 'CI · Linux workspace' }).first();
  await page.getByRole('button', { name: /^全部只读/ }).click();
  await expect(fixture.getByRole('checkbox', { name: '读取' })).toBeChecked();
  await expect(fixture.getByRole('checkbox', { name: '写入' })).not.toBeChecked();
  await expect(fixture.getByRole('checkbox', { name: '终端执行' })).not.toBeChecked();
  await page.getByRole('button', { name: /^全部读写/ }).click();
  await expect(fixture.getByRole('checkbox', { name: '写入' })).toBeChecked();
  await expect(fixture.getByRole('checkbox', { name: '终端执行' })).not.toBeChecked();
  await page.getByRole('button', { name: /^全部可用权限/ }).click();
  const confirm = page.getByRole('dialog', { name: '确认批量授权终端执行' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '确认选择' }).click();
  await expect(fixture.getByRole('checkbox', { name: '终端执行' })).toBeChecked();
  await page.getByRole('button', { name: '清空选择' }).click();
  await expect(fixture.getByRole('checkbox', { name: '读取' })).not.toBeChecked();
  await page.getByRole('button', { name: /^全部只读/ }).click();
  await page.getByRole('button', { name: '生成令牌', exact: true }).click();
  await expect(page.getByText('令牌只在这里显示一次。', { exact: false })).toBeVisible();
});

test('admin explicitly creates a future-host dynamic MCP token without altering snapshots', async ({ page }) => {
  await page.getByRole('button', { name: 'MCP 接入', exact: true }).click();
  await page.getByText('动态全部服务器（含未来新增）', { exact: true }).click();
  await expect(page.getByText('动态模式会自动包含未来新增的服务器', { exact: false })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: '读取' })).toBeChecked();
  await page.getByText('终端执行', { exact: true }).click();
  await page.getByRole('button', { name: '生成令牌', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: '确认动态授权全部服务器' });
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText('未来新增');
  await confirmation.getByRole('button', { name: '确认创建' }).click();
  await expect(page.getByText('令牌只在这里显示一次。', { exact: false })).toBeVisible();
  await expect(page.getByText('动态全部服务器', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('读取 / 终端执行', { exact: true })).toBeVisible();
  await page.getByText('指定服务器 / 静态全部', { exact: true }).click();
  await expect(page.getByRole('button', { name: /^全部只读/ })).toBeVisible();
});

test('personal MCP Token form accepts a 365-day duration', async ({ page }) => {
  await page.getByRole('button', { name: 'MCP 接入', exact: true }).click();
  await expect(page.getByText('最长 365 天，默认 30 天', { exact: false })).toBeVisible();
  const nameField = page.getByPlaceholder('客户端名称').first();
  await nameField.fill('CI 365-day token');
  const expiry = page.locator('.panel').first().locator('.el-input-number input').first();
  await expiry.fill('365');
  await expiry.press('Tab');
  await expect(expiry).toHaveValue('365');
  await page.getByRole('button', { name: /^全部只读/ }).click();
  await page.getByRole('button', { name: '生成令牌', exact: true }).click();
  await expect(page.getByText('令牌只在这里显示一次。', { exact: false })).toBeVisible();
  const tokens = await page.evaluate(async () => {
    const response = await fetch('/api/tokens', { credentials: 'same-origin' });
    if (!response.ok) throw Error('Token listing failed: HTTP ' + response.status);
    return response.json();
  });
  const created = tokens.find((entry: any) => entry.name === 'CI 365-day token');
  expect(created).toBeTruthy();
  const remaining = new Date(created.expiresAt).getTime() - Date.now();
  expect(remaining).toBeGreaterThan(364 * 86400000);
  expect(remaining).toBeLessThanOrEqual(365 * 86400000);
});
