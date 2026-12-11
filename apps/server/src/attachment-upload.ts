import { lookup } from 'node:dns/promises';
import { get as httpsGet } from 'node:https';
import { get as httpGet } from 'node:http';
import { DEFAULT_ATTACHMENT_POLICY, getAttachmentPolicy, isAttachmentHostname, matchesAttachmentDomain, type AttachmentPolicy } from './attachment-policy.js';
import { BlockList, isIPv4 } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import { AppError, fail, type Principal } from './domain.js';
import type { Operations } from './operations.js';
import { checkUploadSize, getUploadLimit, UPLOAD_CHUNK_BYTES } from './upload-limits.js';

// Only fetch authorized file references delivered by the ChatGPT file-input
// mechanism. Administrator settings configure storage endpoints, not file authorization.
export function validateAttachmentUrl(value: string, policy: AttachmentPolicy = DEFAULT_ATTACHMENT_POLICY): URL {
  let url: URL;
  try { url = new URL(value); } catch { fail('ATTACHMENT_URL_INVALID', 'Invalid ChatGPT file URL (malformed URL)'); }
  const host = url.hostname.toLowerCase();
  const protocolAllowed = url.protocol === 'https:' || (!policy.requireHttps && url.protocol === 'http:');
  const standardPort = !url.port || (url.protocol === 'https:' && url.port === '443') ||
    (url.protocol === 'http:' && url.port === '80');
  if (!protocolAllowed || !standardPort || url.username || url.password || url.hash)
    fail('ATTACHMENT_URL_INVALID', 'Invalid ChatGPT file URL (protocol or port rejected by policy; credentials and fragments are refused)');
  if (!isAttachmentHostname(host))
    fail('ATTACHMENT_URL_INVALID', 'Invalid ChatGPT file URL (a DNS hostname is required)');
  const allowed = policy.allowedDomains.some(pattern => matchesAttachmentDomain(host, pattern));
  // Even an administrator-configured domain must not turn this into a generic
  // ChatGPT API fetcher. These two hosts accept only the signed file endpoint.
  const chatHost = host === 'chatgpt.com' || host === 'chat.openai.com';
  const signedEstuary = url.pathname === '/backend-api/estuary/content' &&
    Boolean(url.searchParams.get('id')) && Boolean(url.searchParams.get('sig'));
  if (!allowed || (chatHost && !signedEstuary))
    fail('ATTACHMENT_URL_INVALID', 'Unsupported ChatGPT file provider; hostname: ' + host +
      '. Check the attachment provider domain whitelist and signed file route.');
  return url;
}
const blocked = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['168.63.129.16', 32], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
] as const) blocked.addSubnet(address, bits, 'ipv4');
export function isPublicAttachmentAddress(address: string) {
  return isIPv4(address) && !blocked.check(address, 'ipv4');
}

// Revalidate the destination and pin a public IPv4 address for EVERY hop.
// Never forward browser cookies, authorization headers or MCP credentials.
async function requestAttachment(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  const answers = await lookup(url.hostname, { family: 4, all: true });
  if (!answers.length || answers.some(answer => !isPublicAttachmentAddress(answer.address)))
    fail('ATTACHMENT_ADDRESS_FORBIDDEN', 'ChatGPT file host did not resolve to a public address', 403);
  const address = answers[0]!.address;
  return new Promise<IncomingMessage>((resolve, reject) => {
    const get = url.protocol === 'https:' ? httpsGet : httpGet;
    const request = get(url, {
      agent: false, family: 4,
      lookup: (_name, _options, callback) => callback(null, address, 4),
      headers: { 'Accept-Encoding': 'identity' }, signal
    }, resolve);
    request.setTimeout(60000, () => request.destroy(new Error('File download idle timeout')));
    request.on('error', reject);
  });
}
export function validateAttachmentRedirect(current: URL, location: string, policy: AttachmentPolicy = DEFAULT_ATTACHMENT_POLICY): URL {
  if (!policy.followRedirects || policy.maxRedirects === 0)
    fail('ATTACHMENT_REDIRECT_DISABLED', 'File provider redirects are disabled by administrator policy', 403);
  let next: URL;
  try { next = new URL(location, current); }
  catch { fail('ATTACHMENT_URL_INVALID', 'Invalid ChatGPT file redirect'); }
  next = validateAttachmentUrl(next.href, policy);
  if (!policy.allowCrossOriginRedirects && current.origin !== next.origin)
    fail('ATTACHMENT_REDIRECT_FORBIDDEN', 'Cross-origin file redirects are disabled by administrator policy', 403);
  return next;
}
async function openChatAttachment(value: string, policy: AttachmentPolicy): Promise<IncomingMessage> {
  let url = validateAttachmentUrl(value, policy);
  const signal = AbortSignal.timeout(3600000);
  try {
    for (let hop = 0; hop <= policy.maxRedirects; hop++) {
      const response = await requestAttachment(url, signal);
      if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
        const location = response.headers.location;
        response.destroy();
        if (!policy.followRedirects || policy.maxRedirects === 0)
          fail('ATTACHMENT_REDIRECT_DISABLED', 'File provider redirects are disabled by administrator policy', 403);
        if (!location || hop === policy.maxRedirects) fail('ATTACHMENT_REDIRECT_LIMIT', 'File provider redirect could not be completed', 502);
        url = validateAttachmentRedirect(url, location, policy);
        continue;
      }
      if (response.statusCode === 401 || response.statusCode === 403) {
        response.destroy();
        fail('ATTACHMENT_ACCESS_DENIED', 'The file provider denied access to this reference. A connector-authorized file reference is required; browser credentials will not be forwarded.', 403);
      }
      if (response.statusCode === 404 || response.statusCode === 410) {
        response.destroy();
        fail('ATTACHMENT_REFERENCE_EXPIRED', 'The file reference is no longer available; request a fresh authorized reference.', 404);
      }
      if (response.statusCode !== 200 || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
        response.destroy();
        fail('ATTACHMENT_DOWNLOAD_FAILED', 'ChatGPT file download failed (HTTP ' + (response.statusCode ?? 0) + ')', 502);
      }
      return response;
    }
    fail('ATTACHMENT_REDIRECT_LIMIT', 'File provider redirect could not be completed', 502);
  } catch (error) {
    if (error instanceof AppError) throw error;
    // Never include signed URLs, response bodies or low-level network error text.
    fail('ATTACHMENT_DOWNLOAD_FAILED', 'Could not retrieve the ChatGPT file; check file authorization and availability', 502);
  }
}

// Shared streaming path: check the current principal, host revision and live
// size policy for every chunk. Only the existing audited upload service can
// publish the staged destination. The controller holds at most a chunk.
export async function uploadAttachmentStream(ops: Operations, p: Principal, hostId: string,
  destination: string, source: Readable, size?: number, sha256?: string) {
  let id: string | undefined;
  try {
    const current = async () => {
      const principal = await ops.auth.refreshPrincipal(p);
      await ops.store.assertAvailable();
      return { principal, host: await ops.host(principal, hostId, 'write') };
    };
    const initial = await current();
    const limit = await getUploadLimit(ops.store);
    if (size !== undefined) checkUploadSize(size, limit);
    id = (await ops.uploads.begin(initial.principal, initial.host, destination, size, sha256)).upload_id;
    const uploadId = id;
    const chunk = Buffer.allocUnsafe(UPLOAD_CHUNK_BYTES);
    let received = 0, used = 0;
    const flush = async () => {
      if (!used) return;
      const { principal, host } = await current();
      const result = await ops.uploads.chunk(principal, host, uploadId, received, chunk.subarray(0, used));
      received = result.received; used = 0;
    };
    for await (const raw of source) {
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      checkUploadSize(received + used + bytes.length, limit);
      for (let at = 0; at < bytes.length;) {
        const n = Math.min(chunk.length - used, bytes.length - at);
        bytes.copy(chunk, used, at, at + n); used += n; at += n;
        if (used === chunk.length) await flush();
      }
    }
    await flush();
    const { principal, host } = await current();
    return await ops.uploads.finish(principal, host, uploadId);
  } catch (error) {
    if (id) await ops.uploads.cancel(p, id).catch(() => undefined);
    if (error instanceof AppError) throw error;
    fail('ATTACHMENT_TRANSFER_FAILED', 'Attachment transfer failed; no completed file was reported', 502);
  } finally { source.destroy(); }
}
export async function uploadChatAttachment(ops: Operations, p: Principal, hostId: string,
  destination: string, file: { download_url: string; file_id: string; mime_type?: string; file_name?: string }, sha256?: string) {
  // Check write authorization before opening any network connection.
  await ops.host(p, hostId, 'write');
  const policy = await getAttachmentPolicy(ops.store);
  const source = await openChatAttachment(file.download_url, policy);
  try {
    const declaredType = file.mime_type?.split(';')[0]?.trim().toLowerCase();
    const responseType = source.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    if (responseType === 'text/html' && declaredType !== 'text/html' &&
        !/\.html?$/i.test(file.file_name ?? destination))
      fail('ATTACHMENT_CONTENT_MISMATCH', 'The file provider returned an HTML page instead of the requested file; verify the authorized reference.', 502);
    const length = source.headers['content-length'];
    let size: number | undefined;
    if (length !== undefined) {
      if (!/^\d+$/.test(length)) fail('UPLOAD_SIZE_INVALID', 'Invalid attachment content length');
      size = Number(length); checkUploadSize(size, await getUploadLimit(ops.store));
    }
    return await uploadAttachmentStream(ops, p, hostId, destination, source, size, sha256);
  } finally { source.destroy(); }
}
