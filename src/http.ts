import { createServer, type Server } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Desk } from './desk.js';
import type { Config } from './identity.js';
import { buildMcpServer } from './mcp.js';

/**
 * MCP over Streamable HTTP, stateless: each POST carries a bearer token,
 * gets its own short-lived MCP server for that identity, and is done.
 */
export function createMcpHttpServer(desk: Desk, config: Config): Server {
  return createServer(async (req, res) => {
    const reply = (status: number, message: string) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
    };
    try {
      if (new URL(req.url ?? '/', 'http://local').pathname !== '/mcp')
        return reply(404, 'Not found');
      if (req.method !== 'POST') return reply(405, 'Method not allowed');
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      const entry = config.identities.find((candidate) => candidate.token === bearer);
      if (!entry) {
        desk.recordAccess(
          { id: 'unknown', role: 'none' },
          'http_request',
          'PERMISSION_DENIED',
          'missing or unknown bearer token',
        );
        return reply(401, 'Unauthorized');
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));

      const server = buildMcpServer(desk, { id: entry.id, role: entry.role });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      console.error('signoff http:', error);
      if (!res.headersSent) reply(500, 'Internal server error');
    }
  });
}
