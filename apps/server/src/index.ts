import { loadConfig } from './config.js';
import { Store } from './store.js';
import { Auth } from './auth.js';
import { Operations } from './operations.js';
import { createHttp } from './http.js';

const config = loadConfig(), store = new Store(config), auth = new Auth(store), ops = new Operations(store, auth);
let app: Awaited<ReturnType<typeof createHttp>> | undefined;
let closing = false;
async function close() {
  if (closing) return; closing = true; store.writable = false; ops.close();
  const guard = setTimeout(() => process.exit(1), 10000); guard.unref();
  await app?.close(); await store.close(); clearTimeout(guard);
}
try {
  await store.connect();
  await store.acquireLease(() => { void close(); });
  await auth.bootstrap();
  await store.col('jobs').updateMany({ state: 'running' }, { $set: { state: 'disconnected', recoveryNote: 'Controller restarted; durable tmux jobs may still be running. Reattach explicitly.' } });
  app = await createHttp(ops);
  await app.listen({ host: config.HOST, port: config.PORT });
  process.once('SIGINT', () => { void close(); }); process.once('SIGTERM', () => { void close(); });
} catch {
  process.stderr.write('Controller startup failed. Verify configuration, database availability and bootstrap secrets.\n');
  await close(); process.exitCode = 1;
}
