import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI, call, connect, makeWorkspace, type Workspace } from '../scripts/workspace.js';
import { openDb } from '../src/db.js';
import { Desk } from '../src/desk.js';
import { createMcpHttpServer } from '../src/http.js';
import { loadConfig } from '../src/identity.js';
import { allHold, checkInvariants } from '../src/invariants.js';

let workspace: Workspace;
const clients: Client[] = [];
const as = async (id: string) => {
  const client = await connect(workspace, id);
  clients.push(client);
  return client;
};

beforeAll(async () => {
  workspace = makeWorkspace({
    root: 'admin',
    ada: 'editor',
    scout: 'agent',
    quill: 'agent',
    guest: 'viewer',
  });
  const root = await as('root');
  await call(root, 'create_document', {
    document_id: 'handbook',
    title: 'Handbook',
    content: 'Line one.\n',
  });
});

afterAll(async () => {
  await Promise.all(clients.map((client) => client.close()));
  workspace.remove();
});

describe('MCP server over stdio, through the SDK client', () => {
  it('lists the tools and exposes documents as resources', async () => {
    const scout = await as('scout');
    const { tools } = await scout.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'create_document',
      'get_audit_log',
      'list_documents',
      'list_proposals',
      'propose_change',
      'read_document',
      'review_proposal',
    ]);
    expect(scout.getInstructions()).toContain('"scout"');
    const { resources } = await scout.listResources();
    expect(resources.map((resource) => resource.uri)).toEqual(['signoff://documents/handbook']);
    const read = await scout.readResource({ uri: 'signoff://documents/handbook' });
    expect(read.contents[0]).toMatchObject({ text: 'Line one.\n' });
  });

  it('runs the whole story: propose, refused publish, approve, conflict, audit', async () => {
    const [scout, quill, ada, guest] = await Promise.all([
      as('scout'),
      as('quill'),
      as('ada'),
      as('guest'),
    ]);

    const doc = await call<{ version: number; content: string }>(scout, 'read_document', {
      document_id: 'handbook',
    });
    expect(doc).toMatchObject({ ok: true, data: { version: 1, content: 'Line one.\n' } });

    const first = await call<{ proposal: { id: number } }>(scout, 'propose_change', {
      document_id: 'handbook',
      base_version: 1,
      edits: [{ old_text: 'one', new_text: 'two' }],
      note: 'Fix the number.',
    });
    const second = await call<{ proposal: { id: number } }>(quill, 'propose_change', {
      document_id: 'handbook',
      base_version: 1,
      content: 'Line one, rewritten.\n',
      note: 'Rewrite.',
    });
    if (!first.ok || !second.ok) throw new Error('proposals should be accepted');

    const selfPublish = await call(scout, 'review_proposal', {
      proposal_id: first.data.proposal.id,
      decision: 'approve',
    });
    expect(selfPublish).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' });
    expect(
      await call(guest, 'propose_change', {
        document_id: 'handbook',
        base_version: 1,
        content: 'x',
        note: '',
      }),
    ).toMatchObject({
      ok: false,
      code: 'PERMISSION_DENIED',
    });

    expect(
      await call(ada, 'review_proposal', {
        proposal_id: first.data.proposal.id,
        decision: 'approve',
      }),
    ).toMatchObject({
      ok: true,
      data: { status: 'approved', published_version: 2 },
    });
    expect(
      await call(ada, 'review_proposal', {
        proposal_id: second.data.proposal.id,
        decision: 'approve',
      }),
    ).toMatchObject({
      ok: false,
      code: 'VERSION_CONFLICT',
      error: { base_version: 1, live_version: 2 },
    });
    expect(await call(quill, 'read_document', { document_id: 'handbook' })).toMatchObject({
      data: { version: 2, content: 'Line two.\n' },
    });

    expect(await call(scout, 'get_audit_log')).toMatchObject({
      ok: false,
      code: 'PERMISSION_DENIED',
    });
    const log = await call<{ entries: Array<{ actor: string; action: string; outcome: string }> }>(
      ada,
      'get_audit_log',
      { limit: 200 },
    );
    if (!log.ok) throw new Error('editor should read the log');
    const lines = log.data.entries.map(
      (entry) => `${entry.actor} ${entry.action} ${entry.outcome}`,
    );
    expect(lines).toContain('scout review_proposal PERMISSION_DENIED');
    expect(lines).toContain('ada review_proposal VERSION_CONFLICT');
    expect(lines).toContain('scout get_audit_log PERMISSION_DENIED');

    expect(allHold(checkInvariants(openDb(workspace.db)))).toBe(true);
  });

  it('refuses to start with a token that is not in the config', async () => {
    const client = new Client({ name: 'stranger', version: '0.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, 'serve'],
      env: {
        ...getDefaultEnvironment(),
        ...workspace.env('root'),
        SIGNOFF_TOKEN: 'not-a-real-token',
      },
      stderr: 'ignore',
    });
    await expect(client.connect(transport)).rejects.toThrow();
  });
});

describe('the config in the README', () => {
  it('connects when given to a real MCP client', async () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const block = /```json\n(\{\s*"mcpServers"[\s\S]*?)\n```/.exec(readme)?.[1];
    if (!block) throw new Error('README has no mcpServers JSON block');
    const entry = (
      JSON.parse(block) as {
        mcpServers: { signoff: { command: string; args: string[]; env: Record<string, string> } };
      }
    ).mcpServers.signoff;
    expect(Object.keys(entry.env).sort()).toEqual([
      'SIGNOFF_CONFIG',
      'SIGNOFF_DB',
      'SIGNOFF_TOKEN',
    ]);
    expect(entry.args.at(-2)).toMatch(/\/dist\/cli\.js$/);

    // Same shape as the README, with the placeholder paths and token filled in.
    const client = new Client({ name: 'readme-check', version: '0.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: entry.command,
        args: [CLI, ...entry.args.slice(-1)],
        env: { ...getDefaultEnvironment(), ...workspace.env('scout') },
        stderr: 'ignore',
      }),
    );
    clients.push(client);
    expect(client.getServerVersion()).toMatchObject({ name: 'signoff' });
    expect(await call(client, 'list_documents')).toMatchObject({ ok: true });
  });
});

describe('MCP server over Streamable HTTP', () => {
  it('maps the bearer token to an identity and refuses an unknown one', async () => {
    const db = openDb(workspace.db);
    const server = createMcpHttpServer(new Desk(db), loadConfig(workspace.config));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
    const open = async (token: string) => {
      const client = new Client({ name: 'http-client', version: '0.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      return client;
    };
    try {
      const guest = await open(workspace.tokens.guest ?? '');
      expect(await call(guest, 'list_documents')).toMatchObject({ ok: true });
      expect(
        await call(guest, 'propose_change', {
          document_id: 'handbook',
          base_version: 1,
          content: 'x',
          note: '',
        }),
      ).toMatchObject({
        ok: false,
        code: 'PERMISSION_DENIED',
      });
      await guest.close();
      await expect(open('wrong-token')).rejects.toThrow();
      const last = db
        .prepare('SELECT actor, action, outcome FROM audit_log ORDER BY id DESC LIMIT 1')
        .get();
      expect(last).toMatchObject({
        actor: 'unknown',
        action: 'http_request',
        outcome: 'PERMISSION_DENIED',
      });
    } finally {
      server.close();
    }
  });
});
