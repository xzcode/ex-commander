import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { publicOriginForHost } from './config.js';
import { AppError, type Principal } from './domain.js';
import type { Operations } from './operations.js';
import { INLINE_UPLOAD_BODY_LIMIT } from './upload-limits.js';

export function createMcp(ops: Operations, principal: Principal) {
  const server = new McpServer({ name: 'remote-commander', version: '0.1.0' });
  for (const [name, tool] of Object.entries(ops.tools)) {
    server.registerTool(name, { description: tool.description, inputSchema: tool.schema.shape,
      annotations: { readOnlyHint: tool.readOnly, destructiveHint: !tool.readOnly, openWorldHint: true },
      ...(name === 'upload_attachment' ? { _meta: { 'openai/fileParams': ['file'] } } : {}) }, async (args: Record<string, unknown>) => {
      try {
        const result = await ops.call(principal, name, args);
        if (name === 'view_image') {
          const img = result as { data_base64: string; mimeType: string; size: number; sha256: string; path: string };
          return { content: [
            { type: 'image' as const, data: img.data_base64, mimeType: img.mimeType },
            { type: 'text' as const, text: JSON.stringify({ path: img.path, size: img.size, sha256: img.sha256 }) }
          ] };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
      }
      catch (error) { return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ code: error instanceof AppError ? error.code : 'OPERATION_FAILED', message: error instanceof AppError ? error.message : 'Operation failed; no automatic retry was performed. Check host configuration and audit records.' }) }] }; }
    });
  }
  return server;
}
export async function registerMcp(app: FastifyInstance, ops: Operations) {
  const challenge = (request: FastifyRequest, reply: FastifyReply) => {
    const publicOrigin = publicOriginForHost(ops.store.config, request.headers.host);
    return reply.header('WWW-Authenticate',
      `Bearer resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource/mcp"`)
      .code(401).send({ error: 'unauthorized' });
  };
  // Authenticate before allocating the larger inline JSON request body.
  const principals = new WeakMap<FastifyRequest, Principal>();
  app.post('/mcp', { bodyLimit: INLINE_UPLOAD_BODY_LIMIT, onRequest: async (request, reply) => {
    try { principals.set(request, await ops.auth.bearer(request.headers.authorization?.replace(/^Bearer /i, '') ?? '')); }
    catch { return challenge(request, reply); }
  } }, async (request, reply) => {
    const principal = principals.get(request);
    if (!principal) return challenge(request, reply);
    const server = createMcp(ops, principal);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true,
      enableDnsRebindingProtection: true, allowedHosts: ops.store.config.allowedOrigins.map(origin => new URL(origin).host), allowedOrigins: ops.store.config.allowedOrigins });
    await server.connect(transport);
    reply.hijack();
    reply.raw.once('close', () => { void transport.close(); void server.close(); });
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });
  app.get('/mcp', async (request, reply) => {
    try { await ops.auth.bearer(request.headers.authorization?.replace(/^Bearer /i, '') ?? ''); }
    catch { return challenge(request, reply); }
    return reply.code(405).header('Allow', 'POST').send({ error: 'Stateless JSON transport; use POST' });
  });
  app.delete('/mcp', async (_request, reply) => reply.code(405).header('Allow', 'POST').send({ error: 'No MCP transport session to delete' }));
}
