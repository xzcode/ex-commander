import test from 'node:test';
import { DEFAULT_UPLOAD_BYTES, UPLOAD_CHUNK_BYTES, validUploadLimit, checkUploadSize, decodeUploadChunk, decodeInlineUpload, INLINE_UPLOAD_BYTES } from '../src/upload-limits.js';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import ssh2 from 'ssh2';
import { generateSshEd25519KeyPair } from '../src/ssh-keys.js';
import { can, ownerKey, sshAddressSchema, type Principal } from '../src/domain.js';
import { passwordHash, verifyPassword, seal, unseal, exactEdit, isWithin, normalizePath, shellQuote, fingerprint, pkce } from '../src/security.js';
import { OutputBuffer, durableCommand } from '../src/processes.js';
import { identifyImage, imagePayload, MCP_IMAGE_LIMIT } from '../src/images.js';

const principal = (change: Partial<Principal> = {}): Principal => ({ userId: 'alice', username: 'alice', role: 'operator', grants: [{ hostId: 'h1', capabilities: ['read', 'write', 'exec'] }], channel: 'web', sessionId: 'session', expiresAt: new Date(Date.now() + 60000), ...change });
test('SSH address validation accepts IP and DNS hostnames and rejects URL/credentials', () => {
  for (const hostname of ['127.0.0.1', '192.0.2.10', 'example.com', 'test-host-01', '[::1]'])
    assert.equal(sshAddressSchema.safeParse(hostname).success, true, hostname);
  for (const input of ['ssh://example.com', 'user@example.com', 'example.com/path', 'example.com host'])
    assert.equal(sshAddressSchema.safeParse(input).success, false, input);
});
test('passwords are salted and verified; incorrect password fails', async () => {
  const a = await passwordHash('correct-test-password-123'), b = await passwordHash('correct-test-password-123');
  assert.notEqual(a, b); assert.equal(await verifyPassword('correct-test-password-123', a), true); assert.equal(await verifyPassword('wrong', a), false);
});
test('short passwords are rejected', async () => { await assert.rejects(passwordHash('short'), /14/); });
test('credential encryption is randomized and authenticated with its identity', () => {
  const key = randomBytes(32), a = seal('secret', key, 'credential-a'), b = seal('secret', key, 'credential-a');
  assert.notEqual(a, b); assert.equal(unseal(a, key, 'credential-a'), 'secret'); assert.throws(() => unseal(a, key, 'credential-b')); assert.throws(() => unseal(a, randomBytes(32), 'credential-a'));
});
test('tampered encrypted credential is rejected', () => {
  const key = randomBytes(32), parts = seal('secret', key, 'id').split('.'); const body = Buffer.from(parts[3]!, 'base64'); body[0] = body[0]! ^ 1; parts[3] = body.toString('base64'); assert.throws(() => unseal(parts.join('.'), key, 'id'));
});
test('path boundaries reject prefix confusion and traversal', () => {
  assert.equal(isWithin('/srv/app', '/srv/app/file'), true); assert.equal(isWithin('/srv/app', '/srv/app2/file'), false); assert.equal(isWithin('/srv/app', '/srv/app/../secret'), false); assert.equal(isWithin('/', '/srv/app'), true);
  assert.throws(() => normalizePath('../relative')); assert.throws(() => normalizePath('/tmp/a\0b'));
});
test('exact edits reject ambiguity and stale expected occurrence counts', () => {
  assert.equal(exactEdit('one two', 'two', 'three'), 'one three'); assert.throws(() => exactEdit('a a', 'a', 'b'), /found 2/); assert.equal(exactEdit('a a', 'a', 'b', 2), 'b b'); assert.throws(() => exactEdit('a', '', 'b'));
});
test('MCP scopes intersect account grants even for administrators', () => {
  const p = principal({ role: 'admin', channel: 'mcp', tokenId: 'token', tokenGrants: [{ hostId: 'h1', capabilities: ['read'] }] });
  assert.equal(can(p, 'h1', 'read'), true); assert.equal(can(p, 'h1', 'write'), false); assert.equal(can(p, 'h2', 'read'), false);
});
test('viewer and expired identities cannot execute commands', () => {
  assert.equal(can(principal({ role: 'viewer' }), 'h1', 'exec'), false); assert.equal(can(principal({ expiresAt: new Date(0) }), 'h1', 'read'), false);
});
test('a user and two MCP clients have separate terminal ownership', () => {
  const a = ownerKey(principal()), b = ownerKey(principal({ channel: 'mcp', tokenId: 'one' })), c = ownerKey(principal({ channel: 'mcp', tokenId: 'two' })); assert.equal(new Set([a, b, c]).size, 3);
});
test('bounded output cursors report dropped output and never go backwards beyond the end', () => {
  const buffer = new OutputBuffer(5); buffer.push('abc'); assert.equal(buffer.read().output, 'abc'); buffer.push('def');
  assert.deepEqual(buffer.read(0, 3), { output: 'bcd', cursor: 4, truncated: true, earliestCursor: 1 }); assert.equal(buffer.read(99).cursor, 6);
});
test('SSH fingerprint and PKCE use SHA-256 with the expected encodings', () => {
  const bytes = Buffer.from('test'); assert.equal(fingerprint(bytes), 'SHA256:' + createHash('sha256').update(bytes).digest('base64').replace(/=+$/, ''));
  assert.equal(pkce('verifier'), createHash('sha256').update('verifier').digest('base64url'));
});
test('shell quoting escapes single quotes and durable tasks set retention before execution', () => {
  assert.equal(shellQuote("a'b"), "'a'\"'\"'b'"); const command = durableCommand('rcm-test', 'printf done');
  assert.ok(command.indexOf('remain-on-exit') < command.indexOf('respawn-pane')); assert.ok(command.includes('attach-session'));
});

test('dynamic MCP host authorization remains role-scoped and does not alter legacy snapshots', () => {
  const dynamic = principal({
    role: 'admin', channel: 'mcp', tokenId: 'dynamic', tokenGrants: [],
    tokenDynamicCapabilities: ['read', 'write']
  });
  assert.equal(can(dynamic, 'future-server', 'read'), true);
  assert.equal(can(dynamic, 'future-server', 'write'), true);
  assert.equal(can(dynamic, 'future-server', 'exec'), false);
  assert.equal(can(principal({ ...dynamic, role: 'operator' }), 'future-server', 'read'), false);
  const snapshot = principal({ role: 'admin', channel: 'mcp', tokenId: 'old', tokenGrants: [{ hostId: 'original', capabilities: ['read'] }] });
  assert.equal(can(snapshot, 'original', 'read'), true);
  assert.equal(can(snapshot, 'future-server', 'read'), false);
  assert.equal(can(principal({ role: 'admin', channel: 'mcp', tokenId: 'empty', tokenGrants: [] }), 'original', 'read'), false);
});
test('generated Ed25519 OpenSSH private key matches its public key', () => {
  const first = generateSshEd25519KeyPair('unit-one');
  const second = generateSshEd25519KeyPair('unit-two');
  assert.notEqual(first.privateKey, second.privateKey);
  assert.match(first.privateKey, /^-----BEGIN OPENSSH PRIVATE KEY-----/);
  assert.match(first.publicKey, /^ssh-ed25519 [A-Za-z0-9+/]+=* remote-commander-unit-one$/);
  const parsed = ssh2.utils.parseKey(first.privateKey);
  if (parsed instanceof Error) throw parsed;
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key) throw new Error('No parsed SSH key');
  const publicBlob = Buffer.from(first.publicKey.split(' ')[1]!, 'base64');
  assert.deepEqual(key.getPublicSSH(), publicBlob);
  assert.equal(first.publicKeyFingerprint, fingerprint(publicBlob));
});

test('MCP image content accepts only bounded recognized image signatures', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9X6sRjoAAAAASUVORK5CYII=', 'base64');
  assert.equal(identifyImage(png), 'image/png');
  const payload = imagePayload('/fixture/screen.png', png);
  assert.equal(payload.mimeType, 'image/png');
  assert.equal(payload.data_base64, png.toString('base64'));
  assert.equal(payload.size, png.length);
  assert.match(payload.sha256, /^[a-f0-9]{64}$/);
  assert.equal(identifyImage(Buffer.from([0xff,0xd8,0xff,0x00])), 'image/jpeg');
  assert.equal(identifyImage(Buffer.from('GIF89a')), 'image/gif');
  assert.equal(identifyImage(Buffer.from('RIFFabcdWEBP')), 'image/webp');
  assert.throws(() => identifyImage(Buffer.from('<svg onload="alert(1)"/>')), /Only PNG/);
  assert.throws(() => identifyImage(Buffer.from('not an image')), /Only PNG/);
  assert.throws(() => imagePayload('/too-large.png', Buffer.alloc(MCP_IMAGE_LIMIT + 1)), /4 MiB/);
});


test('configurable upload limit and canonical bounded chunks', () => {
  assert.equal(DEFAULT_UPLOAD_BYTES, 5_000_000_000);
  for (const n of [1, DEFAULT_UPLOAD_BYTES, 10_000_000_000]) assert.equal(validUploadLimit(n), true);
  for (const n of [0, -1, 0.5, Infinity, NaN, '5000000000', Number.MAX_SAFE_INTEGER]) assert.equal(validUploadLimit(n), false);
  checkUploadSize(0, DEFAULT_UPLOAD_BYTES);
  checkUploadSize(DEFAULT_UPLOAD_BYTES, DEFAULT_UPLOAD_BYTES);
  assert.throws(() => checkUploadSize(DEFAULT_UPLOAD_BYTES + 1, DEFAULT_UPLOAD_BYTES), /configured single-file limit/);
  assert.throws(() => checkUploadSize(-1, DEFAULT_UPLOAD_BYTES), /Invalid upload size/);
  const bytes = Buffer.alloc(UPLOAD_CHUNK_BYTES, 0x61);
  assert.deepEqual(decodeUploadChunk(bytes.toString('base64')), bytes);
  for (const bad of ['YQ', 'YR==', 'YQ===', 'Y Q==', 'YQ==\n', Buffer.alloc(UPLOAD_CHUNK_BYTES + 1).toString('base64')]) assert.throws(() => decodeUploadChunk(bad), /Base64/);
});

import { isPublicAttachmentAddress, validateAttachmentRedirect, validateAttachmentUrl } from '../src/attachment-upload.js';
import { attachmentPolicySchema, DEFAULT_ATTACHMENT_POLICY, matchesAttachmentDomain, validAttachmentDomainPattern } from '../src/attachment-policy.js';

test('inline upload accepts 6.44 MiB without changing the four MiB transfer chunk', () => {
  const data = Buffer.alloc(Math.round(6.44 * 1024 * 1024), 0xa7);
  assert.equal(INLINE_UPLOAD_BYTES, 16 * 1024 * 1024);
  assert.deepEqual(decodeInlineUpload(data.toString('base64')), data);
  assert.throws(() => decodeUploadChunk(data.toString('base64')), /Base64/);
  assert.throws(() => decodeInlineUpload(Buffer.alloc(INLINE_UPLOAD_BYTES + 1).toString('base64')), /Base64/);
});
test('attachment file references reject arbitrary hosts, credentials and private networks', () => {
  assert.equal(validateAttachmentUrl('https://files.oaiusercontent.com/example?token=fixture').hostname, 'files.oaiusercontent.com');
  for (const bad of ['http://files.oaiusercontent.com/file', 'https://files.oaiusercontent.com.evil.example/file',
    'https://files.oaiusercontent.com:8443/file', 'https://name:password@files.oaiusercontent.com/file',
    'https://127.0.0.1/file', 'https://169.254.169.254/file', 'file:///etc/passwd', 'https://example.com/file'])
    assert.throws(() => validateAttachmentUrl(bad), /ChatGPT file/);
  for (const address of ['127.0.0.1','10.1.2.3','172.20.0.1','192.168.2.3','169.254.169.254','100.64.1.2','0.0.0.0','224.0.0.1','255.255.255.255','::1','::ffff:127.0.0.1'])
    assert.equal(isPublicAttachmentAddress(address), false, address);
  assert.equal(isPublicAttachmentAddress('8.8.8.8'), true);
});

test('attachment provider policy recognizes file service subdomains and signed estuary URLs', () => {
  const primary = validateAttachmentUrl('https://files.oaiusercontent.com/file-fixture?signature=fixture');
  const subdomain = 'https://region.files.oaiusercontent.com/fixture?token=test';
  const estuary = 'https://chatgpt.com/backend-api/estuary/content?id=file_fixture&sig=fixture';
  assert.equal(validateAttachmentUrl(subdomain).hostname, 'region.files.oaiusercontent.com');
  assert.equal(validateAttachmentUrl(estuary).hostname, 'chatgpt.com');
  assert.equal(validateAttachmentUrl(estuary.replace('chatgpt.com', 'chat.openai.com')).hostname, 'chat.openai.com');
  assert.equal(validateAttachmentRedirect(primary, subdomain).href, subdomain);
  assert.equal(validateAttachmentRedirect(primary, '/other-fixture?token=test').pathname, '/other-fixture');
  assert.equal(validateAttachmentRedirect(primary, estuary).href, estuary);
  for (const rejected of [
    'https://oaiusercontent.com.evil.example/file',
    'https://fakeoaiusercontent.com/file',
    'https://chatgpt.com/backend-api/conversations',
    'https://chatgpt.com/backend-api/estuary/content?id=file_fixture',
    'https://chatgpt.com/backend-api/estuary/content?sig=fixture',
    'https://files.oaiusercontent.com@127.0.0.1/file',
    'https://127.0.0.1/private',
    'https://169.254.169.254/private',
    'http://files.oaiusercontent.com/file',
    'https://unknown.example/secret-path?token=do-not-echo'
  ]) {
    assert.throws(() => validateAttachmentRedirect(primary, rejected), /ChatGPT file/);
  }
  try {
    validateAttachmentUrl('https://unknown.example/private-path?sig=do-not-echo');
    assert.fail('unknown host accepted');
  } catch (e) {
    const message = String(e);
    assert.match(message, /unknown\.example/);
    assert.doesNotMatch(message, /private-path|do-not-echo/);
  }
});


test('default attachment policy allows storage-specific Azure, S3, GCS and other object storage endpoints', () => {
  const examples = [
    'exampleaccount.blob.core.windows.net', 'exampleaccount.dfs.core.windows.net',
    'exampleaccount.z01.blob.storage.azure.net', 'exampleaccount.blob.core.chinacloudapi.cn',
    'bucket.s3.amazonaws.com', 's3.us-east-1.amazonaws.com', 'my.bucket.s3.us-west-2.amazonaws.com',
    'bucket.s3-dualstack-example.amazonaws.com', 'bucket.s3.dualstack.us-east-1.amazonaws.com',
    'bucket.s3.cn-north-1.amazonaws.com.cn', 'storage.googleapis.com', 'bucket.storage.googleapis.com',
    'account.r2.cloudflarestorage.com', 'account.eu.r2.cloudflarestorage.com',
    'bucket.oss-cn-hangzhou.aliyuncs.com', 'cn-hangzhou.oss.aliyuncs.com',
    'bucket-123.cos.ap-singapore.myqcloud.com', 'bucket.obs.cn-north-4.myhuaweicloud.com',
    'bucket.sgp1.digitaloceanspaces.com', 'f001.backblazeb2.com',
    'bucket.s3.us-east-1.wasabisys.com', 'namespace.objectstorage.us-ashburn-1.oraclecloud.com',
    'dist.cloudfront.net', 'dist.azureedge.net'
  ];
  assert.ok(attachmentPolicySchema.safeParse(DEFAULT_ATTACHMENT_POLICY).success);
  for (const host of examples) assert.equal(validateAttachmentUrl('https://' + host + '/object?sig=test').hostname, host, host);
  for (const host of ['blob.core.windows.net.evil.example','x.blob.core.windows.net.evil.example','evilblob.core.windows.net',
    'ec2.amazonaws.com','iam.amazonaws.com','compute.googleapis.com','anything.windows.net','myqcloud.com','s3.evil.example'])
    assert.throws(() => validateAttachmentUrl('https://' + host + '/file'), /ChatGPT file/, host);
  assert.equal(isPublicAttachmentAddress('168.63.129.16'), false);
});

test('attachment whitelist is editable and protocol and redirect policy stay bounded', () => {
  const custom = attachmentPolicySchema.parse({ ...DEFAULT_ATTACHMENT_POLICY, allowedDomains: [' Files.Example.COM ', '*.assets.example.com', 'files.example.com'] });
  assert.deepEqual(custom.allowedDomains, ['files.example.com','*.assets.example.com']);
  assert.equal(validateAttachmentUrl('https://files.example.com/object', custom).hostname, 'files.example.com');
  assert.equal(validateAttachmentUrl('https://a.b.assets.example.com/object', custom).hostname, 'a.b.assets.example.com');
  assert.throws(() => validateAttachmentUrl('https://x.blob.core.windows.net/object', custom), /ChatGPT file/);
  assert.throws(() => validateAttachmentUrl('https://assets.example.com/object', custom), /ChatGPT file/);
  assert.throws(() => validateAttachmentUrl('https://files.example.com/object', { ...custom, allowedDomains: [] }), /ChatGPT file/);
  for (const invalid of ['*','*.com','*.*.com','https://example.com','127.0.0.1','example.com:443','x..example.com','*example.com','a*b.example.com'])
    assert.equal(validAttachmentDomainPattern(invalid), false, invalid);
  assert.equal(matchesAttachmentDomain('a.s3.us-east-1.amazonaws.com','*.s3.*.amazonaws.com'), true);
  assert.equal(matchesAttachmentDomain('a.s3.us-east-1.amazonaws.com.evil.example','*.s3.*.amazonaws.com'), false);
  assert.equal(attachmentPolicySchema.safeParse({ ...custom, maxRedirects: 11 }).success, false);
  assert.throws(() => validateAttachmentUrl('http://files.example.com/object', custom), /ChatGPT file/);
  const httpAllowed = { ...custom, requireHttps: false };
  assert.equal(validateAttachmentUrl('http://files.example.com/object', httpAllowed).protocol, 'http:');
  assert.throws(() => validateAttachmentUrl('http://files.example.com:8080/object', httpAllowed), /ChatGPT file/);
  assert.throws(() => validateAttachmentUrl('file:///etc/passwd', httpAllowed), /ChatGPT file/);
  const source = validateAttachmentUrl('https://files.oaiusercontent.com/object');
  const azure = 'https://account.blob.core.windows.net/container/object?sig=test';
  assert.equal(validateAttachmentRedirect(source, azure).hostname, 'account.blob.core.windows.net');
  assert.throws(() => validateAttachmentRedirect(source, azure, { ...DEFAULT_ATTACHMENT_POLICY, followRedirects: false }), /redirects are disabled/);
  assert.throws(() => validateAttachmentRedirect(source, azure, { ...DEFAULT_ATTACHMENT_POLICY, maxRedirects: 0 }), /redirects are disabled/);
  assert.throws(() => validateAttachmentRedirect(source, azure, { ...DEFAULT_ATTACHMENT_POLICY, allowCrossOriginRedirects: false }), /Cross-origin/);
  assert.equal(validateAttachmentRedirect(source, '/other', { ...DEFAULT_ATTACHMENT_POLICY, allowCrossOriginRedirects: false }).pathname, '/other');
  assert.throws(() => validateAttachmentRedirect(source, 'http://account.blob.core.windows.net/object'), /ChatGPT file/);
  assert.throws(() => validateAttachmentRedirect(source, 'https://169.254.169.254/metadata', httpAllowed), /ChatGPT file/);
  assert.throws(() => validateAttachmentUrl('https://chatgpt.com/backend-api/conversations', { ...custom, allowedDomains: ['chatgpt.com'] }), /ChatGPT file/);
});
