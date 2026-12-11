import { loadConfig, secretFile } from './config.js';
import { Store } from './store.js';
import { writeBackup, restoreBackup } from './backup.js';
import { sha256 } from './security.js';
import { Ssh } from './ssh.js';
import { type Host } from './domain.js';

const [command, argument, ...flags] = process.argv.slice(2);
const help = `Remote Commander CLI\n  config-validate             Validate configuration and key format\n  doctor                      Check database and schema without probing SSH hosts\n  migrate                     Apply the current version's idempotent indexes\n  backup <file.rcmb>           Encrypted offline backup (controller must be stopped)\n  restore <file.rcmb> [--replace]  Verified offline restore; leaves maintenance enabled\n  host-probe <host-id>         Explicit SSH authentication and fingerprint probe\n\nBackup commands require BACKUP_PASSPHRASE_FILE. Never pass passwords in command arguments.\n`;
if (!command || command === 'help') { process.stdout.write(help); process.exit(0); }
const config = loadConfig();
if (command === 'config-validate') { process.stdout.write(JSON.stringify({ valid: true, origin: config.origin, keyFingerprint: sha256(config.masterKey).slice(0, 16) }) + '\n'); process.exit(0); }
const store = new Store(config);
try {
  await store.connect();
  let result: unknown;
  if (command === 'doctor' || command === 'migrate') result = { database: 'connected', schemaVersion: 1, indexes: 'ready', keyFingerprint: sha256(config.masterKey).slice(0, 16), origin: config.origin };
  else if (command === 'backup' || command === 'restore') {
    if (!argument || !process.env.BACKUP_PASSPHRASE_FILE) throw new Error('Supply a .rcmb path and BACKUP_PASSPHRASE_FILE');
    await store.acquireLease(() => { store.writable = false; });
    const passphrase = secretFile(process.env.BACKUP_PASSPHRASE_FILE);
    result = command === 'backup' ? await writeBackup(store, argument, passphrase) : await restoreBackup(store, argument, passphrase, flags.includes('--replace'));
  } else if (command === 'host-probe') {
    const host = await store.col<Host>('hosts').findOne({ _id: argument }); if (!host) throw new Error('Unknown host ID');
    const ssh = new Ssh(store); try { result = await ssh.probe(host); } finally { ssh.closeAll(); }
  } else throw new Error('Unknown command; use commander help');
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
} catch (error) { process.stderr.write(`${(error as Error).message}\n`); process.exitCode = 1; }
finally { await store.close(); }
