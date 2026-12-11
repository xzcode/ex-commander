import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';

const helper = resolve('apps/web/public/agent/native-pty.py');
const isUnix = ['linux', 'darwin'].includes(process.platform);

function startPty(command) {
  const child = spawn('python3', ['-u', helper], {
    cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe', 'pipe']
  });
  const decoder = new StringDecoder('utf8');
  let output = '', errors = '';
  child.stdout.on('data', chunk => { output += decoder.write(chunk); });
  child.stderr.on('data', chunk => { errors += chunk.toString('utf8'); });
  const closed = new Promise(resolveClose => child.once('close', code => resolveClose(code)));
  child.stdio[3].write(JSON.stringify({
    type: 'start', shell: '/bin/sh', command, cols: 100, rows: 30
  }) + '\n');
  return { child, closed, get output() { return output; }, get errors() { return errors; } };
}
async function until(run, text, timeout = 6000) {
  const limit = Date.now() + timeout;
  while (!run.output.includes(text)) {
    if (run.child.exitCode !== null || Date.now() > limit)
      throw Error('Timed out waiting for PTY output: ' + text + '\nOutput: ' + run.output.slice(-1000) + '\nErrors: ' + run.errors.slice(-1000));
    await delay(20);
  }
}
async function clean(run) {
  if (run.child.exitCode === null) run.child.kill('SIGTERM');
  await Promise.race([run.closed, delay(3000).then(() => {
    if (run.child.exitCode === null) run.child.kill('SIGKILL');
  })]);
}

test('PTY provides a controlling tty, hidden password input, and real terminal resizing', { skip: !isUnix, timeout: 15000 }, async () => {
  const command = `python3 -c 'import os,sys,getpass,shutil
print("PTY_ISATTY:"+str(os.isatty(0)),flush=True)
password=getpass.getpass("PTY_PASSWORD_PROMPT:")
print("PTY_PASSWORD_RECEIVED:"+str(len(password)),flush=True)
answer=input("PTY_SEND_INPUT:")
size=shutil.get_terminal_size()
print("PTY_SIZE:"+str(size.columns)+"x"+str(size.lines),flush=True)
print("PTY_INPUT:"+answer,flush=True)'`;
  const run = startPty(command);
  try {
    await until(run, 'PTY_PASSWORD_PROMPT:');
    const privateTestInput = 'test-password-not-a-real-secret';
    run.child.stdin.write(privateTestInput + '\n');
    await until(run, 'PTY_SEND_INPUT:');
    run.child.stdio[3].write(JSON.stringify({ type: 'resize', cols: 132, rows: 44 }) + '\n');
    await delay(150);
    run.child.stdin.write('normal input\n');
    await until(run, 'PTY_INPUT:normal input');
    const code = await run.closed;
    assert.equal(code, 0, run.errors + '\n' + run.output);
    assert.match(run.output, /PTY_ISATTY:True/);
    assert.match(run.output, /PTY_PASSWORD_RECEIVED:31/);
    assert.match(run.output, /PTY_SIZE:132x44/);
    assert.doesNotMatch(run.output, /test-password-not-a-real-secret/, 'PTY must not echo getpass secrets');
  } finally { await clean(run); }
});

test('Ctrl+C is delivered to the foreground PTY process', { skip: !isUnix, timeout: 12000 }, async () => {
  const run = startPty("python3 -c 'import time; print(\"PTY_WAITING_SIGINT\",flush=True); time.sleep(30)'");
  try {
    await until(run, 'PTY_WAITING_SIGINT');
    run.child.stdin.write('\x03');
    const code = await Promise.race([run.closed, delay(6000).then(() => { throw Error('Ctrl+C not delivered to PTY'); })]);
    assert.notEqual(code, 0, 'Interrupted process must not be reported as clean exit');
  } finally { await clean(run); }
});
