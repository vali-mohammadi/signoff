import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Config, Role } from '../src/identity.js';

/** Shared by the tests, the demo and the simulation: a throwaway desk on disk. */

export const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js');

export interface Workspace {
  dir: string;
  db: string;
  config: string;
  tokens: Record<string, string>;
  env(id: string, extra?: Record<string, string>): Record<string, string>;
  remove(): void;
}

export function makeWorkspace(
  people: Record<string, Role>,
  extra: Partial<Pick<Config, 'webhooks' | 'reviewers'>> = {},
): Workspace {
  const dir = mkdtempSync(join(tmpdir(), 'signoff-'));
  const tokens: Record<string, string> = {};
  const identities = Object.entries(people).map(([id, role]) => {
    tokens[id] = randomBytes(24).toString('base64url');
    return { id, role, token: tokens[id] };
  });
  const workspace: Workspace = {
    dir,
    db: join(dir, 'signoff.db'),
    config: join(dir, 'signoff.config.json'),
    tokens,
    env: (id, more = {}) => ({
      SIGNOFF_DB: workspace.db,
      SIGNOFF_CONFIG: workspace.config,
      SIGNOFF_TOKEN: tokens[id] ?? '',
      ...more,
    }),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
  writeFileSync(
    workspace.config,
    JSON.stringify({ identities, webhooks: [], reviewers: {}, ...extra }, null, 2),
  );
  return workspace;
}

/** Start `signoff serve` as a child process and connect a real MCP client to it. */
export async function connect(
  workspace: Workspace,
  id: string,
  extraEnv: Record<string, string> = {},
): Promise<Client> {
  const client = new Client({ name: `client-${id}`, version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [CLI, 'serve'],
      env: { ...getDefaultEnvironment(), ...workspace.env(id, extraEnv) },
      stderr: 'ignore',
    }),
  );
  return client;
}

export type CallResult<T = Record<string, unknown>> =
  | { ok: true; data: T }
  | { ok: false; code: string; message: string; error: Record<string, unknown> };

/** Call a tool and unwrap the JSON signoff puts in the text content. */
export async function call<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<CallResult<T>> {
  const result = await client.callTool({ name, arguments: args });
  const first = (result.content as Array<{ type: string; text?: string }>)[0];
  const text = first?.text ?? '';
  if (result.isError) {
    let error: Record<string, unknown>;
    try {
      error = (JSON.parse(text) as { error: Record<string, unknown> }).error;
    } catch {
      // Input that fails the tool's schema is refused by the SDK before it reaches the desk.
      error = { code: 'SCHEMA', message: text };
    }
    return { ok: false, code: String(error.code), message: String(error.message), error };
  }
  return { ok: true, data: JSON.parse(text) as T };
}
