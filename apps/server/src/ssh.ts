import ssh2, { type Client, type SFTPWrapper } from 'ssh2';
const { Client: SshClient, utils } = ssh2;
import { type Store } from './store.js';
import { type Host, AppError, fail } from './domain.js';
import { equal, fingerprint, unseal } from './security.js';
import type { AgentHub } from './agent.js';

export type CredentialSecret = { kind: 'privateKey'; privateKey: string; passphrase?: string } | { kind: 'password'; password: string };
export function validateCredential(secret: CredentialSecret) {
  if (secret.kind === 'privateKey') {
    const key = utils.parseKey(secret.privateKey, secret.passphrase);
    if (key instanceof Error) fail('INVALID_KEY', 'SSH private key or passphrase is invalid');
  } else if (!secret.password || secret.password.length > 4096) fail('INVALID_PASSWORD', 'Invalid SSH password');
}
/**
 * Read the SSH server host key before authentication. The connection is
 * deliberately rejected at hostVerifier: no password, token or private key
 * ever goes to an unknown server. The Web UI explicitly asks the owner to
 * trust this first-seen fingerprint before creating any credential.
 *
 * The user must be told first-use trust does not independently establish
 * server identity; future connections use strict fingerprint pinning.
 */
export async function discoverSshHostFingerprint(address: string, port: number): Promise<string> {
  const client = new SshClient();
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (result?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Close without completing SSH user authentication.
      client.end();
      if (result) resolve(result);
      else reject(new AppError('SSH_HOSTKEY_DISCOVERY_FAILED',
        '无法读取 SSH 服务器主机指纹。请检查服务器 IP、端口及 SSH 服务是否可达。', 502));
    };
    const timer = setTimeout(() => finish(), 8000);
    timer.unref();
    client.on('error', () => finish());
    client.once('close', () => finish());
    try {
      client.connect({
        host: address.replace(/^\[|\]$/g, ''),
        port, username: 'rcm-hostkey-discovery',
        readyTimeout: 7000,
        // Deliberately reject authentication on *every* discovery request.
        hostVerifier: (key: Buffer) => { finish(fingerprint(key)); return false; },
        tryKeyboard: false
      });
    } catch { finish(); }
  });
}

export class Ssh {
  private clients = new Set<Client>();
  constructor(readonly store: Store, readonly agents?: AgentHub) {}
  async connect(host: Host): Promise<Client> {
    if (!host.enabled) fail('HOST_DISABLED', 'Host is disabled', 403);
    if (this.clients.size >= 32) fail('SSH_LIMIT', 'Concurrent SSH connection limit reached', 429);
    if (host.transport === 'native') fail('TRANSPORT_MISMATCH', 'Native hosts use authenticated Agent RPC, not SSH', 409);
    if (!host.credentialId || !host.fingerprint) fail('SSH_CONFIGURATION', 'SSH credential or fingerprint missing', 409);
    const credential = await this.store.col('credentials').findOne({ _id: host.credentialId });
    if (!credential) fail('CREDENTIAL_NOT_FOUND', 'Host credential is missing', 409);
    const secret: CredentialSecret = JSON.parse(unseal(credential.ciphertext, this.store.config.masterKey, credential._id));
    if (this.clients.size >= 32) fail('SSH_LIMIT', 'Concurrent SSH connection limit reached', 429);
    const sock = host.transport === 'agent' ? await this.agents?.open(host._id) : undefined;
    if (host.transport === 'agent' && !sock) fail('AGENT_UNAVAILABLE', 'Agent relay service is unavailable', 503);
    const client = new SshClient(); this.clients.add(client);
    client.once('close', () => { this.clients.delete(client); sock?.destroy(); });
    return new Promise<Client>((resolve, reject) => {
      let keyMatched = true, settled = false;
      const rejectOnce = () => { 
        if (settled) return; settled = true; client.end();
        reject(new AppError(keyMatched ? 'SSH_CONNECT' : 'HOST_KEY_MISMATCH', keyMatched ? 'SSH connection or authentication failed' : 'SSH host fingerprint mismatch; verify it through a trusted channel', 502));
      };
      client.on('error', rejectOnce);
      client.once('close', () => { if (!settled) rejectOnce(); });
      client.once('ready', () => { settled = true; resolve(client); });
      client.connect({
        ...(sock ? { sock } : {}),
        host: host.address.replace(/^\[|\]$/g, ''), port: host.port, username: host.username,
        ...(secret.kind === 'privateKey' ? { privateKey: secret.privateKey, passphrase: secret.passphrase } : { password: secret.password }),
        readyTimeout: 15000, keepaliveInterval: 10000, keepaliveCountMax: 3,
        hostVerifier: (key: Buffer) => { keyMatched = equal(fingerprint(key), host.fingerprint!.replace(/=+$/, '')); return keyMatched; },
        tryKeyboard: false
      });
    });
  }
  async withSftp<T>(host: Host, fn: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
    const client = await this.connect(host); let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        (async () => {
          const sftp = await new Promise<SFTPWrapper>((resolve, reject) => client.sftp((err, result) => err ? reject(err) : resolve(result)));
          // The SFTP channel can emit an error asynchronously when shutdown cancels reads.
          // Individual SFTP request errors remain reported through their callbacks/streams.
          sftp.on('error', () => undefined);
          try { return await fn(sftp); } finally { sftp.end(); }
        })(),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { client.destroy(); reject(new AppError('SFTP_TIMEOUT', 'SFTP operation exceeded its 60 second limit', 504)); }, 60000); timer.unref(); })
      ]);
    } finally { if (timer) clearTimeout(timer); client.end(); }
  }
  async probe(host: Host) {
    const start = Date.now(), client = await this.connect(host); client.end();
    return { ok: true, hostId: host._id, fingerprint: host.fingerprint, latencyMs: Date.now() - start, checkedAt: new Date() };
  }
  closeAll() { for (const client of this.clients) client.end(); this.clients.clear(); }
}
export function sftpCall<T>(sftp: SFTPWrapper, method: string, ...args: unknown[]): Promise<T> {
  return new Promise((resolve, reject) => (sftp as any)[method](...args, (error: unknown, value: T) => error ? reject(error) : resolve(value)));
}
export const noSuchFile = (e: unknown) => Boolean(e && typeof e === 'object' && 'code' in e && e.code === 2);
