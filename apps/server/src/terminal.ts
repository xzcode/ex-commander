import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Operations } from './operations.js';
import type { WebAuth } from './http.js';
import { type Principal, fail } from './domain.js';
import { randomToken, sha256 } from './security.js';
import { BINARY_LIMIT } from './files.js';
import { checkUploadSize, getUploadLimit, UPLOAD_CHUNK_BYTES } from './upload-limits.js';

declare module 'fastify' { interface FastifyRequest { principal?: Principal; terminalSession?: string } }
export async function registerTerminal(app: FastifyInstance, ops: Operations, web: WebAuth) {
  const { store, auth } = ops;
  app.get('/api/files/download', async (req, reply) => {
    const p = await web(req), a = z.object({ hostId: z.string().max(80), path: z.string().max(1024) }).parse(req.query);
    await store.assertAvailable(); const host = await ops.host(p, a.hostId, 'read');
    const data = await store.audit(p, 'browser_download', { host_id: a.hostId, path: a.path }, () => ops.files.download(host, a.path));
    return reply.header('Content-Type', 'application/octet-stream').header('Cache-Control', 'no-store').header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(a.path.split('/').pop() ?? 'download')}`).send(data);
  });
  // Compatibility multipart endpoint. New browser clients use the chunk API so
  // each request stays bounded even when the whole file is several gigabytes.
  app.post('/api/files/upload', async req => {
    const p = await web(req, true), a = z.object({ hostId: z.string().max(80), path: z.string().max(1024), expected: z.string().regex(/^[a-f0-9]{64}$/).optional() }).parse(req.query);
    await store.assertAvailable();
    const host = await ops.host(p, a.hostId, 'write');
    const limit = await getUploadLimit(store);
    const part = await req.file({ limits: { fileSize: Math.min(limit, a.expected ? BINARY_LIMIT : limit) + 1, files: 1, fields: 4 } });
    if (!part) fail('UPLOAD_REQUIRED', 'Attach one file');
    return store.audit(p, 'browser_upload', { host_id: a.hostId, path: a.path }, async () => {
      if (a.expected) {
        const bytes = await part.toBuffer();
        checkUploadSize(bytes.length, Math.min(limit, BINARY_LIMIT));
        if (part.file.truncated) fail('FILE_TOO_LARGE', 'Existing-file replacement exceeds the supported limit', 413);
        checkUploadSize(bytes.length, await getUploadLimit(store));
        return ops.files.write(await ops.host(await auth.refreshPrincipal(p), a.hostId, 'write'), a.path, bytes, a.expected);
      }
      let id: string | undefined, sent = 0, received = 0, used = 0;
      const chunk = Buffer.allocUnsafe(UPLOAD_CHUNK_BYTES);
      const flush = async () => {
        if (!used) return;
        const current = await auth.refreshPrincipal(p);
        await store.assertAvailable();
        const h = await ops.host(current, a.hostId, 'write');
        if (!id) id = (await ops.uploads.begin(current, h, a.path)).upload_id;
        const result = await ops.uploads.chunk(current, h, id, sent, chunk.subarray(0, used));
        sent = result.received; used = 0;
      };
      try {
        for await (const value of part.file) {
          const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
          received += bytes.length; checkUploadSize(received, limit);
          let at = 0;
          while (at < bytes.length) {
            if (used === chunk.length) await flush();
            const n = Math.min(chunk.length - used, bytes.length - at);
            bytes.copy(chunk, used, at, at + n); used += n; at += n;
          }
        }
        if (part.file.truncated) fail('FILE_TOO_LARGE', 'Upload exceeds the configured single-file limit', 413);
        checkUploadSize(received, await getUploadLimit(store));
        const current = await auth.refreshPrincipal(p);
        await store.assertAvailable();
        const h = await ops.host(current, a.hostId, 'write');
        // Preserve the old Native Agent protocol for small files.
        if (!id) return ops.files.write(h, a.path, chunk.subarray(0, used));
        await flush();
        return await ops.uploads.finish(current, h, id);
      } catch (error) {
        if (id) await ops.uploads.cancel(p, id).catch(() => undefined);
        throw error;
      }
    });
  });
  app.post('/api/terminal/ticket', async req => {
    const p = await web(req, true), a = z.object({ sessionId: z.string().uuid() }).parse(req.body), session = ops.processes.get(p, a.sessionId);
    await ops.host(p, session.hostId, 'exec'); const ticket = randomToken();
    await store.col('ws_tickets').insertOne({ _id: sha256(ticket), userId: p.userId, loginSessionId: p.sessionId, terminalSession: a.sessionId, expiresAt: new Date(Date.now() + 30000) }); return { ticket };
  });
  app.get('/api/terminal', { websocket: true, preValidation: async req => {
    if (!store.config.allowedOrigins.some(o => new URL(o).host === req.headers.host && o === req.headers.origin)) fail('ORIGIN_NOT_ALLOWED', 'WebSocket origin mismatch', 403);
    const p = await web(req), { ticket } = z.object({ ticket: z.string().max(100) }).parse(req.query);
    const row = await store.col('ws_tickets').findOneAndDelete({ _id: sha256(ticket), userId: p.userId, loginSessionId: p.sessionId, expiresAt: { $gt: new Date() } });
    if (!row) fail('TICKET_EXPIRED', 'Terminal ticket expired or already used', 401);
    const session = ops.processes.get(p, row.terminalSession); await ops.host(p, session.hostId, 'exec'); req.principal = p; req.terminalSession = row.terminalSession;
  } }, (socket, req) => {
    const p = req.principal!, id = req.terminalSession!, session = ops.processes.get(p, id); let cursor = 0, queue = Promise.resolve(), pending = 0;
    const send = () => {
      if (socket.readyState !== 1) return;
      if (socket.bufferedAmount > 1024 * 1024) { socket.close(1009, 'Slow consumer'); return; }
      const output = ops.processes.read(p, id, cursor, 64000); cursor = output.cursor; socket.send(JSON.stringify({ type: 'output', ...output }));
    };
    const timer = setInterval(() => { void (async () => { try { const current = await auth.refreshPrincipal(p); await ops.host(current, session.hostId, 'exec'); await store.assertAvailable(); send(); } catch { socket.close(1008, 'Authorization expired or revoked'); } })(); }, 5000);
    timer.unref(); session.events.on('output', send); send();
    socket.on('message', raw => {
      if (++pending > 100) { socket.close(1008, 'Too many pending messages'); return; }
      queue = queue.then(async () => {
        const a = z.discriminatedUnion('type', [z.object({ type: z.literal('input'), data: z.string().max(32768) }), z.object({ type: z.literal('resize'), cols: z.number().int().min(20).max(500), rows: z.number().int().min(5).max(300) })]).parse(JSON.parse(raw.toString()));
        const current = await auth.refreshPrincipal(p); await ops.host(current, session.hostId, 'exec'); await store.assertAvailable();
        if (a.type === 'input') await ops.call(current, 'interact_with_process', { session_id: id, input: a.data });
        else await ops.processes.resize(current, id, a.cols, a.rows);
      }).catch(() => { socket.close(1008, 'Terminal request rejected'); }).finally(() => { pending--; });
    });
    socket.once('close', () => { clearInterval(timer); session.events.off('output', send); }); socket.on('error', () => socket.close());
  });
}
