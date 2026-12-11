import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { uploadAttachmentStream } from '../src/attachment-upload.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { Auth } from '../src/auth.js';
import { Operations } from '../src/operations.js';
import { createHttp } from '../src/http.js';
import { writeBackup, restoreBackup } from '../src/backup.js';
import { pkce, unseal } from '../src/security.js';
import ssh2 from 'ssh2';
import { can } from '../src/domain.js';

const mongoUri = process.env.INTEGRATION_MONGO_URI;
const sshKeyFile = process.env.INTEGRATION_SSH_KEY;
const sshFingerprint = process.env.INTEGRATION_SSH_FINGERPRINT;
if (!mongoUri || !sshKeyFile || !sshFingerprint) throw new Error('Integration tests require an explicitly configured disposable MongoDB and SSH fixture');
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):/.test(mongoUri)) throw new Error('Integration database must be loopback; never run against a production database');

test('isolated MongoDB, SSH/SFTP, HTTP, MCP, OAuth and encrypted migration', { timeout: 300000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rcm-integration-'));
  const password = randomBytes(24).toString('base64url'), master = randomBytes(32);
  await writeFile(join(directory, 'master'), master.toString('base64'), { mode: 0o600 });
  await writeFile(join(directory, 'password'), password, { mode: 0o600 });
  Object.assign(process.env, { PUBLIC_URL: 'http://127.0.0.1:3100', HOST: '127.0.0.1', PORT: '3100', MASTER_KEY_FILE: join(directory, 'master'), BOOTSTRAP_PASSWORD_FILE: join(directory, 'password'), BOOTSTRAP_USERNAME: 'admin', OAUTH_REDIRECT_HOSTS: 'chatgpt.com', SECONDARY_PUBLIC_URL: 'http://127.0.0.1:3101', MONGO_URI: mongoUri, MONGO_DB: `rcm_it_${randomUUID().replaceAll('-', '')}`, WEB_ROOT: resolve('../web/dist') });
  delete process.env.MONGO_PASSWORD_FILE;
  const config = loadConfig(), store = new Store(config), auth = new Auth(store), ops = new Operations(store, auth);
  let app: Awaited<ReturnType<typeof createHttp>> | undefined;
  let restored: Store | undefined; let cookie = '', csrf = '', bearer = '', readonlyToken = '', credentialId = '';
  const headers = () => ({ host: '127.0.0.1:3100', origin: config.origin, cookie, 'x-csrf-token': csrf });
  const request = (method: string, url: string, body?: unknown, extra: Record<string, string> = {}) => app!.inject({ method: method as any, url, headers: { ...headers(), ...extra }, ...(body === undefined ? {} : { payload: body as any }) });
  const call = async (name: string, args: unknown = {}) => { const response = await request('POST', `/api/tools/${name}`, args); assert.equal(response.statusCode, 200, response.body); return response.json(); };
  try {
    await store.connect(); await store.acquireLease(() => ops.close()); await auth.bootstrap(); app = await createHttp(ops); await app.listen({ host: '127.0.0.1', port: 3100 });
    await t.test('controller lease excludes a second instance', async () => {
      const second = new Store(config); await second.connect(); try { await assert.rejects(second.acquireLease(() => {}), /Another controller/); } finally { await second.close(); }
    });
    await t.test('login uses an HttpOnly cookie and CSRF protection', async () => {
      const response = await request('POST', '/api/login', { username: 'admin', password }); assert.equal(response.statusCode, 200, response.body);
      const setCookie = String(response.headers['set-cookie']); assert.match(setCookie, /HttpOnly/i); assert.match(setCookie, /SameSite=Strict/i);
      cookie = setCookie.split(';')[0]!; csrf = response.json().csrf;
      assert.equal((await request('POST', '/api/tools/list_hosts', {}, { 'x-csrf-token': 'wrong' })).statusCode, 403);
      assert.equal((await request('GET', '/api/me', undefined, { origin: 'https://untrusted.invalid' })).statusCode, 403);
      assert.equal((await request('GET', '/api/me', undefined, { host: 'attacker.invalid' })).statusCode, 403);
      assert.equal((await request('GET', '/api/me')).json().user.passwordHash, undefined);
    });
    await t.test('credential and host creation never echo secrets', async () => {
      const privateKey = await readFile(sshKeyFile!, 'utf8');
      const cr = await request('POST', '/api/credentials', { name: 'isolated fixture', secret: { kind: 'privateKey', privateKey } }); assert.equal(cr.statusCode, 200, cr.body); credentialId = cr.json().id;
      const response = await request('POST', '/api/hosts', { _id: 'fixture', name: 'Disposable SSH', address: '127.0.0.1', port: 22222, username: 'commander', credentialId, fingerprint: sshFingerprint, platform: 'linux', roots: ['/home/commander/workspace'], enabled: true, allowExec: true, tags: ['test'] }); assert.equal(response.statusCode, 200, response.body);
      const listed = await request('GET', '/api/credentials'); assert.ok(!listed.body.includes('ciphertext')); assert.ok(!listed.body.includes('PRIVATE KEY'));
      assert.equal((await call('host_probe', { host_id: 'fixture' })).ok, true);
    });
    await t.test('first-use SSH host key discovery never requires or stores credentials', async () => {
      const before = await store.col('credentials').countDocuments({});
      const detected = await request('POST', '/api/ssh/discover-host-key', {
        address: '127.0.0.1', port: 22222
      });
      assert.equal(detected.statusCode, 200, detected.body);
      assert.equal(detected.json().fingerprint, sshFingerprint);
      assert.equal(await store.col('credentials').countDocuments({}), before,
        'Discovering the host key must not store passwords or credentials');
      const invalid = await request('POST', '/api/ssh/discover-host-key', {
        address: 'ssh://127.0.0.1', port: 22222
      });
      assert.equal(invalid.statusCode, 400, invalid.body);
      const unexpected = await request('POST', '/api/ssh/discover-host-key', {
        address: '127.0.0.1', port: 22222, password: 'do-not-accept'
      });
      assert.equal(unexpected.statusCode, 400, unexpected.body);
      assert.equal(await store.col('credentials').countDocuments({}), before);
    });
    await t.test('inline SSH password creates a pinned host, rotates safely, and never echoes secrets', async () => {
      const password = 'rcm-ci-password-test-only-2026';
      const baseHost = {
        _id: 'inline-password-fixture', name: 'Isolated password SSH', transport: 'ssh',
        address: '127.0.0.1', port: 22222, username: 'commander', fingerprint: sshFingerprint,
        platform: 'linux', roots: ['/home/commander/workspace'], enabled: true,
        allowExec: false, tags: ['ci-password']
      };
      const before = await store.col('credentials').countDocuments({});
      const invalid = await request('POST', '/api/hosts/with-password', {
        host: { ...baseHost, _id: 'no-fingerprint', fingerprint: undefined }, password
      });
      assert.equal(invalid.statusCode, 400, invalid.body);
      assert.equal(await store.col('credentials').countDocuments({}), before, 'Invalid host must not create credentials');
      const mixed = await request('POST', '/api/hosts/with-password', {
        host: { ...baseHost, credentialId }, password
      });
      assert.equal(mixed.statusCode, 400, mixed.body);
      assert.equal(await store.col('credentials').countDocuments({}), before);

      const created = await request('POST', '/api/hosts/with-password', { host: baseHost, password });
      assert.equal(created.statusCode, 200, created.body);
      assert.equal(created.json().id, baseHost._id);
      assert.ok(created.json().credentialId);
      assert.ok(!created.body.includes(password));
      const host = await store.col('hosts').findOne({ _id: baseHost._id });
      assert.equal(host?.credentialId, created.json().credentialId);
      assert.equal(host?.revision, 1);
      const credential = await store.col('credentials').findOne({ _id: host?.credentialId });
      assert.equal(credential?.kind, 'password');
      assert.ok(credential?.ciphertext && !credential.ciphertext.includes(password));
      const decrypted = JSON.parse(unseal(credential!.ciphertext, master, credential!._id));
      assert.deepEqual(decrypted, { kind: 'password', password });
      const listed = await request('GET', '/api/credentials');
      assert.equal(listed.statusCode, 200, listed.body);
      assert.ok(!listed.body.includes(password));
      assert.ok(!listed.body.includes('ciphertext'));
      const publicHosts = await request('GET', '/api/hosts');
      assert.ok(!publicHosts.body.includes(password));
      assert.equal((await call('host_probe', { host_id: baseHost._id })).ok, true);

      const countAfterCreate = await store.col('credentials').countDocuments({});
      const duplicate = await request('POST', '/api/hosts/with-password', { host: baseHost, password });
      assert.notEqual(duplicate.statusCode, 200, 'Duplicate host ID must be refused');
      assert.equal(await store.col('credentials').countDocuments({}), countAfterCreate,
        'Failed insert must not leave an orphan encrypted credential');

      const badPin = await request('POST', '/api/hosts/with-password', {
        host: { ...baseHost, _id: 'inline-password-bad-pin', fingerprint: 'SHA256:' + 'A'.repeat(43) },
        password
      });
      assert.equal(badPin.statusCode, 200, badPin.body);
      await assert.rejects(call('host_probe', { host_id: 'inline-password-bad-pin' }),
        /SSH connection or authentication failed|fingerprint mismatch|HTTP 502|Request failed/);

      const wrong = await request('PUT', '/api/hosts/' + baseHost._id + '/with-password', {
        host: baseHost, password: 'incorrect-ci-only', expectedRevision: 1
      });
      assert.equal(wrong.statusCode, 200, wrong.body);
      assert.notEqual(wrong.json().credentialId, credential!._id);
      assert.equal((await store.col('credentials').findOne({ _id: credential!._id }))?.kind, 'password',
        'Existing credentials must remain intact: other hosts may share them');
      assert.equal((await store.col('hosts').findOne({ _id: baseHost._id }))?.revision, 2);
      const wrongProbe = await request('POST', '/api/tools/host_probe', { host_id: baseHost._id });
      assert.equal(wrongProbe.statusCode, 502, wrongProbe.body);
      const beforeConflict = await store.col('credentials').countDocuments({});
      const stale = await request('PUT', '/api/hosts/' + baseHost._id + '/with-password', {
        host: baseHost, password, expectedRevision: 1
      });
      assert.equal(stale.statusCode, 409, stale.body);
      assert.equal(await store.col('credentials').countDocuments({}), beforeConflict,
        'Stale revision must not leave an unused credential');

      const corrected = await request('PUT', '/api/hosts/' + baseHost._id + '/with-password', {
        host: baseHost, password, expectedRevision: 2
      });
      assert.equal(corrected.statusCode, 200, corrected.body);
      assert.equal((await call('host_probe', { host_id: baseHost._id })).ok, true);

      const audit = await store.col('audit_logs').find({
        action: { $in: ['host_password_create', 'host_password_update'] }
      }).toArray();
      assert.ok(audit.length >= 3);
      assert.ok(!JSON.stringify(audit).includes(password));
      assert.ok(!JSON.stringify(audit).includes('incorrect-ci-only'));
    });
    await t.test('generated SSH credentials are valid, encrypted, and expose only their public key', async () => {
      const created = await request('POST', '/api/credentials/generate', { name: 'CI generated key' });
      assert.equal(created.statusCode, 200, created.body);
      const { id, publicKey, publicKeyFingerprint } = created.json();
      assert.match(publicKey, /^ssh-ed25519 [A-Za-z0-9+/]+=* remote-commander-/);
      assert.match(publicKeyFingerprint, /^SHA256:/);
      assert.ok(!created.body.includes('PRIVATE KEY'));
      const saved = await store.col('credentials').findOne({ _id: id });
      assert.equal(saved?.kind, 'privateKey');
      assert.equal(saved?.publicKey, publicKey);
      assert.ok(saved?.ciphertext && !saved.ciphertext.includes('PRIVATE KEY'));
      const storedSecret = JSON.parse(unseal(saved!.ciphertext, master, id));
      const parsed = ssh2.utils.parseKey(storedSecret.privateKey);
      if (parsed instanceof Error) throw parsed;
      const key = Array.isArray(parsed) ? parsed[0] : parsed;
      assert.ok(key);
      assert.deepEqual(key!.getPublicSSH(), Buffer.from(publicKey.split(' ')[1], 'base64'));
      const listed = await request('GET', '/api/credentials');
      assert.equal(listed.statusCode, 200, listed.body);
      assert.ok(listed.body.includes(publicKey));
      assert.ok(!listed.body.includes('PRIVATE KEY') && !listed.body.includes('ciphertext'));
      const replaced = await request('PUT', `/api/credentials/${id}`, {
        name: 'Replaced test credential', secret: { kind: 'password', password: 'replace-fixture-only' }
      });
      assert.equal(replaced.statusCode, 200, replaced.body);
      const afterRotation = await store.col('credentials').findOne({ _id: id });
      assert.equal(afterRotation?.kind, 'password');
      assert.equal(afterRotation?.publicKey, undefined);
      assert.equal(afterRotation?.generated, undefined);
    });
    await t.test('bulk MCP token grants a snapshot of enabled hosts without future wildcard access', async () => {
      const fixture = await store.col('hosts').findOne({ _id: 'fixture' });
      assert.ok(fixture);
      await store.col('hosts').insertOne({ ...fixture, _id: 'bulk-second', name: 'Bulk Second Host', createdAt: new Date() });
      const broad = await request('POST', '/api/tokens', {
        name: 'bulk snapshot', days: 1,
        grants: [
          { hostId: 'fixture', capabilities: ['read', 'write', 'exec'] },
          { hostId: 'bulk-second', capabilities: ['read', 'write', 'exec'] }
        ]
      });
      assert.equal(broad.statusCode, 200, broad.body);
      const token = broad.json().token;
      const principal = await auth.bearer(token);
      assert.equal(can(principal, 'fixture', 'exec'), true);
      assert.equal(can(principal, 'bulk-second', 'exec'), true);
      await store.col('hosts').insertOne({
        ...fixture, _id: 'bulk-created-later', name: 'New host after token creation',
        allowExec: false, createdAt: new Date()
      });
      assert.equal(can(await auth.bearer(token), 'bulk-created-later', 'read'), false,
        'New hosts must not inherit existing MCP tokens');
      const listed = await ops.call(principal, 'list_hosts', {}) as Array<{host_id: string}>;
      assert.equal(listed.some(h => h.host_id === 'bulk-second'), true);
      assert.equal(listed.some(h => h.host_id === 'bulk-created-later'), false);
      const forbiddenExec = await request('POST', '/api/tokens', {
        name: 'bad exec', days: 1, grants: [{ hostId: 'bulk-created-later', capabilities: ['read', 'exec'] }]
      });
      assert.equal(forbiddenExec.statusCode, 403, forbiddenExec.body);
      const readonly = await request('POST', '/api/tokens', {
        name: 'safe read', days: 1, grants: [{ hostId: 'bulk-created-later', capabilities: ['read'] }]
      });
      assert.equal(readonly.statusCode, 200, readonly.body);
      const duplicate = await request('POST', '/api/tokens', {
        name: 'bad duplicate', days: 1,
        grants: [{ hostId: 'fixture', capabilities: ['read'] }, { hostId: 'fixture', capabilities: ['read'] }]
      });
      assert.equal(duplicate.statusCode, 400, duplicate.body);
    });
    await t.test('dynamic MCP token includes new hosts, respects host switches, and remains revocable', async () => {
      const created = await request('POST', '/api/tokens', {
        name: 'dynamic all-current-and-future', days: 1,
        authorizationMode: 'dynamic_all', dynamicCapabilities: ['read', 'write']
      });
      assert.equal(created.statusCode, 200, created.body);
      const raw = created.json().token;
      const stored = await store.col('tokens').findOne({ _id: (await import('../src/security.js')).sha256(raw) });
      assert.equal(stored?.authorizationMode, 'dynamic_all');
      assert.deepEqual(stored?.grants, []);
      assert.deepEqual(stored?.dynamicCapabilities, ['read', 'write']);
      const p = await auth.bearer(raw);
      assert.equal(can(p, 'future-dynamic-host', 'read'), true);
      assert.equal(can(p, 'future-dynamic-host', 'exec'), false);
      const base = await store.col('hosts').findOne({ _id: 'fixture' });
      assert.ok(base);
      await store.col('hosts').insertOne({
        ...base, _id: 'future-dynamic-host', name: 'Future dynamic host',
        allowExec: false, enabled: true, createdAt: new Date()
      });
      const listed = await ops.call(p, 'list_hosts', {}) as Array<{host_id: string}>;
      assert.ok(listed.some(h => h.host_id === 'future-dynamic-host'));
      assert.equal((await ops.call(p, 'host_probe', { host_id: 'future-dynamic-host' }) as any).ok, true);
      await assert.rejects(ops.call(p, 'start_process', { host_id: 'future-dynamic-host', command: 'id' }), /exec grant/);
      await store.col('hosts').updateOne({ _id: 'future-dynamic-host' }, { $set: { enabled: false } });
      assert.equal((await ops.call(p, 'list_hosts', {}) as Array<{host_id:string}>).some(h => h.host_id === 'future-dynamic-host'), false);
      await assert.rejects(ops.call(p, 'host_probe', { host_id: 'future-dynamic-host' }), /missing or disabled/);
      await store.col('hosts').updateOne({ _id: 'future-dynamic-host' }, { $set: { enabled: true } });
      const execCreated = await request('POST', '/api/tokens', {
        name: 'dynamic execution limited by host allowExec', days: 1, authorizationMode: 'dynamic_all',
        dynamicCapabilities: ['read', 'write', 'exec']
      });
      assert.equal(execCreated.statusCode, 200, execCreated.body);
      const execP = await auth.bearer(execCreated.json().token);
      await assert.rejects(ops.call(execP, 'start_process', { host_id: 'future-dynamic-host', command: 'id' }), /disabled for this host/);
      await store.col('hosts').updateOne({ _id: 'future-dynamic-host' }, { $set: { allowExec: true } });
      assert.equal((await ops.call(execP, 'host_probe', { host_id: 'future-dynamic-host' }) as any).ok, true);
      await store.col('hosts').updateOne({ _id: 'future-dynamic-host' }, { $set: { allowExec: false } });
      const mixed = await request('POST', '/api/tokens', {
        name: 'invalid mixed policy', days: 1, authorizationMode: 'dynamic_all',
        grants: [{ hostId: 'fixture', capabilities: ['read'] }], dynamicCapabilities: ['read']
      });
      assert.equal(mixed.statusCode, 400, mixed.body);
      const duplicate = await request('POST', '/api/tokens', {
        name: 'invalid duplicate capability', days: 1, authorizationMode: 'dynamic_all',
        dynamicCapabilities: ['read', 'read']
      });
      assert.equal(duplicate.statusCode, 400, duplicate.body);
      const listedTokens = await request('GET', '/api/tokens');
      const matching = listedTokens.json().find((t: any) => t._id === stored?._id);
      assert.equal(matching?.authorizationMode, 'dynamic_all');
      assert.deepEqual(matching?.dynamicCapabilities, ['read', 'write']);
      const revoked = await request('DELETE', `/api/tokens/${stored?._id}`, {});
      assert.equal(revoked.statusCode, 200, revoked.body);
      await assert.rejects(auth.bearer(raw), /Invalid or expired/);
      await store.col('hosts').deleteOne({ _id: 'future-dynamic-host' });
    });
    await t.test('personal MCP tokens support 365 days, reject 366, and retain 30-day default', async () => {
      const grant = [{ hostId: 'fixture', capabilities: ['read'] }];
      const started = Date.now();
      const oneYear = await request('POST', '/api/tokens', { name: 'one-year-token', days: 365, grants: grant });
      assert.equal(oneYear.statusCode, 200, oneYear.body);
      assert.ok(oneYear.json().token.startsWith('rcm_'));
      const oneYearDynamic = await request('POST', '/api/tokens', {
        name: 'one-year-dynamic', days: 365,
        authorizationMode: 'dynamic_all', dynamicCapabilities: ['read']
      });
      assert.equal(oneYearDynamic.statusCode, 200, oneYearDynamic.body);
      const list = (await request('GET', '/api/tokens')).json();
      for (const name of ['one-year-token', 'one-year-dynamic']) {
        const row = list.find((t: any) => t.name === name);
        assert.ok(row, name + ' should be listed');
        const delta = new Date(row.expiresAt).getTime() - started;
        assert.ok(delta >= 365 * 86400000 - 60000 && delta <= 365 * 86400000 + 60000);
      }
      const tooLong = await request('POST', '/api/tokens', { name: 'oversized-token', days: 366, grants: grant });
      assert.equal(tooLong.statusCode, 400, tooLong.body);
      const byDefault = await request('POST', '/api/tokens', { name: 'default-30-day', grants: grant });
      assert.equal(byDefault.statusCode, 200, byDefault.body);
      const defaultRow = (await request('GET', '/api/tokens')).json().find((t: any) => t.name === 'default-30-day');
      const defaultDelta = new Date(defaultRow.expiresAt).getTime() - started;
      assert.ok(defaultDelta >= 30 * 86400000 - 60000 && defaultDelta <= 30 * 86400000 + 60000);
    });
    await t.test('public ChatGPT DCR registers approved callback and completes PKCE OAuth', async () => {
      const metadata = await request('GET', '/.well-known/oauth-authorization-server');
      assert.equal(metadata.statusCode, 200, metadata.body);
      assert.equal(metadata.json().registration_endpoint, config.origin + '/oauth/register');
      assert.deepEqual(metadata.json().code_challenge_methods_supported, ['S256']);
      const publicRegister = (payload: unknown) => app!.inject({
        method: 'POST', url: '/oauth/register',
        headers: { host: '127.0.0.1:3100', 'content-type': 'application/json' },
        payload: payload as any
      });
      const callback = 'https://chatgpt.com/connector/oauth/fixture-callback-123';
      const registered = await publicRegister({
        client_name: 'ChatGPT test', redirect_uris: [callback],
        token_endpoint_auth_method: 'none',
        application_type: 'web',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'], scope: 'read write'
      });
      assert.equal(registered.statusCode, 201, registered.body);
      const client = registered.json();
      assert.match(client.client_id, /^[0-9a-f-]{36}$/);
      assert.equal(client.client_id_issued_at > 0, true);
      assert.equal(client.client_secret, undefined);
      assert.equal(client.token_endpoint_auth_method, 'none');
      assert.deepEqual(client.redirect_uris, [callback]);
      assert.equal(client.scope, 'read write');
      const registeredStable = await publicRegister({
        client_name: 'ChatGPT stable callback', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect']
      });
      assert.equal(registeredStable.statusCode, 201, registeredStable.body);
      for (const callbackUri of [
        'https://evil.example/callback',
        'https://chatgpt.com.attacker.example/connector/oauth/123',
        'https://chatgpt.com/redirect-to-another-domain'
      ]) {
        const invalid = await publicRegister({ client_name: 'Untrusted callback', redirect_uris: [callbackUri] });
        assert.equal(invalid.statusCode, 400, invalid.body);
      }
      const verifier = randomBytes(32).toString('base64url');
      const q = new URLSearchParams({
        client_id: client.client_id, redirect_uri: callback,
        response_type: 'code', code_challenge: pkce(verifier), code_challenge_method: 'S256',
        state: 'chatgpt-dcr-state', scope: 'read write', resource: config.audience
      });
      const begin = await request('GET', '/oauth/authorize?' + q);
      assert.equal(begin.statusCode, 302, begin.body);
      const id = new URLSearchParams(String(begin.headers.location).split('?')[1]).get('id')!;
      const approval = await request('POST', `/api/oauth/requests/${id}/approve`, {
        grants: [{ hostId: 'fixture', capabilities: ['read', 'write'] }]
      });
      assert.equal(approval.statusCode, 200, approval.body);
      const redirected = new URL(approval.json().redirect);
      assert.equal(redirected.origin, 'https://chatgpt.com');
      assert.equal(redirected.searchParams.get('state'), 'chatgpt-dcr-state');
      const tokenResponse = await request('POST', '/oauth/token', {
        grant_type: 'authorization_code', client_id: client.client_id,
        redirect_uri: callback, code: redirected.searchParams.get('code'),
        code_verifier: verifier, resource: config.audience
      });
      assert.equal(tokenResponse.statusCode, 200, tokenResponse.body);
      assert.equal(tokenResponse.json().scope, 'read write');
      const bearer = await auth.bearer(tokenResponse.json().access_token);
      assert.equal(can(bearer, 'fixture', 'read'), true);
      assert.equal(can(bearer, 'fixture', 'write'), true);
      assert.equal(can(bearer, 'fixture', 'exec'), false);
      const excessScope = new URLSearchParams({ ...Object.fromEntries(q), scope: 'exec' });
      assert.equal((await request('GET', '/oauth/authorize?' + excessScope)).statusCode, 400);
    });
    await t.test('one-link pairing creates an Agent host only after a matching device PIN', { timeout: 30000 }, async () => {
      const invite = await request('POST', '/api/pairings', { name: 'Living-room Linux' });
      assert.equal(invite.statusCode, 200, invite.body);
      const url = new URL(invite.json().invitationUrl);
      assert.equal(url.pathname, '/pair/');
      const [id, inviteToken] = url.hash.slice(1).split('.');
      assert.equal(id.length, 36); assert.equal(inviteToken.length, 43);
      const exposed = await request('GET', '/api/pairings');
      assert.ok(exposed.json().some((row: any) => row.id === id && row.state === 'invited'));
      assert.ok(!exposed.body.includes(inviteToken));
      const sshKey = await readFile(sshKeyFile!, 'utf8');
      const payload = { id, inviteToken, name: 'test-client', platform: 'linux',
        username: 'commander', sshPort: 22222, fingerprint: sshFingerprint,
        root: '/home/commander/workspace', privateKey: sshKey };
      const invalid = await request('POST', '/agent/pair/request', { ...payload, inviteToken: 'A'.repeat(43) });
      assert.equal(invalid.statusCode, 401, invalid.body);
      const first = await request('POST', '/agent/pair/request', payload);
      assert.equal(first.statusCode, 200, first.body);
      const { claimToken, verificationCode } = first.json();
      assert.match(verificationCode, /^\d{6}$/);
      assert.equal(claimToken.length, 43);
      assert.equal((await request('POST', '/agent/pair/request', payload)).statusCode, 401);
      const listed = await request('GET', '/api/pairings');
      assert.ok(listed.json().some((r: any) => r.id === id && r.state === 'requested'));
      for (const value of [inviteToken, sshKey, claimToken, verificationCode])
        assert.ok(!listed.body.includes(value));
      const pending = await request('POST', '/agent/pair/status', { id, claimToken });
      assert.equal(pending.statusCode, 200, pending.body);
      assert.equal(pending.json().state, 'pending');
      const wrongPin = await request('POST', '/api/pairings/' + id + '/approve', { verificationCode: '000000' === verificationCode ? '111111' : '000000' });
      assert.equal(wrongPin.statusCode, 403, wrongPin.body);
      const approval = await request('POST', '/api/pairings/' + id + '/approve', { verificationCode });
      assert.equal(approval.statusCode, 200, approval.body);
      const hostId = approval.json().hostId;
      const host = await store.col('hosts').findOne({ _id: hostId });
      assert.equal(host?.transport, 'agent'); assert.equal(host?.allowExec, false);
      assert.equal(host?.fingerprint, sshFingerprint);
      const credential = await store.col('credentials').findOne({ _id: host?.credentialId });
      assert.ok(credential?.ciphertext && !credential.ciphertext.includes(sshKey));
      const claim = await request('POST', '/agent/pair/status', { id, claimToken });
      assert.equal(claim.statusCode, 200, claim.body);
      assert.equal(claim.json().state, 'approved');
      assert.equal(claim.json().agentToken.length, 43);
      assert.equal((await request('POST', '/agent/pair/status', { id, claimToken })).json().state, 'completed');
      const agentRecord = await store.col('agents').findOne({ _id: hostId });
      assert.ok(!JSON.stringify(agentRecord).includes(claim.json().agentToken));
      const tokenFile = join(directory, 'paired-agent-token');
      await writeFile(tokenFile, claim.json().agentToken + '\n', { mode: 0o600 });
      const child = spawn(process.execPath, [resolve('../../agent/remote-commander-agent.mjs')], {
        cwd: resolve('../..'), env: { ...process.env, RCM_CONTROLLER_URL: config.origin,
          RCM_HOST_ID: hostId, RCM_AGENT_TOKEN_FILE: tokenFile, RCM_SSH_HOST: '127.0.0.1', RCM_SSH_PORT: '22222' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let output = '';
      child.stdout?.on('data', c => { output = (output + c.toString()).slice(-1000); });
      child.stderr?.on('data', c => { output = (output + c.toString()).slice(-1000); });
      try {
        let connected = false;
        for (let i = 0; i < 70; i++) {
          const rows = await request('GET', '/api/agents');
          if (rows.json().some((row: any) => row.hostId === hostId && row.connected)) { connected = true; break; }
          await delay(100);
        }
        assert.ok(connected, 'Paired Agent failed to connect: ' + output);
        assert.equal((await call('host_probe', { host_id: hostId })).ok, true);
        const path = '/home/commander/workspace/linked-file.txt';
        await call('write_file', { host_id: hostId, path, content: 'linked-file-ok\n' });
        assert.equal((await call('read_file', { host_id: hostId, path })).content, 'linked-file-ok\n');
        const deniedExec = await request('POST', '/api/tools/start_process', { host_id: hostId, command: 'id' });
        assert.equal(deniedExec.statusCode, 403, deniedExec.body);
        assert.equal((await request('POST', '/api/pairings/' + id + '/approve', { verificationCode })).statusCode, 403);
      } finally {
        child.kill('SIGTERM'); await delay(250);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      const other = await request('POST', '/api/pairings', { name: 'Rejected invite' });
      assert.equal(other.statusCode, 200, other.body);
      const otherParts = new URL(other.json().invitationUrl).hash.slice(1).split('.');
      assert.equal((await request('POST', '/api/pairings/' + otherParts[0] + '/reject', {})).statusCode, 200);
      const rejected = await request('POST', '/agent/pair/request', { ...payload, id: otherParts[0], inviteToken: otherParts[1] });
      assert.equal(rejected.statusCode, 401, rejected.body);
      const pairingPage = await request('GET', '/pair/');
      assert.equal(pairingPage.statusCode, 200, pairingPage.body);
      assert.match(pairingPage.body, /Remote Commander/);
      assert.equal((await request('GET', '/agent/quick-pair.mjs')).statusCode, 200);
    });
    await t.test('SSH-free native Agent pairs, manages files, searches, and runs permitted commands', { timeout: 90000 }, async () => {
      const invite = await request('POST', '/api/pairings', { name: 'Native computer' });
      assert.equal(invite.statusCode, 200, invite.body);
      const [id, inviteToken] = new URL(invite.json().invitationUrl).hash.slice(1).split('.');
      const device = await request('POST', '/agent/pair/request', {
        id, inviteToken, mode: 'native', name: 'native-device',
        platform: 'linux', username: 'native-user', sshPort: 22, root: directory
      });
      assert.equal(device.statusCode, 200, device.body);
      const approval = await request('POST', '/api/pairings/' + id + '/approve', { verificationCode: device.json().verificationCode });
      assert.equal(approval.statusCode, 200, approval.body);
      const hostId = approval.json().hostId;
      const host = await store.col('hosts').findOne({ _id: hostId });
      assert.equal(host?.transport, 'native');
      assert.equal(host?.allowExec, false);
      assert.equal(host?.credentialId, undefined);
      assert.equal(host?.fingerprint, undefined);
      const secret = await request('POST', '/agent/pair/status', { id, claimToken: device.json().claimToken });
      assert.equal(secret.statusCode, 200, secret.body);
      const tokenFile = join(directory, 'native-test-token');
      await writeFile(tokenFile, secret.json().agentToken + '\n', { mode: 0o600 });
      const child = spawn(process.execPath, [resolve('../../agent/remote-commander-native.mjs')], {
        cwd: resolve('../..'), env: { ...process.env, RCM_CONTROLLER_URL: config.origin,
          RCM_HOST_ID: hostId, RCM_AGENT_TOKEN_FILE: tokenFile, RCM_ALLOWED_ROOT: directory },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let agentOutput = '';
      child.stdout?.on('data', b => { agentOutput += b.toString().slice(0, 1000); });
      child.stderr?.on('data', b => { agentOutput += b.toString().slice(0, 1000); });
      try {
        let online = false;
        for (let i = 0; i < 100; i++) {
          if (ops.agents.online(hostId)) { online = true; break; }
          await delay(100);
        }
        assert.equal(online, true, 'Native Agent did not connect: ' + agentOutput.slice(-1200));
        assert.equal((await call('host_probe', { host_id: hostId })).native, true);
        const filename = join(directory, 'native-sample.txt');
        const written = await call('write_file', { host_id: hostId, path: filename, content: 'hello native\n' });
        assert.match(written.sha256, /^[a-f0-9]{64}$/);
        const first = await call('read_file', { host_id: hostId, path: filename });
        assert.equal(first.content, 'hello native\n');
        const updated = await call('edit_block', { host_id: hostId, path: filename,
          old_string: 'native', new_string: 'world', expected_sha256: first.sha256 });
        assert.notEqual(updated.sha256, first.sha256);
        assert.equal((await call('read_file', { host_id: hostId, path: filename })).content, 'hello world\n');
        assert.equal((await call('download_file', { host_id: hostId, path: filename })).data_base64, Buffer.from('hello world\n').toString('base64'));
        const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9X6sRjoAAAAASUVORK5CYII=', 'base64');
        const nativeImagePath = join(directory, 'native-screen.png');
        await call('upload_file', { host_id: hostId, path: nativeImagePath, data_base64: pngBytes.toString('base64') });
        const nativeImage = await call('view_image', { host_id: hostId, path: nativeImagePath });
        assert.equal(nativeImage.mimeType, 'image/png');
        assert.equal(nativeImage.data_base64, pngBytes.toString('base64'));
        const uploadPath = join(directory, 'native-large-upload.bin');
        const piece = Buffer.alloc(4 * 1024 * 1024, 0x9a), digest = createHash('sha256');
        const total = 33 * 1024 * 1024;
        const started = await call('begin_upload', { host_id: hostId, path: uploadPath, size: total });
        let received = 0;
        while (received < total) {
          const bytes = piece.subarray(0, Math.min(piece.length, total - received)); digest.update(bytes);
          const result = await call('upload_chunk', { upload_id: started.upload_id, offset: received, data_base64: bytes.toString('base64') });
          received += bytes.length; assert.equal(result.received, received);
        }
        const completed = await call('finish_upload', { upload_id: started.upload_id });
        assert.equal(completed.size, total); assert.equal(completed.sha256, digest.digest('hex'));
        assert.equal(createHash('sha256').update(await readFile(uploadPath)).digest('hex'), completed.sha256);
        await rm(uploadPath);
        const listed = await call('list_directory', { host_id: hostId, path: directory });
        assert.ok(listed.entries.some((e: any) => e.name === 'native-sample.txt'));
        const search = await call('start_search', { host_id: hostId, path: directory, pattern: 'hello world',
          searchType: 'content', literalSearch: true });
        let searchResult: any;
        for (let i = 0; i < 100; i++) {
          searchResult = await call('get_more_search_results', { session_id: search.session_id });
          if (searchResult.status !== 'running') break;
          await delay(50);
        }
        assert.equal(searchResult.status, 'completed');
        assert.ok(searchResult.results.some((r: any) => r.text === 'hello world'));
        const denied = await request('POST', '/api/tools/read_file', { host_id: hostId, path: '/etc/passwd' });
        assert.notEqual(denied.statusCode, 200);
        const blocked = await request('POST', '/api/tools/start_process', { host_id: hostId, command: 'id' });
        assert.equal(blocked.statusCode, 403);
        await store.col('hosts').updateOne({ _id: hostId }, { $set: { allowExec: true } });
        const process = await call('start_process', { host_id: hostId, command: 'printf native-process-ok', timeout_ms: 10000 });
        let data: any;
        for (let i = 0; i < 100; i++) {
          data = await call('read_process_output', { session_id: process.session_id });
          if (data.output.includes('native-process-ok')) break;
          await delay(100);
        }
        assert.match(data.output, /native-process-ok/);
        const ptySession = await call('start_process', {
          host_id: hostId,
          command: "printf 'NATIVE_PTY_INITIAL:'; stty size; read response; printf 'NATIVE_PTY_FINAL:'; stty size; printf 'NATIVE_PTY_INPUT=%s\\n' \"$response\"",
          pty: true, timeout_ms: 15000
        });
        assert.equal(ptySession.state, 'running');
        let ptyData: any;
        for (let i = 0; i < 80; i++) {
          ptyData = await call('read_process_output', { session_id: ptySession.session_id });
          if (ptyData.output.includes('NATIVE_PTY_INITIAL:30 100')) break;
          await delay(50);
        }
        assert.match(ptyData.output, /NATIVE_PTY_INITIAL:30 100/);
        const resized = await ops.processes.resize(await auth.web(cookie.split('=')[1]!), ptySession.session_id, 132, 44);
        assert.equal(resized.resized, true);
        await delay(150);
        await call('interact_with_process', { session_id: ptySession.session_id, input: 'test-pty-input\n' });
        for (let i = 0; i < 100; i++) {
          ptyData = await call('read_process_output', { session_id: ptySession.session_id });
          if (ptyData.output.includes('NATIVE_PTY_INPUT=test-pty-input')) break;
          await delay(50);
        }
        assert.match(ptyData.output, /NATIVE_PTY_FINAL:44 132/);
        assert.match(ptyData.output, /NATIVE_PTY_INPUT=test-pty-input/);
        assert.equal((await request('POST', '/api/agents/' + hostId + '/revoke', {})).statusCode, 200);
        await delay(250);
        assert.equal(ops.agents.online(hostId), false);
      } finally {
        child.kill('SIGTERM'); await delay(250);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    });
    await t.test('outbound Agent enrolls once, forwards SSH/SFTP, reconnects and revokes', { timeout: 30000 }, async () => {
      const agentHostId = 'agent-fixture';
      const created = await request('POST', '/api/hosts', {
        _id: agentHostId, name: 'NAT Agent fixture', transport: 'agent', address: '127.0.0.1',
        port: 22, username: 'commander', credentialId, fingerprint: sshFingerprint,
        platform: 'linux', roots: ['/home/commander/workspace'], enabled: true, allowExec: true, tags: ['isolated-agent']
      });
      assert.equal(created.statusCode, 200, created.body);
      const issue = await request('POST', `/api/agents/${agentHostId}/enrollment`, {});
      assert.equal(issue.statusCode, 200, issue.body);
      assert.equal(issue.json().enrollmentToken.length, 43);
      const bad = await request('POST', '/agent/enroll', { hostId: agentHostId, enrollmentToken: 'x'.repeat(43) });
      assert.equal(bad.statusCode, 401, bad.body);
      const enrollment = await request('POST', '/agent/enroll', { hostId: agentHostId, enrollmentToken: issue.json().enrollmentToken });
      assert.equal(enrollment.statusCode, 200, enrollment.body);
      const token = enrollment.json().agentToken;
      assert.equal(token.length, 43);
      assert.equal((await request('POST', '/agent/enroll', { hostId: agentHostId, enrollmentToken: issue.json().enrollmentToken })).statusCode, 401);
      const stored = await store.col('agents').findOne({ _id: agentHostId });
      assert.ok(stored?.credentialHash);
      assert.ok(!JSON.stringify(stored).includes(token));
      const credentialPath = join(directory, 'test-agent-token');
      await writeFile(credentialPath, token + '\n', { mode: 0o600 });
      const child = spawn(process.execPath, [resolve('../../agent/remote-commander-agent.mjs')], {
        cwd: resolve('../..'), env: { ...process.env,
          RCM_CONTROLLER_URL: config.origin, RCM_HOST_ID: agentHostId, RCM_AGENT_TOKEN_FILE: credentialPath,
          RCM_SSH_PORT: '22222', RCM_SSH_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe']
      });
      let agentLog = '';
      child.stdout?.on('data', chunk => { agentLog = (agentLog + chunk.toString()).slice(-1500); });
      child.stderr?.on('data', chunk => { agentLog = (agentLog + chunk.toString()).slice(-1500); });
      try {
        let isOnline = false;
        for (let n = 0; n < 70; n++) {
          const list = await request('GET', '/api/agents'); assert.equal(list.statusCode, 200, list.body);
          if (list.json().find((r: any) => r.hostId === agentHostId)?.connected) { isOnline = true; break; }
          if (child.exitCode !== null) break;
          await delay(100);
        }
        assert.equal(isOnline, true, 'Agent did not connect: ' + agentLog);
        assert.equal((await call('host_probe', { host_id: agentHostId })).ok, true);
        const path = '/home/commander/workspace/agent-test.txt';
        await call('write_file', { host_id: agentHostId, path, content: 'from-agent\n' });
        assert.equal((await call('read_file', { host_id: agentHostId, path })).content, 'from-agent\n');
        const session = await call('start_process', { host_id: agentHostId, command: 'printf agent-bridge-ok', timeout_ms: 10000 });
        let output = '';
        for (let n = 0; n < 80; n++) {
          const r = await call('read_process_output', { session_id: session.session_id });
          output = r.output; if (output.includes('agent-bridge-ok')) break; await delay(50);
        }
        assert.match(output, /agent-bridge-ok/);
        const revoked = await request('POST', `/api/agents/${agentHostId}/revoke`, {});
        assert.equal(revoked.statusCode, 200, revoked.body);
        assert.equal((await request('GET', '/api/agents')).json().find((r: any) => r.hostId === agentHostId)?.connected, false);
        const afterRevoke = await request('POST', '/api/tools/host_probe', { host_id: agentHostId });
        assert.equal(afterRevoke.statusCode, 503, afterRevoke.body);
      } finally {
        child.kill('SIGTERM');
        await delay(250);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    });
    await t.test('mismatched SSH host fingerprints fail closed', async () => {
      const row = await store.col('hosts').findOne({ _id: 'fixture' }); const wrong = { ...row, fingerprint: 'SHA256:' + Buffer.alloc(32, 7).toString('base64').replace(/=+$/, '') };
      await assert.rejects(ops.ssh.probe(wrong as any), /fingerprint mismatch/);
    });
    await t.test('SFTP reads, atomic writes, exact edits and stale revisions', async () => {
      const path = '/home/commander/workspace/code.txt'; await call('write_file', { host_id: 'fixture', path, content: 'alpha\nbeta\n' });
      const before = await call('read_file', { host_id: 'fixture', path }); assert.equal(before.content, 'alpha\nbeta\n'); assert.equal(before.complete, true);
      const edited = await call('edit_block', { host_id: 'fixture', path, old_string: 'beta', new_string: 'gamma', expected_sha256: before.sha256 }); assert.match(edited.diff, /gamma/);
      const stale = await request('POST', '/api/tools/write_file', { host_id: 'fixture', path, content: 'stale', expected_sha256: before.sha256 }); assert.equal(stale.statusCode, 409);
      assert.equal((await call('read_file', { host_id: 'fixture', path })).content, 'alpha\ngamma\n');
      assert.equal((await request('POST', '/api/tools/read_file', { host_id: 'fixture', path: '/etc/passwd' })).statusCode, 403);
    });
    await t.test('configurable 5 GB limit, staged SFTP upload, cancellation and no overwrite', { timeout: 45000 }, async () => {
      const settings = (await request('GET', '/api/settings')).json();
      assert.equal(settings.maxUploadBytes, 5_000_000_000);
      assert.equal((await call('get_config')).limits.uploadBytes, 5_000_000_000);
      const path = '/home/commander/workspace/large-chunked.bin';
      const oversized = await request('POST', '/api/tools/begin_upload', { host_id: 'fixture', path, size: 5_000_000_001 });
      assert.equal(oversized.statusCode, 413);
      const boundary = await call('begin_upload', { host_id: 'fixture', path, size: 5_000_000_000 });
      await call('cancel_upload', { upload_id: boundary.upload_id });
      assert.equal((await request('PUT', '/api/settings/file-transfer', { maxUploadBytes: 1024 })).statusCode, 200);
      assert.equal((await call('get_config')).limits.uploadBytes, 1024);
      assert.equal((await request('POST', '/api/tools/begin_upload', { host_id: 'fixture', path, size: 1025 })).statusCode, 413);
      assert.equal((await request('POST', '/api/tools/upload_file', { host_id: 'fixture', path, data_base64: Buffer.alloc(1025).toString('base64') })).statusCode, 413);
      assert.equal((await request('PUT', '/api/settings/file-transfer', { maxUploadBytes: 5_000_000_000 })).statusCode, 200);
      const total = 33 * 1024 * 1024, block = Buffer.alloc(4 * 1024 * 1024, 0xa5), digest = createHash('sha256');
      const upload = await call('begin_upload', { host_id: 'fixture', path, size: total });
      assert.equal((await request('POST', '/api/tools/finish_upload', { upload_id: upload.upload_id })).statusCode, 409);
      assert.equal((await request('POST', '/api/tools/upload_chunk', { upload_id: upload.upload_id, offset: 1, data_base64: 'YQ==' })).statusCode, 409);
      for (let at = 0; at < total;) {
        const part = block.subarray(0, Math.min(block.length, total - at)); digest.update(part);
        const result = await call('upload_chunk', { upload_id: upload.upload_id, offset: at, data_base64: part.toString('base64') });
        at += part.length; assert.equal(result.received, at);
      }
      const finished = await call('finish_upload', { upload_id: upload.upload_id });
      assert.equal(finished.size, total); assert.equal(finished.sha256, digest.digest('hex'));
      assert.equal((await call('get_file_info', { host_id: 'fixture', path })).size, total);
      assert.equal((await request('POST', '/api/tools/begin_upload', { host_id: 'fixture', path, size: 0 })).statusCode, 409);
      const cancelled = await call('begin_upload', { host_id: 'fixture', path: path + '.cancelled', size: 4 });
      await call('upload_chunk', { upload_id: cancelled.upload_id, offset: 0, data_base64: 'YQ==' });
      await call('cancel_upload', { upload_id: cancelled.upload_id });
      const listing = await call('list_directory', { host_id: 'fixture', path: '/home/commander/workspace', length: 500 });
      assert.ok(!listing.entries.some((e: any) => e.name === 'large-chunked.bin.cancelled' || e.name === '.rcm-upload-' + cancelled.upload_id + '.part'));
    });
    await t.test('commands return real output and persistent task metadata', async () => {
      const session = await call('start_process', { host_id: 'fixture', command: 'printf remote-commander-ok', timeout_ms: 10000 });
      let output: any; for (let n = 0; n < 80; n++) { output = await call('read_process_output', { session_id: session.session_id }); if (output.state !== 'running') break; await delay(50); }
      assert.match(output.output, /remote-commander-ok/); assert.equal(output.exitCode, 0);
      const jobs = await request('GET', '/api/jobs'); assert.equal(jobs.statusCode, 200); assert.ok(jobs.json().some((j: any) => j._id === session.session_id));
    });
    await t.test('symlink escapes cannot bypass authorized roots', async () => {
      const session = await call('start_process', { host_id: 'fixture', command: 'ln -s /etc /home/commander/workspace/outside', timeout_ms: 10000 });
      for (let n = 0; n < 40; n++) { if ((await call('read_process_output', { session_id: session.session_id })).state !== 'running') break; await delay(50); }
      assert.equal((await request('POST', '/api/tools/read_file', { host_id: 'fixture', path: '/home/commander/workspace/outside/passwd' })).statusCode, 403);
    });
    await t.test('progressive content search finds edited text', async () => {
      const search = await call('start_search', { host_id: 'fixture', path: '/home/commander/workspace', pattern: 'gamma', literalSearch: true });
      let result: any; for (let n = 0; n < 80; n++) { result = await call('get_more_search_results', { session_id: search.session_id }); if (result.status !== 'running') break; await delay(50); }
      assert.equal(result.status, 'completed'); assert.ok(result.results.some((r: any) => r.text === 'gamma'));
    });
    await t.test('interactive input is preserved across tool calls', async () => {
      const session = await call('start_process', { host_id: 'fixture', command: 'cat', timeout_ms: 10000 }); await call('interact_with_process', { session_id: session.session_id, input: 'interaction-ok\n' });
      let output = ''; for (let n = 0; n < 40; n++) { output = (await call('read_process_output', { session_id: session.session_id })).output; if (output.includes('interaction-ok')) break; await delay(50); }
      assert.match(output, /interaction-ok/); await call('force_terminate', { session_id: session.session_id });
    });
    await t.test('durable short commands retain output and permit reattachment', async () => {
      const task = await call('start_process', { host_id: 'fixture', command: 'printf durable-ok', durable: true, timeout_ms: 10000 });
      await delay(300); await call('force_terminate', { session_id: task.session_id });
      const attached = await call('attach_job', { job_id: task.session_id }); let output = '';
      for (let n = 0; n < 40; n++) { output = (await call('read_process_output', { session_id: attached.session_id })).output; if (output.includes('durable-ok')) break; await delay(50); }
      assert.match(output, /durable-ok/); await call('force_terminate', { session_id: attached.session_id });
      await call('start_process', { host_id: 'fixture', command: `tmux kill-session -t '${task.durableName}'`, timeout_ms: 5000 });
    });
    await t.test('MCP uses scoped bearer auth and forbids session crossover', async () => {
      readonlyToken = (await request('POST', '/api/tokens', { name: 'read client', days: 1, grants: [{ hostId: 'fixture', capabilities: ['read'] }] })).json().token;
      bearer = (await request('POST', '/api/tokens', { name: 'exec client', days: 1, grants: [{ hostId: 'fixture', capabilities: ['read', 'exec'] }] })).json().token;
      assert.equal((await request('POST', '/mcp', {})).statusCode, 401);
      const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9X6sRjoAAAAASUVORK5CYII=', 'base64');
      const imagePath = '/home/commander/workspace/rcm-test-screen.png';
      await call('upload_file', { host_id: 'fixture', path: imagePath, data_base64: pngBytes.toString('base64') });
      const client = new Client({ name: 'integration', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(config.audience), { requestInit: { headers: { Authorization: `Bearer ${readonlyToken}` } } }));
      try {
        assert.ok((await client.listTools()).tools.some(t => t.name === 'edit_block'));
        assert.ok((await client.listTools()).tools.some(t => t.name === 'view_image'));
        const image = await client.callTool({ name: 'view_image', arguments: { host_id: 'fixture', path: imagePath } });
        assert.equal(image.isError, undefined);
        const imagePart = (image.content as any[]).find(part => part.type === 'image');
        assert.equal(imagePart?.mimeType, 'image/png');
        assert.equal(imagePart?.data, pngBytes.toString('base64'));
        const metadata = (image.content as any[]).find(part => part.type === 'text');
        assert.equal(JSON.parse(metadata.text).size, pngBytes.length);
        assert.equal((await client.callTool({ name: 'view_image', arguments: { host_id: 'fixture', path: '/etc/passwd' } })).isError, true);
        assert.equal((await client.callTool({ name: 'view_image', arguments: { host_id: 'fixture', path: '/home/commander/workspace/code.txt' } })).isError, true);
        assert.ok(!(await client.callTool({ name: 'list_hosts', arguments: {} })).isError);
        assert.equal((await client.callTool({ name: 'start_process', arguments: { host_id: 'fixture', command: 'id' } })).isError, true);
      } finally { await client.close(); }
      const p = await auth.bearer(bearer); const session = await call('start_process', { host_id: 'fixture', command: 'cat', timeout_ms: 5000 });
      await assert.rejects(ops.call(p, 'read_process_output', { session_id: session.session_id }), /not found/); await call('force_terminate', { session_id: session.session_id });
    });
    await t.test('MCP advertises current tool schema and uploads the 6.44 MiB regression fixture in one call', { timeout: 60000 }, async () => {
      const issued = await request('POST', '/api/tokens', { name: 'upload regression', days: 1, grants: [{ hostId: 'fixture', capabilities: ['read', 'write'] }] });
      assert.equal(issued.statusCode, 200, issued.body);
      const token = issued.json().token;
      const client = new Client({ name: 'upload-regression', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(config.audience), { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
      const sample = Buffer.alloc(Math.round(6.44 * 1024 * 1024), 0xb9);
      const digest = createHash('sha256').update(sample).digest('hex');
      const dest = '/home/commander/workspace/rcm-inline-644.zip';
      try {
        const listed = (await client.listTools()).tools;
        const attachment = listed.find(tool => tool.name === 'upload_attachment');
        assert.ok(attachment);
        assert.deepEqual(attachment._meta?.['openai/fileParams'], ['file']);
        for (const name of ['begin_upload','upload_chunk','finish_upload','cancel_upload'])
          assert.ok(listed.some(tool => tool.name === name), name);
        const inline = listed.find(tool => tool.name === 'upload_file');
        assert.equal((inline?.inputSchema.properties?.data_base64 as any)?.maxLength, 4 * Math.ceil(16 * 1024 * 1024 / 3));
        assert.equal((await call('get_config')).limits.inlineUploadBytes, 16 * 1024 * 1024);
        const uploaded = await client.callTool({ name: 'upload_file', arguments: { host_id: 'fixture', path: dest, data_base64: sample.toString('base64') } });
        assert.ok(!uploaded.isError, JSON.stringify(uploaded.content));
        const result = JSON.parse((uploaded.content as any[]).find(x => x.type === 'text').text);
        assert.equal(result.size, sample.length);
        assert.equal(result.sha256, digest);
        const principal = await auth.bearer(token);
        const host = await ops.host(principal, 'fixture', 'read');
        assert.equal(createHash('sha256').update(await ops.files.download(host, dest)).digest('hex'), digest);

        // Exercise the same stream-to-authorized-SFTP path used after the ChatGPT
        // provider URL is opened, without requiring external network or a real file reference.
        const streamed = '/home/commander/workspace/rcm-attachment-644.zip';
        const stream = Readable.from([sample.subarray(0, 333333), sample.subarray(333333, 4 * 1024 * 1024), sample.subarray(4 * 1024 * 1024)]);
        const saved = await uploadAttachmentStream(ops, principal, 'fixture', streamed, stream, sample.length, digest);
        assert.equal(saved.size, sample.length);
        assert.equal(saved.sha256, digest);
        assert.equal(createHash('sha256').update(await ops.files.download(host, streamed)).digest('hex'), digest);
        const invalid = await client.callTool({ name: 'upload_attachment', arguments: { host_id: 'fixture', path: streamed + '.invalid', file: {
          file_id: 'file_fixture_only', download_url: 'https://127.0.0.1/never-fetch-this'
        } } });
        assert.equal(invalid.isError, true);
        assert.match(JSON.stringify(invalid.content), /ATTACHMENT_URL_INVALID/);
        const restricted = await request('PUT', '/api/settings/file-transfer', { maxUploadBytes: 1024 });
        assert.equal(restricted.statusCode, 200);
        try {
          await assert.rejects(uploadAttachmentStream(ops, principal, 'fixture', streamed + '.oversized', Readable.from([Buffer.alloc(1025)]), 1025), /configured single-file limit/);
          const blocked = await client.callTool({ name: 'upload_file', arguments: { host_id: 'fixture', path: dest + '.oversized', data_base64: Buffer.alloc(1025).toString('base64') } });
          assert.equal(blocked.isError, true);
          assert.match(JSON.stringify(blocked.content), /FILE_TOO_LARGE/);
        } finally { assert.equal((await request('PUT', '/api/settings/file-transfer', { maxUploadBytes: 5_000_000_000 })).statusCode, 200); }
      } finally { await client.close(); }
    });
    await t.test('attachment provider policy is administrator-managed, persistent and enforced immediately', async () => {
      const defaults = (await request('GET', '/api/settings')).json().attachmentPolicy;
      assert.equal(defaults.requireHttps, true);
      assert.equal(defaults.followRedirects, true);
      assert.equal(defaults.maxRedirects, 5);
      assert.ok(defaults.allowedDomains.includes('*.blob.core.windows.net'));
      const custom = { allowedDomains: ['files.example.com','*.storage.example.com'], requireHttps: false,
        followRedirects: false, allowCrossOriginRedirects: false, maxRedirects: 2 };
      assert.equal((await request('PUT', '/api/settings/attachment-provider', { ...custom, allowedDomains: ['*'] })).statusCode, 400);
      assert.equal((await request('PUT', '/api/settings/attachment-provider', custom, { 'x-csrf-token': 'invalid' })).statusCode, 403);
      const saved = await request('PUT', '/api/settings/attachment-provider', custom);
      assert.equal(saved.statusCode, 200, saved.body);
      try {
        assert.deepEqual((await request('GET', '/api/settings')).json().attachmentPolicy, custom);
        assert.deepEqual((await store.col('settings').findOne({ _id: 'attachment-provider' }))?.policy, custom);
        const cfg = await call('get_config');
        assert.equal(cfg.attachmentProviderRevision, 'provider-v3');
        assert.deepEqual(cfg.attachmentPolicy, { requireHttps: false, followRedirects: false,
          allowCrossOriginRedirects: false, maxRedirects: 2, allowedDomainCount: 2 });
        // A host excluded by the live policy must be refused before any network access.
        const rejected = await request('POST', '/api/tools/upload_attachment', { host_id: 'fixture',
          path: '/home/commander/workspace/provider-policy-test.bin', file: { file_id: 'file_fixture', download_url: 'https://account.blob.core.windows.net/container/object' } });
        assert.match(rejected.body, /ATTACHMENT_URL_INVALID/);
      } finally {
        assert.equal((await request('PUT', '/api/settings/attachment-provider', defaults)).statusCode, 200);
      }
    });
    await t.test('OAuth PKCE authorization is explicit, one-time and bound to the resource', async () => {
      const client = (await request('POST', '/api/oauth/clients', { name: 'fixture client', redirectUris: ['https://client.example/callback'] })).json();
      const verifier = randomBytes(32).toString('base64url');
      const qs = new URLSearchParams({ client_id: client.client_id, redirect_uri: 'https://client.example/callback', response_type: 'code', code_challenge: pkce(verifier), code_challenge_method: 'S256', state: 'nonce-test', scope: 'read', resource: config.audience });
      const authorize = await request('GET', `/oauth/authorize?${qs}`); assert.equal(authorize.statusCode, 302);
      const id = new URLSearchParams(String(authorize.headers.location).split('?')[1]).get('id')!;
      const approval = await request('POST', `/api/oauth/requests/${id}/approve`, { grants: [{ hostId: 'fixture', capabilities: ['read'] }] }); assert.equal(approval.statusCode, 200, approval.body);
      const callback = new URL(approval.json().redirect); assert.equal(callback.searchParams.get('state'), 'nonce-test');
      const body = { grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: 'https://client.example/callback', code: callback.searchParams.get('code'), code_verifier: verifier, resource: config.audience };
      const issued = await request('POST', '/oauth/token', body); assert.equal(issued.statusCode, 200, issued.body); assert.equal(issued.json().scope, 'read');
      assert.equal((await request('POST', '/oauth/token', body)).statusCode, 400);
      const refreshBody = { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: issued.json().refresh_token, resource: config.audience };
      const rotated = await request('POST', '/oauth/token', refreshBody); assert.equal(rotated.statusCode, 200, rotated.body);
      assert.equal((await request('POST', '/oauth/token', refreshBody)).statusCode, 400);
      await assert.rejects(auth.bearer(rotated.json().access_token), /Invalid or expired/);
    });
    await t.test('dynamic OAuth consent only uses requested scopes and survives refresh', async () => {
      const client = (await request('POST', '/api/oauth/clients', {
        name: 'dynamic OAuth client', redirectUris: ['https://trusted.example/callback']
      })).json();
      const verifier = randomBytes(32).toString('base64url');
      const qs = new URLSearchParams({
        client_id: client.client_id, redirect_uri: 'https://trusted.example/callback',
        response_type: 'code', code_challenge: pkce(verifier), code_challenge_method: 'S256',
        state: 'dynamic-consent-test', scope: 'read', resource: config.audience
      });
      const begin = await request('GET', `/oauth/authorize?${qs}`);
      assert.equal(begin.statusCode, 302);
      const id = new URLSearchParams(String(begin.headers.location).split('?')[1]).get('id')!;
      const excess = await request('POST', `/api/oauth/requests/${id}/approve`, {
        authorizationMode: 'dynamic_all', dynamicCapabilities: ['read', 'write']
      });
      assert.equal(excess.statusCode, 400, excess.body);
      const approved = await request('POST', `/api/oauth/requests/${id}/approve`, {
        authorizationMode: 'dynamic_all', dynamicCapabilities: ['read']
      });
      assert.equal(approved.statusCode, 200, approved.body);
      const callback = new URL(approved.json().redirect);
      const issued = await request('POST', '/oauth/token', {
        grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: 'https://trusted.example/callback',
        code: callback.searchParams.get('code'), code_verifier: verifier, resource: config.audience
      });
      assert.equal(issued.statusCode, 200, issued.body);
      assert.equal(issued.json().scope, 'read');
      const access = issued.json().access_token;
      const p = await auth.bearer(access);
      assert.equal(can(p, 'oauth-added-later', 'read'), true);
      assert.equal(can(p, 'oauth-added-later', 'write'), false);
      const base = await store.col('hosts').findOne({ _id: 'fixture' });
      assert.ok(base);
      await store.col('hosts').insertOne({
        ...base, _id: 'oauth-added-later', name: 'Added after OAuth login',
        allowExec: false, createdAt: new Date()
      });
      assert.equal((await ops.call(p, 'host_probe', { host_id: 'oauth-added-later' }) as any).ok, true);
      const refreshed = await request('POST', '/oauth/token', {
        grant_type: 'refresh_token', client_id: client.client_id,
        refresh_token: issued.json().refresh_token, resource: config.audience
      });
      assert.equal(refreshed.statusCode, 200, refreshed.body);
      assert.equal(refreshed.json().scope, 'read');
      const p2 = await auth.bearer(refreshed.json().access_token);
      assert.equal(can(p2, 'oauth-added-later', 'read'), true);
      assert.equal(can(p2, 'oauth-added-later', 'exec'), false);
      await assert.rejects(async () => auth.validateDynamic({ ...p2, channel: 'web', role: 'operator' }, ['read']), /administrator/);
      await store.col('hosts').deleteOne({ _id: 'oauth-added-later' });
    });
    await t.test('standard-port alias returns issuer-consistent OAuth discovery and 401 challenges without breaking legacy', async () => {
      const secondary = 'http://127.0.0.1:3101';
      const host = { host: '127.0.0.1:3101', origin: secondary };
      assert.deepEqual(config.audiences, [config.audience, secondary + '/mcp']);
      const mainMeta = await request('GET', '/.well-known/oauth-authorization-server');
      const aliasMeta = await request('GET', '/.well-known/oauth-authorization-server', undefined, host);
      assert.equal(mainMeta.json().issuer, config.origin);
      assert.equal(aliasMeta.json().issuer, secondary);
      assert.equal(aliasMeta.json().registration_endpoint, secondary + '/oauth/register');
      const resources = await request('GET', '/.well-known/oauth-protected-resource/mcp', undefined, host);
      assert.equal(resources.statusCode, 200, resources.body);
      assert.equal(resources.json().resource, secondary + '/mcp');
      assert.deepEqual(resources.json().authorization_servers, [secondary]);
      for (const h of [headers(), host]) {
        const issuer = h.host === host.host ? secondary : config.origin;
        const challenge = await request('GET', '/mcp', undefined, h);
        assert.equal(challenge.statusCode, 401, challenge.body);
        assert.equal(challenge.headers['www-authenticate'], 'Bearer resource_metadata="' + issuer + '/.well-known/oauth-protected-resource/mcp"');
        const postChallenge = await request('POST', '/mcp', {}, h);
        assert.equal(postChallenge.statusCode, 401, postChallenge.body);
        assert.equal(postChallenge.headers['www-authenticate'], challenge.headers['www-authenticate']);
      }
      assert.equal((await request('GET', '/.well-known/oauth-authorization-server', undefined,
        { host: 'attacker.example' })).statusCode, 403);
      assert.equal((await request('POST', '/api/tools/list_hosts', {}, {
        host: host.host, origin: config.origin
      })).statusCode, 403, 'Cross-port origin confusion must be rejected');
      const client = (await request('POST', '/api/oauth/clients', {
        name: 'second-origin fixture', redirectUris: ['https://chatgpt.com/connector/oauth/second-origin-fixture']
      })).json();
      const verifier = randomBytes(32).toString('base64url');
      const qs = new URLSearchParams({
        client_id: client.client_id, redirect_uri: 'https://chatgpt.com/connector/oauth/second-origin-fixture',
        response_type: 'code', code_challenge: pkce(verifier), code_challenge_method: 'S256',
        state: 'secondary-test', scope: 'read', resource: secondary + '/mcp'
      });
      const started = await request('GET', '/oauth/authorize?' + qs, undefined, host);
      assert.equal(started.statusCode, 302, started.body);
      assert.match(String(started.headers.location), /^http:\/\/127\.0\.0\.1:3101\/#\/consent\?id=/);
      const id = new URLSearchParams(String(started.headers.location).split('?')[1]).get('id')!;
      const approval = await request('POST', '/api/oauth/requests/' + id + '/approve', {
        grants: [{ hostId: 'fixture', capabilities: ['read'] }]
      });
      assert.equal(approval.statusCode, 200, approval.body);
      const code = new URL(approval.json().redirect).searchParams.get('code');
      const tokenRequest = { grant_type: 'authorization_code', client_id: client.client_id,
        redirect_uri: 'https://chatgpt.com/connector/oauth/second-origin-fixture',
        code, code_verifier: verifier, resource: secondary + '/mcp' };
      const exchange = await request('POST', '/oauth/token', tokenRequest, host);
      assert.equal(exchange.statusCode, 200, exchange.body);
      const rawToken = exchange.json().access_token;
      const principal = await auth.bearer(rawToken);
      assert.equal(can(principal, 'fixture', 'read'), true);
      assert.equal((await request('GET', '/mcp', undefined,
        { host: host.host, origin: secondary, authorization: 'Bearer ' + rawToken })).statusCode, 405);
      const mainHost = await request('GET', '/mcp', undefined, { authorization: 'Bearer ' + rawToken });
      assert.equal(mainHost.statusCode, 405, mainHost.body);
      const wrongResource = await request('POST', '/oauth/token', { ...tokenRequest, resource: config.audience });
      assert.equal(wrongResource.statusCode, 400, wrongResource.body);
      const rotated = await request('POST', '/oauth/token', {
        grant_type: 'refresh_token', client_id: client.client_id,
        refresh_token: exchange.json().refresh_token, resource: secondary + '/mcp'
      }, host);
      assert.equal(rotated.statusCode, 200, rotated.body);
      assert.equal(can(await auth.bearer(rotated.json().access_token), 'fixture', 'read'), true);
    });
    await t.test('audit metadata excludes commands, file content and secrets', async () => {
      const rows = await store.col('audit_logs').find({}).toArray(); const serialized = JSON.stringify(rows);
      assert.ok(rows.some(r => r.outcome === 'failed')); assert.ok(rows.some(r => r.target?.commandHash));
      assert.ok(!serialized.includes('remote-commander-ok')); assert.ok(!serialized.includes(password)); assert.ok(!serialized.includes('PRIVATE KEY')); assert.ok(!serialized.includes(bearer));
    });
    await t.test('maintenance blocks remote operations but allows administration', async () => {
      assert.equal((await request('PUT', '/api/settings/maintenance', { enabled: true })).statusCode, 200);
      assert.equal((await request('POST', '/api/tools/list_hosts', {})).statusCode, 503); assert.equal((await request('GET', '/api/settings')).statusCode, 200);
      assert.equal((await request('PUT', '/api/settings/maintenance', { enabled: false })).statusCode, 200);
    });
    await t.test('encrypted backup rejects wrong passphrases and restores to an empty indexed database', async () => {
      ops.close(); await app!.close(); app = undefined; await delay(100);
      const archive = join(directory, 'snapshot.rcmb'), passphrase = randomBytes(24).toString('base64url');
      const backup = await writeBackup(store, archive, passphrase); assert.equal(backup.masterKeyIncluded, false);
      const raw = await readFile(archive); assert.equal(raw.subarray(0, 5).toString(), 'RCMB1'); assert.ok(!raw.includes(Buffer.from('PRIVATE KEY')));
      restored = new Store({ ...config, MONGO_DB: `rcm_it_${randomUUID().replaceAll('-', '')}` }); await restored.connect(); await restored.acquireLease(() => {});
      await assert.rejects(restoreBackup(restored, archive, 'wrong-passphrase-not-valid-123')); assert.equal(await restored.col('users').countDocuments(), 0);
      const result = await restoreBackup(restored, archive, passphrase); assert.equal(result.maintenance, true);
      const user = await restored.col('users').findOne({ username: 'admin' }); assert.ok(user?.createdAt instanceof Date);
      const credential = await restored.col('credentials').findOne({ _id: credentialId }); assert.ok(unseal(credential!.ciphertext, master, credentialId).includes('PRIVATE KEY'));
      assert.equal(await restored.col('login_sessions').countDocuments(), 0); assert.equal((await restored.col('settings').findOne({ _id: 'maintenance' }))?.enabled, true);
    });
  } finally {
    ops.close(); await app?.close();
    if (restored) { if (!restored.config.MONGO_DB.startsWith('rcm_it_')) throw new Error('Refusing unsafe cleanup'); await restored.db.dropDatabase(); await restored.close(); }
    if (!store.config.MONGO_DB.startsWith('rcm_it_')) throw new Error('Refusing unsafe cleanup'); await store.db.dropDatabase(); await store.close(); await rm(directory, { recursive: true, force: true });
  }
});
