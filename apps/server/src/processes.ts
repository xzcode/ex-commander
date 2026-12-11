import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { Client, ClientChannel } from 'ssh2';
import { type Host, type Principal, fail, ownerKey } from './domain.js';
import { type Ssh } from './ssh.js';
import { shellQuote, sha256 } from './security.js';

export class OutputBuffer {
  text = ''; base = 0;
  constructor(readonly capacity = 1024 * 1024) {}
  push(text: string) { this.text += text; if (this.text.length > this.capacity) { const cut = this.text.length - this.capacity; this.text = this.text.slice(cut); this.base += cut; } }
  read(cursor = 0, length = 32000) {
    const start = Math.min(Math.max(cursor, this.base), this.base + this.text.length), end = Math.min(start + length, this.base + this.text.length);
    return { output: this.text.slice(start - this.base, end - this.base), cursor: end, truncated: cursor < this.base, earliestCursor: this.base };
  }
}
export function durableCommand(name: string, command: string): string {
  // Create an idle pane first, so even an immediately exiting command retains its output.
  const session = shellQuote(name), pane = shellQuote(`${name}:0.0`);
  return `tmux new-session -d -s ${session} ${shellQuote('sleep 2147483647')} && tmux set-option -t ${session} remain-on-exit on && tmux respawn-pane -k -t ${pane} ${shellQuote(`sh -lc ${shellQuote(command)}`)} && tmux attach-session -t ${session}`;
}
type Session = {
  id: string; owner: string; userId: string; hostId: string; client?: Client; channel?: ClientChannel;
  native?: true; pollTimer?: NodeJS.Timeout; polling?: boolean; remoteCursor?: number;
  output: OutputBuffer; events: EventEmitter; state: 'running' | 'exited' | 'terminated' | 'disconnected';
  code: number | null; createdAt: Date; timer: NodeJS.Timeout; durableName?: string;
};
type StartOptions = { cwd?: string; pty?: boolean; timeoutMs?: number; durable?: boolean };
export class Processes {
  readonly sessions = new Map<string, Session>();
  private starting = new Map<string, number>();
  constructor(readonly ssh: Ssh) {}
  get(p: Principal, id: string) {
    const s = this.sessions.get(id);
    if (!s || s.owner !== ownerKey(p)) fail('SESSION_NOT_FOUND', 'Session not found for this caller', 404);
    return s;
  }
  async start(p: Principal, host: Host, command?: string, options: StartOptions = {}) {
    this.prune(); const owner = ownerKey(p), pending = this.starting.get(owner) ?? 0;
    const pendingTotal = [...this.starting.values()].reduce((a, b) => a + b, 0);
    const active = [...this.sessions.values()].filter(s => s.state === 'running');
    if (this.sessions.size + pendingTotal >= 64 || active.length + pendingTotal >= 16 || active.filter(s => s.owner === owner).length + pending >= 4) fail('SESSION_LIMIT', 'Concurrent session limit reached', 429);
    if (!host.allowExec) fail('EXEC_DISABLED', 'Shell execution is not enabled on this host', 403);
    if (options.durable && (host.platform !== 'linux' || !command)) fail('DURABLE_ARGUMENT', 'Durable tasks require Linux and an explicit command');
    this.starting.set(owner, pending + 1);
    try { return host.transport === 'native' ? await this.openNative(p, host, command, options) : await this.open(p, host, command, options); }
    finally { const count = (this.starting.get(owner) ?? 1) - 1; if (count) this.starting.set(owner, count); else this.starting.delete(owner); }
  }
  private async openNative(p: Principal, host: Host, command: string | undefined, options: StartOptions) {
    if (options.durable) fail('NATIVE_DURABLE_UNSUPPORTED', 'Native Agent durable tasks are not supported; keep the Agent online', 409);
    const reply = await this.ssh.agents!.rpc(host._id, 'start_process', { command, cwd: options.cwd, pty: options.pty,
      timeout_ms: options.timeoutMs ?? 3600000, roots: host.roots });
    const id = reply?.session_id;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) fail('NATIVE_SESSION_INVALID', 'Agent returned invalid session id', 502);
    const timer = setTimeout(() => this.finish(id, 'terminated'), Math.min(options.timeoutMs ?? 3600000, 3600000)); timer.unref();
    const session: Session = { id, native: true, remoteCursor: 0, owner: ownerKey(p), userId: p.userId, hostId: host._id,
      output: new OutputBuffer(), events: new EventEmitter(), state: 'running', code: null,
      createdAt: new Date(), timer };
    this.sessions.set(id, session);
    try {
      await this.ssh.store.col('jobs').insertOne({ _id: id, owner: session.owner, userId: p.userId, hostId: host._id,
        state: 'running', commandHash: command ? sha256(command) : undefined, createdAt: session.createdAt, native: true,
        instanceId: this.ssh.store.instanceId });
    } catch (e) { this.finish(id, 'terminated'); throw e; }
    session.pollTimer = setInterval(() => { void this.syncNative(session); }, 350);
    session.pollTimer.unref();
    await this.syncNative(session);
    return { session_id: id, state: session.state, output: session.output.read() };
  }
  private async syncNative(session: Session) {
    if (session.state !== 'running' || session.polling) return;
    session.polling = true;
    try {
      const value = await this.ssh.agents!.rpc(session.hostId, 'read_process_output',
        { session_id: session.id, cursor: session.remoteCursor ?? 0, length: 64000 });
      if (session.state !== 'running') return;
      if (typeof value.output === 'string' && value.output) {
        session.output.push(value.output); session.events.emit('output');
      }
      session.remoteCursor = Number(value.cursor ?? session.remoteCursor);
      if (value.state !== 'running') {
        session.code = typeof value.exitCode === 'number' ? value.exitCode : null;
        this.finish(session.id, value.state === 'exited' ? 'exited' : 'disconnected');
      }
    } catch { if (session.state === 'running') this.finish(session.id, 'disconnected'); }
    finally { session.polling = false; }
  }
  private async open(p: Principal, host: Host, command: string | undefined, options: StartOptions) {
    const id = randomUUID(), client = await this.ssh.connect(host);
    let cmd = command;
    const durableName = options.durable ? `rcm-${id}` : undefined;
    if (cmd && options.cwd) cmd = host.platform === 'windows'
      ? `Set-Location -LiteralPath '${options.cwd.replace(/'/g, "''")}'; if (-not $?) { exit 1 }; ${cmd}`
      : `cd -- ${shellQuote(options.cwd)} && ${cmd}`;
    if (cmd && durableName) cmd = durableCommand(durableName, cmd);
    if (cmd && host.platform === 'windows') cmd = `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(cmd, 'utf16le').toString('base64')}`;
    let channel: ClientChannel;
    try {
      channel = await new Promise<ClientChannel>((resolve, reject) => {
        const timeout = setTimeout(() => { client.destroy(); reject(new Error('SSH channel open timed out')); }, 15000); timeout.unref();
        const cb = (error: Error | undefined, result: ClientChannel) => { clearTimeout(timeout); error ? reject(error) : resolve(result); };
        if (cmd) client.exec(cmd, { pty: options.pty || options.durable ? { term: 'xterm-256color', cols: 100, rows: 30 } : false }, cb);
        else client.shell({ term: 'xterm-256color', cols: 100, rows: 30 }, cb);
      });
    } catch (e) { client.end(); throw e; }
    const timer = setTimeout(() => this.finish(id, 'terminated'), Math.min(options.timeoutMs ?? 3600000, 3600000)); timer.unref();
    const s: Session = { id, owner: ownerKey(p), userId: p.userId, hostId: host._id, client, channel, output: new OutputBuffer(), events: new EventEmitter(), state: 'running', code: null, createdAt: new Date(), timer, durableName };
    this.sessions.set(id, s);
    const decoder = new StringDecoder('utf8'), errorDecoder = new StringDecoder('utf8');
    const append = (text: string) => { if (text) { s.output.push(text); s.events.emit('output'); } };
    channel.on('data', (b: Buffer) => append(decoder.write(b)));
    channel.stderr.on('data', (b: Buffer) => append(errorDecoder.write(b)));
    channel.on('exit', (code: number) => { s.code = code; });
    channel.on('close', () => { append(decoder.end() + errorDecoder.end()); this.finish(id, s.state === 'running' ? 'exited' : s.state); });
    channel.on('error', () => this.finish(id, 'disconnected'));
    client.once('close', () => { if (s.state === 'running') this.finish(id, 'disconnected'); });
    try {
      await this.ssh.store.col('jobs').insertOne({ _id: id, owner: s.owner, userId: p.userId, hostId: host._id, state: s.state, commandHash: command ? sha256(command) : undefined, createdAt: s.createdAt, durableName, instanceId: this.ssh.store.instanceId });
    } catch (e) { this.finish(id, 'terminated'); throw e; }
    return { session_id: id, state: s.state, durableName, output: s.output.read() };
  }
  read(p: Principal, id: string, cursor = 0, length = 32000) {
    const s = this.get(p, id); return { session_id: id, state: s.state, exitCode: s.code, durableName: s.durableName, ...s.output.read(cursor, length) };
  }
  input(p: Principal, id: string, input: string) {
    const s = this.get(p, id); if (s.state !== 'running') fail('SESSION_ENDED', 'Session has ended', 409);
    if (Buffer.byteLength(input) > 65536) fail('INPUT_TOO_LARGE', 'Input exceeds 64 KiB', 413);
    if (s.native) return this.ssh.agents!.rpc(s.hostId, 'interact_with_process', { session_id: s.id, input });
    if (s.channel!.writableLength > 1024 * 1024) fail('INPUT_BACKPRESSURE', 'Remote process is not consuming input', 429);
    s.channel!.write(input); return { accepted: true };
  }
  resize(p: Principal, id: string, cols: number, rows: number) { const s = this.get(p, id); if (s.native) return this.ssh.agents!.rpc(s.hostId, 'resize_process', { session_id: id, cols, rows }); s.channel!.setWindow(rows, cols, 0, 0); }
  stop(p: Principal, id: string) { const s = this.get(p, id); this.finish(id, 'terminated'); return { stopped: true, note: s.native ? 'Native process stopped' : 'A durable tmux job is detached, not killed. Use its recorded tmux name to stop it explicitly.' }; }
  private finish(id: string, state: Session['state']) {
    const s = this.sessions.get(id); if (!s) return;
    const wasRunning = s.state === 'running'; s.state = state; clearTimeout(s.timer);
    if (s.pollTimer) clearInterval(s.pollTimer);
    if (wasRunning) {
      if (s.native) {
        if (state === 'terminated') void this.ssh.agents?.rpc(s.hostId, 'force_terminate', { session_id: id }).catch(() => undefined);
      } else { s.channel!.close(); s.client!.end(); }
      s.events.emit('output');
      void this.ssh.store.col('jobs').updateOne({ _id: id }, { $set: { state, exitCode: s.code, endedAt: new Date() } }).catch(() => undefined);
    }
  }
  prune() {
    for (const [id, s] of this.sessions) if (s.state !== 'running' && (Date.now() - s.createdAt.getTime() > 600000 || this.sessions.size >= 48)) { s.events.removeAllListeners(); this.sessions.delete(id); }
  }
  list(p: Principal) { return [...this.sessions.values()].filter(s => s.owner === ownerKey(p)).map(s => ({ session_id: s.id, hostId: s.hostId, state: s.state, createdAt: s.createdAt, durableName: s.durableName })); }
  closeUser(userId: string) { for (const s of this.sessions.values()) if (s.userId === userId) this.finish(s.id, 'terminated'); }
  closeHost(hostId: string) { for (const s of this.sessions.values()) if (s.hostId === hostId) this.finish(s.id, 'terminated'); }
  closeAll() { for (const id of this.sessions.keys()) this.finish(id, 'disconnected'); }
}
