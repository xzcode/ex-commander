import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Operations } from './operations.js';
import { type Principal, grantSchema, dynamicCapabilitiesSchema, fail } from './domain.js';
import { randomToken, sha256, pkce, equal } from './security.js';
import { publicOriginForHost } from './config.js';

const requestSchema = z.object({ client_id: z.string().max(100), redirect_uri: z.string().url().max(2048), response_type: z.literal('code'),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/), code_challenge_method: z.literal('S256'),
  state: z.string().min(1).max(1024), scope: z.string().max(100).default('read'), resource: z.string().url() });
// Public RFC 7591 registration is enabled only with an explicit redirect-host allowlist.
// ChatGPT is limited further to its documented connector OAuth callback paths.
const dcrSchema = z.object({
  client_name: z.string().trim().min(1).max(100).default('MCP client'),
  redirect_uris: z.array(z.string().url().max(2048)).min(1).max(5),
  token_endpoint_auth_method: z.literal('none').default('none'),
  grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])).min(1).max(2).optional(),
  response_types: z.array(z.literal('code')).min(1).max(1).optional(),
  application_type: z.enum(['web', 'native']).optional(),
  scope: z.string().trim().min(1).max(100).optional()
});
// Keep the callback-ID-specific URL supported; RFC 9207 stable callbacks are
// not advertised until every authorization response includes an issuer.
function safeRedirect(uri: string, hosts: string[]): boolean {
  const url = new URL(uri);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search ||
    url.port || !hosts.includes(url.hostname)) return false;
  if (url.hostname === 'chatgpt.com')
    return url.pathname === '/connector_platform_oauth_redirect' ||
      /^\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/.test(url.pathname);
  return true;
}
export async function registerOAuth(app: FastifyInstance, ops: Operations, web: (req: FastifyRequest, write?: boolean) => Promise<Principal>) {
  const { store, auth } = ops, { oauthRedirectHosts } = store.config;
  const issuerFor = (req: FastifyRequest) => publicOriginForHost(store.config, req.headers.host);
  const resourceFor = (req: FastifyRequest) => issuerFor(req) + '/mcp';
  app.get('/.well-known/oauth-authorization-server', async req => {
    const issuer = issuerFor(req);
    return {
      issuer, authorization_endpoint: issuer + '/oauth/authorize',
      token_endpoint: issuer + '/oauth/token', revocation_endpoint: issuer + '/oauth/revoke',
      ...(oauthRedirectHosts.length ? { registration_endpoint: issuer + '/oauth/register' } : {}),
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['read', 'write', 'exec']
    };
  });
  for (const route of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    app.get(route, async req => ({
      resource: resourceFor(req), authorization_servers: [issuerFor(req)],
      scopes_supported: ['read', 'write', 'exec'], bearer_methods_supported: ['header']
    }));
  }
  app.post('/oauth/register', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!oauthRedirectHosts.length) fail('REGISTRATION_DISABLED', 'Ask an administrator to register the OAuth client', 403);
    if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json'))
      fail('DCR_CONTENT_TYPE', 'Dynamic registration requires application/json', 415);
    await store.assertAvailable();
    const a = dcrSchema.parse(req.body);
    if (a.grant_types && !a.grant_types.includes('authorization_code'))
      fail('DCR_UNSUPPORTED_GRANT', 'Authorization code with PKCE is required', 400);
    const grantedScopes = a.scope?.split(/\s+/).filter(Boolean);
    if (grantedScopes && (!grantedScopes.length || grantedScopes.some(s => !['read', 'write', 'exec'].includes(s))))
      fail('DCR_INVALID_SCOPE', 'Registration requests unsupported OAuth scopes', 400);
    const redirects = [...new Set(a.redirect_uris)];
    if (redirects.length !== a.redirect_uris.length)
      fail('DCR_DUPLICATE_REDIRECT', 'Duplicate redirect URIs are not allowed', 400);
    for (const redirect of redirects) {
      if (!safeRedirect(redirect, oauthRedirectHosts))
        fail('REDIRECT_NOT_ALLOWED', 'OAuth redirect must be an approved HTTPS client callback', 400);
    }
    const createdAt = new Date(), client_id = randomUUID();
    await store.col('oauth_clients').insertOne({
      _id: client_id, name: a.client_name, redirectUris: redirects,
      ...(grantedScopes ? { allowedScopes: grantedScopes } : {}),
      enabled: true, createdAt, registered: 'dynamic'
    });
    return reply.code(201).send({
      client_id, client_id_issued_at: Math.floor(createdAt.getTime() / 1000),
      client_name: a.client_name, redirect_uris: redirects,
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      ...(a.application_type ? { application_type: a.application_type } : {}),
      ...(grantedScopes ? { scope: grantedScopes.join(' ') } : {})
    });
  });
  app.get('/oauth/authorize', async (req, reply) => {
    const a = requestSchema.parse(req.query);
    const client = await store.col('oauth_clients').findOne({ _id: a.client_id, enabled: true });
    if (!client || !client.redirectUris.includes(a.redirect_uri)) fail('INVALID_CLIENT', 'Client or redirect URI is not registered');
    if (a.resource !== resourceFor(req)) fail('INVALID_TARGET', 'resource must exactly match this MCP endpoint');
    const scopes = [...new Set(a.scope.split(' ').filter(Boolean))];
    if (!scopes.length || scopes.some(s => !['read', 'write', 'exec'].includes(s))) fail('INVALID_SCOPE', 'Unsupported scope');
    if (Array.isArray(client.allowedScopes) && scopes.some(s => !client.allowedScopes.includes(s)))
      fail('INVALID_SCOPE', 'Scope exceeds registered OAuth client permissions');
    const id = randomToken();
    await store.col('oauth_requests').insertOne({ _id: id, ...a, scopes, clientName: client.name, expiresAt: new Date(Date.now() + 300000) });
    return reply.redirect(`${issuerFor(req)}/#/consent?id=${id}`);
  });
  app.get('/api/oauth/requests/:id', async req => {
    await web(req);
    const { id } = req.params as { id: string };
    const row = await store.col('oauth_requests').findOne({ _id: id, expiresAt: { $gt: new Date() } });
    if (!row) fail('CONSENT_EXPIRED', 'Authorization request expired', 404);
    return { id, clientName: row.clientName, redirectUri: row.redirect_uri, scopes: row.scopes };
  });
  app.post('/api/oauth/requests/:id/approve', async req => {
    const p = await web(req, true), { id } = req.params as { id: string };
    const a = z.object({
      authorizationMode: z.enum(['snapshot', 'dynamic_all']).default('snapshot'),
      grants: z.array(grantSchema).max(100).optional(),
      dynamicCapabilities: dynamicCapabilitiesSchema.optional()
    }).strict().parse(req.body);
    const row = await store.col('oauth_requests').findOne({ _id: id, expiresAt: { $gt: new Date() } });
    if (!row) fail('CONSENT_EXPIRED', 'Authorization request expired', 404);
    if (a.authorizationMode === 'dynamic_all') {
      if (a.grants?.length || !a.dynamicCapabilities)
        fail('INVALID_GRANTS', 'Dynamic consent cannot include fixed host grants');
      auth.validateDynamic(p, a.dynamicCapabilities);
      if (a.dynamicCapabilities.some(c => !row.scopes.includes(c)))
        fail('INVALID_SCOPE', 'Dynamic consent exceeds OAuth requested scopes');
    } else {
      if (a.dynamicCapabilities) fail('INVALID_GRANTS', 'Fixed-host consent cannot include dynamic permissions');
      await auth.validateGrants(p, a.grants ?? []);
      for (const g of a.grants ?? [])
        if (g.capabilities.some(c => !row.scopes.includes(c))) fail('INVALID_SCOPE', 'Grant exceeds requested scopes');
    }
    return store.audit(p, 'oauth_approve', {}, async () => {
      const consumed = await store.col('oauth_requests').findOneAndDelete({ _id: id, expiresAt: { $gt: new Date() } });
      if (!consumed) fail('CONSENT_EXPIRED', 'Authorization request already used', 409);
      const code = randomToken();
      await store.col('oauth_codes').insertOne({ _id: sha256(code), userId: p.userId, clientId: row.client_id, redirectUri: row.redirect_uri,
        challenge: row.code_challenge, audience: row.resource, grants: a.authorizationMode === 'dynamic_all' ? [] : a.grants,
        authorizationMode: a.authorizationMode,
        ...(a.authorizationMode === 'dynamic_all' ? { dynamicCapabilities: a.dynamicCapabilities } : {}),
        expiresAt: new Date(Date.now() + 60000) });
      const redirect = new URL(row.redirect_uri); redirect.searchParams.set('code', code); redirect.searchParams.set('state', row.state);
      return { redirect: redirect.toString() };
    });
  });
  app.post('/api/oauth/requests/:id/deny', async req => {
    await web(req, true); const { id } = req.params as { id: string };
    const row = await store.col('oauth_requests').findOneAndDelete({ _id: id, expiresAt: { $gt: new Date() } });
    if (!row) fail('CONSENT_EXPIRED', 'Authorization request expired', 404);
    const redirect = new URL(row.redirect_uri); redirect.searchParams.set('error', 'access_denied'); redirect.searchParams.set('state', row.state); return { redirect: redirect.toString() };
  });
  app.post('/oauth/token', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    const a = z.object({ grant_type: z.enum(['authorization_code', 'refresh_token']), client_id: z.string().max(100), resource: z.string().url(),
      code: z.string().max(200).optional(), redirect_uri: z.string().url().optional(), code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/).optional(), refresh_token: z.string().max(200).optional() }).parse(req.body);
    if (a.resource !== resourceFor(req) || !await store.col('oauth_clients').findOne({ _id: a.client_id, enabled: true })) return reply.code(400).send({ error: 'invalid_grant' });
    let grant: any;
    if (a.grant_type === 'authorization_code') {
      if (!a.code || !a.code_verifier || !a.redirect_uri) return reply.code(400).send({ error: 'invalid_request' });
      grant = await store.col('oauth_codes').findOneAndDelete({ _id: sha256(a.code), clientId: a.client_id, redirectUri: a.redirect_uri, audience: a.resource, expiresAt: { $gt: new Date() } });
      if (!grant || !equal(grant.challenge, pkce(a.code_verifier))) return reply.code(400).send({ error: 'invalid_grant' });
      grant.family = randomUUID();
    } else {
      if (!a.refresh_token) return reply.code(400).send({ error: 'invalid_request' });
      const id = sha256(a.refresh_token);
      grant = await store.col('refresh_tokens').findOneAndUpdate({ _id: id, clientId: a.client_id, audience: a.resource, consumed: { $ne: true }, revoked: { $ne: true }, expiresAt: { $gt: new Date() } }, { $set: { consumed: true } }, { returnDocument: 'before' });
      if (!grant) {
        const replay = await store.col('refresh_tokens').findOne({ _id: id, clientId: a.client_id, consumed: true });
        if (replay) await Promise.all(['tokens', 'refresh_tokens'].map(c => store.col(c).updateMany({ family: replay.family }, { $set: { revoked: true } })));
        return reply.code(400).send({ error: 'invalid_grant' });
      }
    }
    if (grant.audience !== a.resource) return reply.code(400).send({ error: 'invalid_grant' });
    const user = await auth.user(grant.userId);
    const principal: Principal = { userId: user._id, username: user.username, role: user.role, grants: user.grants, channel: 'web', expiresAt: new Date(Date.now() + 60000) };
    if (grant.authorizationMode !== undefined && !['snapshot', 'dynamic_all'].includes(grant.authorizationMode))
      fail('INVALID_GRANTS', 'Unknown OAuth authorization mode');
    const dynamic = grant.authorizationMode === 'dynamic_all';
    if (dynamic) {
      if (!Array.isArray(grant.grants) || grant.grants.length)
        fail('INVALID_GRANTS', 'Dynamic authorization cannot include fixed hosts');
      auth.validateDynamic(principal, grant.dynamicCapabilities);
    } else {
      if (grant.dynamicCapabilities) fail('INVALID_GRANTS', 'Unexpected dynamic OAuth capabilities');
      await auth.validateGrants(principal, grant.grants);
    }
    const capabilities = dynamic ? grant.dynamicCapabilities : [...new Set(grant.grants.flatMap((g: any) => g.capabilities))];
    const policy = { authorizationMode: dynamic ? 'dynamic_all' : 'snapshot',
      ...(dynamic ? { dynamicCapabilities: capabilities } : {}) };
    const refresh = randomToken(), access = await auth.issue(user._id, grant.grants, `OAuth ${a.client_id}`,
      new Date(Date.now() + 3600000), { clientId: a.client_id, family: grant.family, source: 'oauth', audience: a.resource, ...policy });
    await store.col('refresh_tokens').insertOne({
      _id: sha256(refresh), clientId: a.client_id, userId: user._id, audience: a.resource,
      grants: grant.grants, family: grant.family, ...policy, expiresAt: new Date(Date.now() + 7 * 86400000)
    });
    return { access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: refresh, scope: capabilities.join(' ') };
  });
  app.post('/oauth/revoke', async (req, reply) => {
    const a = z.object({ token: z.string().max(300), client_id: z.string().max(100), token_type_hint: z.string().optional() }).parse(req.body);
    const id = sha256(a.token);
    await store.col('tokens').updateOne({ _id: id, clientId: a.client_id }, { $set: { revoked: true } });
    const row = await store.col('refresh_tokens').findOne({ _id: id, clientId: a.client_id });
    if (row) await Promise.all(['tokens', 'refresh_tokens'].map(c => store.col(c).updateMany({ family: row.family }, { $set: { revoked: true } })));
    return reply.code(200).send({});
  });
}
