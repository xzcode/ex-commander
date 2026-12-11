import Fastify, { type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import websocket from '@fastify/websocket';
import formbody from '@fastify/formbody';
import staticFiles from '@fastify/static';
import { existsSync } from 'node:fs';
import { z, ZodError } from 'zod';
import { type Operations } from './operations.js';
import { AppError, fail, publicUser, can, type Principal } from './domain.js';
import { passwordHash, verifyPassword } from './security.js';
import { BINARY_LIMIT } from './files.js';
import { INLINE_UPLOAD_BODY_LIMIT } from './upload-limits.js';
import { publicOriginForHost } from './config.js';
import { registerMcp } from './mcp.js';
import { registerOAuth } from './oauth.js';
import { registerAdmin } from './admin.js';
import { registerAgent } from './agent.js';
import { registerPairing } from './pairing.js';
import { registerTerminal } from './terminal.js';

export type WebAuth = (req: FastifyRequest, write?: boolean) => Promise<Principal>;
export async function createHttp(ops: Operations) {
  const { store, auth } = ops, config = store.config;
  const app = Fastify({ bodyLimit: 8 * 1024 * 1024, trustProxy: config.REVERSE_PROXY === 'true', requestTimeout: 30000,
    logger: { level: 'info', serializers: { req: req => ({ method: req.method, path: req.url?.split('?')[0], id: req.id }), res: res => ({ statusCode: res.statusCode }) }, redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers.set-cookie'] } });
  await app.register(cookie);
  await app.register(helmet, { contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"], workerSrc: ["'self'", 'blob:'], frameAncestors: ["'none'"], formAction: ["'self'"], upgradeInsecureRequests: config.secure ? [] : null } } });
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
  await app.register(formbody);
  await app.register(multipart, { limits: { fileSize: BINARY_LIMIT, files: 1, fields: 4 } });
  await app.register(websocket, { options: { maxPayload: 65536 } });
  app.addHook('onRequest', async (req, reply) => {
    if (req.url.startsWith('/health/')) return;
    reply.header('Cache-Control', 'no-store');
    if (!config.allowedOrigins.some(origin => new URL(origin).host === req.headers.host)) fail('HOST_NOT_ALLOWED', 'Unrecognized Host header', 403);
    const requestOrigin = publicOriginForHost(config, req.headers.host);
    if (req.headers.origin && req.headers.origin !== requestOrigin) fail('ORIGIN_NOT_ALLOWED', 'Cross-origin requests are not allowed', 403);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !store.writable) fail('CONTROLLER_UNAVAILABLE', 'Controller is draining or has lost its lease', 503);
    if (req.url.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers.origin !== requestOrigin) fail('ORIGIN_REQUIRED', 'Same-origin browser request required', 403);
  });
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ code: 'VALIDATION', message: 'Invalid request parameters', issues: error.issues.map(i => ({ path: i.path.join('.'), message: i.message })) });
    if (error instanceof AppError) return reply.code(error.status).send({ code: error.code, message: error.message });
    const status = error !== null && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    req.log.error({ requestId: req.id, errorType: error instanceof Error ? error.name : 'UnknownError' }, 'Request failed');
    return reply.code(status).send({ code: 'REQUEST_FAILED', message: 'Request failed; inspect the audit status and host configuration', requestId: req.id });
  });
  const web: WebAuth = (req, write = false) => auth.web(req.cookies.rcm_session, typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : undefined, write);
  app.get('/health/live', async () => ({ status: 'alive' }));
  app.get('/health/ready', async (_req, reply) => {
    try { await store.db.command({ ping: 1 }); if (!store.writable) throw new Error('lease'); return { status: 'ready' }; }
    catch { return reply.code(503).send({ status: 'not-ready' }); }
  });
  app.post('/api/login', { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, async (req, reply) => {
    const a = z.object({ username: z.string().min(1).max(80), password: z.string().max(256) }).parse(req.body);
    const result = await auth.login(a.username, a.password);
    reply.setCookie('rcm_session', result.raw, { httpOnly: true, secure: config.secure, sameSite: 'strict', path: '/', maxAge: 8 * 3600 });
    return { csrf: result.csrf, user: publicUser(await auth.user(result.principal.userId)) };
  });
  app.post('/api/logout', async (req, reply) => { const p = await web(req, true); await store.col('login_sessions').deleteOne({ _id: p.sessionId }); ops.processes.closeUser(p.userId); reply.clearCookie('rcm_session', { path: '/' }); return { ok: true }; });
  app.get('/api/me', async req => { const p = await web(req); const s = await store.col('login_sessions').findOne({ _id: p.sessionId }); return { user: publicUser(await auth.user(p.userId)), csrf: s?.csrf }; });
  app.post('/api/password', async req => {
    const p = await web(req, true), a = z.object({ oldPassword: z.string().max(256), newPassword: z.string().min(14).max(256) }).parse(req.body);
    const user = await auth.user(p.userId); if (!await verifyPassword(a.oldPassword, user.passwordHash)) fail('UNAUTHORIZED', 'Current password is incorrect', 401);
    return store.audit(p, 'password_change', {}, async () => { await store.col('users').updateOne({ _id: p.userId }, { $set: { passwordHash: await passwordHash(a.newPassword) } }); await auth.revokeUser(p.userId); ops.processes.closeUser(p.userId); return { loginRequired: true }; });
  });
  app.get('/api/jobs', async req => {
    const p = await web(req);
    const rows = await store.col('jobs').find(p.role === 'admin' ? {} : { userId: p.userId }).sort({ createdAt: -1 }).limit(50).toArray();
    return rows.filter(row => p.role === 'admin' || can(p, row.hostId, 'exec'));
  });
  // Only the inline file-upload endpoint needs a larger JSON request body.
  app.post('/api/tools/upload_file', { bodyLimit: INLINE_UPLOAD_BODY_LIMIT,
    onRequest: async req => { await web(req, true); }
  }, async req => ops.call(await web(req, true), 'upload_file', req.body ?? {}));
  app.post('/api/tools/:name', async req => { const p = await web(req, true), { name } = req.params as { name: string }; return ops.call(p, name, req.body ?? {}); });
  await registerAdmin(app, ops, web);
  await registerAgent(app, ops, web);
  await registerPairing(app, ops, web);
  await registerTerminal(app, ops, web);
  await registerOAuth(app, ops, web);
  await registerMcp(app, ops);
  if (existsSync(config.WEB_ROOT)) await app.register(staticFiles, { root: config.WEB_ROOT, index: ['index.html'] });
  return app;
}
