import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

// Local stdio bridge: no database credentials or SSH keys are needed on the AI client's machine.
const endpoint = new URL(process.env.MCP_URL ?? 'http://localhost:3100/mcp');
if (endpoint.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) throw new Error('Remote MCP_URL must use HTTPS');
if (!process.env.MCP_TOKEN_FILE) throw new Error('Set MCP_TOKEN_FILE to a protected personal-token file');
const token = readFileSync(process.env.MCP_TOKEN_FILE, 'utf8').trim();
const client = new Client({ name: 'remote-commander-stdio', version: '0.1.0' });
await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
const server = new Server({ name: 'remote-commander-bridge', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => client.listTools());
server.setRequestHandler(CallToolRequestSchema, request => client.callTool(request.params));
await server.connect(new StdioServerTransport());
const close = async () => { await client.close(); await server.close(); };
process.once('SIGTERM', () => { void close(); }); process.once('SIGINT', () => { void close(); });
