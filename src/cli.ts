#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { openDb } from './db.js';
import { Desk } from './desk.js';
import { createMcpHttpServer } from './http.js';
import { type Config, identityForToken, loadConfig } from './identity.js';
import { allHold, checkInvariants } from './invariants.js';
import { buildMcpServer } from './mcp.js';
import { OidcClient } from './oidc.js';
import { createReviewServer, type ReviewAuth } from './web.js';
import { type DeliveryOptions, deliverDue, startDispatcher } from './webhooks.js';

const USAGE = `signoff: AI agents propose document changes, a person signs off.

Usage:
  signoff init                  Create signoff.db and signoff.config.json with sample data
  signoff serve                 Run the MCP server on stdio (what an MCP client starts)
  signoff serve --http <port>   Run the MCP server on Streamable HTTP, 127.0.0.1 only
  signoff review [--port 4700]  Open the human review screen on 127.0.0.1
  signoff deliver [--once]      Send queued webhook events
  signoff check                 Check the stored data against the rules

Environment:
  SIGNOFF_DB      Path to the database        (default ./signoff.db)
  SIGNOFF_CONFIG  Path to the config file     (default ./signoff.config.json)
  SIGNOFF_TOKEN   Token of the calling identity, from the config file
  SIGNOFF_OIDC_ISSUER, SIGNOFF_OIDC_CLIENT_ID, SIGNOFF_OIDC_CLIENT_SECRET,
  SIGNOFF_OIDC_REDIRECT_URI     Turn on sign-in for the review screen (docs/sign-in.md)
`;

const env = process.env;
const dbPath = () => resolve(env.SIGNOFF_DB ?? 'signoff.db');
const configPath = () => resolve(env.SIGNOFF_CONFIG ?? 'signoff.config.json');

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function deliveryOptions(): DeliveryOptions {
  return {
    baseBackoffMs: env.SIGNOFF_WEBHOOK_BACKOFF_MS
      ? Number(env.SIGNOFF_WEBHOOK_BACKOFF_MS)
      : undefined,
    maxAttempts: env.SIGNOFF_WEBHOOK_MAX_ATTEMPTS
      ? Number(env.SIGNOFF_WEBHOOK_MAX_ATTEMPTS)
      : undefined,
  };
}

function openDesk(config: Config) {
  const db = openDb(dbPath());
  const dispatcher = startDispatcher(db, config.webhooks, deliveryOptions());
  const desk = new Desk(db, {
    webhookUrls: config.webhooks.map((hook) => hook.url),
    onEvent: dispatcher.wake,
  });
  return { db, desk, dispatcher };
}

const HANDBOOK = `# Team handbook

## Support hours
We answer support requests on weekdays from 9:00 to 17:00.

## Releases
We release on Tuesdays. A release needs one reviewer.

## Incidents
Whoever notices an incident opens a channel and writes down what they see.
`;

const FAQ = `# Customer FAQ

## How do I reset my password?
Use the "Forgot password" link on the sign-in page.

## Can I export my data?
Yes. Go to Settings, then Export, and choose CSV.
`;

function init(): void {
  if (existsSync(configPath()) || existsSync(dbPath())) {
    throw new Error(
      `${configPath()} or ${dbPath()} already exists. Remove them first, or point SIGNOFF_DB and SIGNOFF_CONFIG somewhere else.`,
    );
  }
  const secret = () => randomBytes(24).toString('base64url');
  const config: Config = {
    identities: [
      { id: 'admin', role: 'admin', token: secret() },
      { id: 'editor', role: 'editor', token: secret() },
      { id: 'drafting-agent', role: 'agent', token: secret() },
      { id: 'second-agent', role: 'agent', token: secret() },
      { id: 'viewer', role: 'viewer', token: secret() },
    ],
    webhooks: [],
    reviewers: {},
  };
  writeFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  const desk = new Desk(openDb(dbPath()));
  const admin = { id: 'admin', role: 'admin' } as const;
  desk.createDocument(admin, {
    document_id: 'handbook',
    title: 'Team handbook',
    content: HANDBOOK,
  });
  desk.createDocument(admin, { document_id: 'faq', title: 'Customer FAQ', content: FAQ });
  console.log(`Created ${dbPath()} with two sample documents.`);
  console.log(`Created ${configPath()} with five identities. Their tokens are in that file.`);
}

async function serve(args: string[]): Promise<void> {
  const config = loadConfig(configPath());
  const port = flag(args, '--http');
  if (port !== undefined) {
    const { desk } = openDesk(config);
    createMcpHttpServer(desk, config).listen(Number(port), '127.0.0.1', () => {
      console.error(`signoff: MCP over HTTP on http://127.0.0.1:${port}/mcp`);
    });
    return;
  }
  const who = identityForToken(config, env.SIGNOFF_TOKEN);
  const { desk, dispatcher } = openDesk(config);
  const transport = new StdioServerTransport();
  // stdout belongs to the protocol, so anything for a person goes to stderr.
  console.error(`signoff: serving ${dbPath()} as ${who.id} (${who.role})`);
  transport.onclose = () => {
    void dispatcher.stop().then(() => process.exit(0));
  };
  await buildMcpServer(desk, who).connect(transport);
}

async function review(args: string[]): Promise<void> {
  const config = loadConfig(configPath());
  const port = Number(flag(args, '--port') ?? 4700);
  const { desk } = openDesk(config);
  let auth: ReviewAuth;
  if (env.SIGNOFF_OIDC_ISSUER) {
    if (!env.SIGNOFF_OIDC_CLIENT_ID) throw new Error('SIGNOFF_OIDC_CLIENT_ID is not set.');
    const redirectUri = env.SIGNOFF_OIDC_REDIRECT_URI ?? `http://localhost:${port}/auth/callback`;
    const client = await OidcClient.discover({
      issuer: env.SIGNOFF_OIDC_ISSUER,
      clientId: env.SIGNOFF_OIDC_CLIENT_ID,
      clientSecret: env.SIGNOFF_OIDC_CLIENT_SECRET,
      redirectUri,
    });
    const reviewers = Object.fromEntries(
      Object.entries(config.reviewers).map(([email, role]) => [email.toLowerCase(), role]),
    );
    auth = { mode: 'oidc', client, reviewers, secureCookies: redirectUri.startsWith('https:') };
    console.log(`Sign-in is on (${env.SIGNOFF_OIDC_ISSUER}).`);
  } else {
    auth = { mode: 'token', identity: identityForToken(config, env.SIGNOFF_TOKEN) };
    console.log(`Reviewing as ${auth.identity.id} (${auth.identity.role}).`);
  }
  createReviewServer(desk, auth).listen(port, '127.0.0.1', () => {
    console.log(`Review screen: http://localhost:${port}`);
  });
}

async function deliver(args: string[]): Promise<void> {
  const config = loadConfig(configPath());
  const db = openDb(dbPath());
  if (args.includes('--once')) {
    console.log(JSON.stringify(await deliverDue(db, config.webhooks, deliveryOptions())));
    return;
  }
  startDispatcher(db, config.webhooks, deliveryOptions());
  console.log(
    `Delivering webhook events to ${config.webhooks.length} endpoint(s). Ctrl-C to stop.`,
  );
  setInterval(() => {}, 60_000);
}

function check(): void {
  const results = checkInvariants(openDb(dbPath()));
  for (const result of results) {
    const mark = result.violations.length === 0 ? 'ok  ' : 'FAIL';
    console.log(`${mark} ${result.name} (${result.checked} checked)`);
    for (const violation of result.violations.slice(0, 20)) console.log(`       ${violation}`);
  }
  if (!allHold(results)) process.exitCode = 1;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'init') init();
  else if (command === 'serve') await serve(args);
  else if (command === 'review') await review(args);
  else if (command === 'deliver') await deliver(args);
  else if (command === 'check') check();
  else {
    console.log(USAGE);
    if (command && command !== 'help' && command !== '--help') process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`signoff: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
