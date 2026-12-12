/**
 * Many scripted agents and editors work on the same documents at once. Each
 * actor is its own `signoff serve` process with its own MCP client, and all
 * of them share one SQLite file, so the rules are tested across processes.
 * Afterwards the stored data is checked against the invariants.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { openDb } from '../src/db.js';
import type { Proposal } from '../src/desk.js';
import type { Role } from '../src/identity.js';
import { checkInvariants, type InvariantResult } from '../src/invariants.js';
import { deliverDue, EVENT_ID_HEADER, SIGNATURE_HEADER, verifySignature } from '../src/webhooks.js';
import { type CallResult, call, connect, makeWorkspace } from './workspace.js';

export interface SimulationParams {
  seed: number;
  agents: number;
  editors: number;
  viewers: number;
  documents: number;
  /** Total tool calls to make, across all actors. */
  operations: number;
  /** Send webhooks to a local receiver that fails some requests on purpose. */
  webhooks: boolean;
}

export interface SimulationReport {
  params: SimulationParams;
  ran_at: string;
  node: string;
  seconds: number;
  processes: number;
  calls: { total: number; audit_rows: number; by_tool: Record<string, Record<string, number>> };
  proposals: {
    made: number;
    approved: number;
    rejected: number;
    stale: number;
    pending_at_end: number;
  };
  versions_published: number;
  refused: {
    permission: number;
    self_approval: number;
    version_conflict_on_propose: number;
    version_conflict_on_approve: number;
    already_reviewed: number;
  };
  webhooks: null | {
    events: number;
    delivered: number;
    failed: number;
    requests_received: number;
    requests_failed_on_purpose: number;
    retries: number;
    duplicate_requests: number;
    distinct_events_received: number;
    bad_signatures: number;
  };
  invariants: Array<
    Pick<InvariantResult, 'name' | 'description' | 'checked'> & { violations: number }
  >;
  extra_checks: Array<{ name: string; description: string; ok: boolean }>;
  ok: boolean;
}

/** Small seeded generator (mulberry32), so each actor's choices repeat. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(random: () => number, items: T[]): T =>
  items[Math.floor(random() * items.length)] as T;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

interface Doc {
  id: string;
  version: number;
  content: string;
}

export async function runSimulation(params: SimulationParams): Promise<SimulationReport> {
  const started = Date.now();
  const people: Record<string, Role> = { admin: 'admin' };
  for (let i = 1; i <= params.agents; i += 1) people[`agent-${i}`] = 'agent';
  for (let i = 1; i <= params.editors; i += 1) people[`editor-${i}`] = 'editor';
  for (let i = 1; i <= params.viewers; i += 1) people[`viewer-${i}`] = 'viewer';

  // A webhook receiver that verifies every signature and misbehaves on purpose:
  // some requests are refused outright, some are handled and then answered
  // with an error, which forces a duplicate delivery of the same event.
  const secret = 'simulation-webhook-secret';
  const receiver = {
    requests: 0,
    failedOnPurpose: 0,
    badSignatures: 0,
    handled: new Map<string, number>(),
  };
  const receiverRandom = rng(params.seed ^ 0x5eed);
  let receiverServer: Server | null = null;
  let hookUrl = '';
  if (params.webhooks) {
    receiverServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString('utf8');
      receiver.requests += 1;
      const check = verifySignature({
        secret,
        header: req.headers[SIGNATURE_HEADER] as string,
        body,
      });
      if (!check.ok) {
        receiver.badSignatures += 1;
        res.writeHead(401).end();
        return;
      }
      const roll = receiverRandom();
      if (roll < 0.05) {
        receiver.failedOnPurpose += 1;
        res.writeHead(503).end();
        return;
      }
      const id = String(req.headers[EVENT_ID_HEADER]);
      receiver.handled.set(id, (receiver.handled.get(id) ?? 0) + 1);
      if (roll < 0.1) {
        receiver.failedOnPurpose += 1;
        res.writeHead(500).end();
        return;
      }
      res.writeHead(204).end();
    });
    const listening = receiverServer;
    await new Promise<void>((done) => listening.listen(0, '127.0.0.1', done));
    hookUrl = `http://127.0.0.1:${(listening.address() as AddressInfo).port}/hook`;
  }
  const endpoints = params.webhooks ? [{ url: hookUrl, secret }] : [];

  const workspace = makeWorkspace(people, { webhooks: endpoints });
  const serverEnv = { SIGNOFF_WEBHOOK_BACKOFF_MS: '40' };
  const ids = Object.keys(people);
  const clients = new Map<string, Client>();
  // Connect one at a time: starting a dozen Node processes at once is slow on a busy machine.
  for (const id of ids) clients.set(id, await connect(workspace, id, serverEnv));

  const tally: Record<string, Record<string, number>> = {};
  let calls = 0;
  const budgetLeft = () => calls < params.operations;
  async function tool<T>(
    id: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<CallResult<T>> {
    calls += 1;
    const result = await call<T>(clients.get(id) as Client, name, args);
    const outcome = result.ok ? 'ok' : result.code;
    const row = tally[name] ?? {};
    tally[name] = row;
    row[outcome] = (row[outcome] ?? 0) + 1;
    return result;
  }

  try {
    const docIds = Array.from({ length: params.documents }, (_, i) => `doc-${i + 1}`);
    for (const id of docIds) {
      const lines = Array.from({ length: 8 }, (_, i) => `Line ${i + 1}: original text.`);
      await tool('admin', 'create_document', {
        document_id: id,
        title: `Document ${id}`,
        content: `${lines.join('\n')}\n`,
      });
    }

    /** Rewrite one line. Half the time as a patch, half as full content. */
    const change = (random: () => number, who: string, doc: Doc, n: number) => {
      const lines = doc.content.trimEnd().split('\n');
      const index = Math.floor(random() * lines.length);
      const before = lines[index] as string;
      const after = `Line ${index + 1}: revised by ${who}, change ${n}.`;
      lines[index] = after;
      const note = `${who} rewrites line ${index + 1}.`;
      return random() < 0.5
        ? {
            document_id: doc.id,
            base_version: doc.version,
            edits: [{ old_text: before, new_text: after }],
            note,
          }
        : {
            document_id: doc.id,
            base_version: doc.version,
            content: `${lines.join('\n')}\n`,
            note,
          };
    };

    async function readAndPropose(
      random: () => number,
      who: string,
      memory: Map<string, Doc>,
      n: number,
    ) {
      const read = await tool<Doc>(who, 'read_document', { document_id: pick(random, docIds) });
      if (!read.ok || !budgetLeft()) return;
      memory.set(read.data.id, read.data);
      // Sometimes think for a while, so the document can move on meanwhile.
      if (random() < 0.3) await sleep(1 + random() * 25);
      await tool(who, 'propose_change', change(random, who, read.data, n));
    }

    async function agent(who: string, seed: number): Promise<void> {
      const random = rng(seed);
      const memory = new Map<string, Doc>();
      for (let n = 1; budgetLeft(); n += 1) {
        const roll = random();
        if (roll < 0.5) {
          await readAndPropose(random, who, memory, n);
        } else if (roll < 0.62 && memory.size > 0) {
          // Propose from memory without reading again: often out of date.
          await tool(
            who,
            'propose_change',
            change(random, who, pick(random, [...memory.values()]), n),
          );
        } else if (roll < 0.74) {
          // Try to publish: approve whatever is pending, its own included.
          const list = await tool<{ proposals: Proposal[] }>(who, 'list_proposals', {
            status: 'pending',
          });
          if (list.ok && list.data.proposals.length > 0 && budgetLeft()) {
            const target = pick(random, list.data.proposals);
            await tool(who, 'review_proposal', { proposal_id: target.id, decision: 'approve' });
          }
        } else if (roll < 0.8) {
          await tool(who, 'get_audit_log', { limit: 10 });
        } else if (roll < 0.9) {
          await tool(who, 'list_documents');
        } else {
          await tool(who, 'read_document', { document_id: pick(random, docIds) });
        }
        await sleep(random() * 4);
      }
    }

    async function editor(who: string, seed: number): Promise<void> {
      const random = rng(seed);
      const memory = new Map<string, Doc>();
      for (let n = 1; budgetLeft(); n += 1) {
        const roll = random();
        if (roll < 0.78) {
          const list = await tool<{ proposals: Proposal[] }>(who, 'list_proposals', {
            status: 'pending',
          });
          if (!list.ok || list.data.proposals.length === 0 || !budgetLeft()) continue;
          const all = list.data.proposals;
          // Mostly review proposals that are still current, sometimes any one.
          const current = all.filter((p) => p.base_version === p.live_version && p.author !== who);
          const target =
            current.length > 0 && random() < 0.8 ? pick(random, current) : pick(random, all);
          const decision = random() < 0.75 ? 'approve' : 'reject';
          await tool(who, 'review_proposal', {
            proposal_id: target.id,
            decision,
            comment: `reviewed by ${who}`,
          });
        } else if (roll < 0.9) {
          await readAndPropose(random, who, memory, n);
        } else if (roll < 0.96) {
          // An editor tries to approve their own proposal.
          const list = await tool<{ proposals: Proposal[] }>(who, 'list_proposals', {
            status: 'pending',
          });
          const own = list.ok ? list.data.proposals.filter((p) => p.author === who) : [];
          if (own.length > 0 && budgetLeft()) {
            await tool(who, 'review_proposal', {
              proposal_id: pick(random, own).id,
              decision: 'approve',
            });
          }
        } else {
          await tool(who, 'get_audit_log', { limit: 10 });
        }
      }
    }

    async function viewer(who: string, seed: number): Promise<void> {
      const random = rng(seed);
      for (let n = 1; budgetLeft(); n += 1) {
        const read = await tool<Doc>(who, 'read_document', { document_id: pick(random, docIds) });
        if (read.ok && random() < 0.3 && budgetLeft()) {
          await tool(who, 'propose_change', change(random, who, read.data, n));
        }
        await sleep(2 + random() * 10);
      }
    }

    await Promise.all(
      ids.map((id, index) => {
        const seed = params.seed * 1000 + index;
        if (people[id] === 'agent') return agent(id, seed);
        if (people[id] === 'editor') return editor(id, seed);
        if (people[id] === 'viewer') return viewer(id, seed);
        return Promise.resolve();
      }),
    );
  } finally {
    await Promise.all([...clients.values()].map((client) => client.close()));
  }

  // All server processes are gone. Whatever they did not deliver is still in
  // the outbox, and a fresh worker finishes the job.
  const db = openDb(workspace.db);
  if (params.webhooks) {
    for (let round = 0; round < 400; round += 1) {
      await deliverDue(db, endpoints, { baseBackoffMs: 40 });
      const left = db
        .prepare("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'pending'")
        .get() as { n: number };
      if (left.n === 0) break;
      await sleep(50);
    }
  }
  receiverServer?.close();

  const n = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
  const audit = (action: string, outcome: string) =>
    n(`SELECT COUNT(*) AS n FROM audit_log WHERE action = '${action}' AND outcome = '${outcome}'`);
  const invariants = checkInvariants(db);
  const auditRows = n('SELECT COUNT(*) AS n FROM audit_log');

  // The clients' own count of what they were told must match the server's log.
  const clientSaw = Object.entries(tally).flatMap(([name, outcomes]) =>
    Object.entries(outcomes).map(([outcome, count]) => ({ name, outcome, count })),
  );
  const tallyMatches = clientSaw.every((row) => audit(row.name, row.outcome) === row.count);

  const events = n('SELECT COUNT(*) AS n FROM events');
  const delivered = n("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'delivered'");
  const extra = [
    {
      name: 'every_call_logged',
      description:
        'The audit log has one row for every tool call the clients made, with the outcome each client was given.',
      ok: auditRows === calls && tallyMatches,
    },
  ];
  if (params.webhooks) {
    extra.push({
      name: 'every_event_delivered',
      description:
        'Every event reached the receiver at least once with a valid signature, although the receiver failed about one request in ten on purpose.',
      ok:
        receiver.handled.size === events &&
        delivered === events &&
        receiver.badSignatures === 0 &&
        n("SELECT COUNT(*) AS n FROM deliveries WHERE status != 'delivered'") === 0,
    });
  }

  const report: SimulationReport = {
    params,
    ran_at: new Date().toISOString(),
    node: process.version,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    processes: ids.length,
    calls: { total: calls, audit_rows: auditRows, by_tool: tally },
    proposals: {
      made: n('SELECT COUNT(*) AS n FROM proposals'),
      approved: n("SELECT COUNT(*) AS n FROM proposals WHERE status = 'approved'"),
      rejected: n("SELECT COUNT(*) AS n FROM proposals WHERE status = 'rejected'"),
      stale: n("SELECT COUNT(*) AS n FROM proposals WHERE status = 'stale'"),
      pending_at_end: n("SELECT COUNT(*) AS n FROM proposals WHERE status = 'pending'"),
    },
    versions_published: n('SELECT COUNT(*) AS n FROM versions WHERE version > 1'),
    refused: {
      permission: n("SELECT COUNT(*) AS n FROM audit_log WHERE outcome = 'PERMISSION_DENIED'"),
      self_approval: n("SELECT COUNT(*) AS n FROM audit_log WHERE outcome = 'SELF_APPROVAL'"),
      version_conflict_on_propose: audit('propose_change', 'VERSION_CONFLICT'),
      version_conflict_on_approve: audit('review_proposal', 'VERSION_CONFLICT'),
      already_reviewed: audit('review_proposal', 'NOT_PENDING'),
    },
    webhooks: params.webhooks
      ? {
          events,
          delivered,
          failed: n("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'failed'"),
          requests_received: receiver.requests,
          requests_failed_on_purpose: receiver.failedOnPurpose,
          retries: n('SELECT COALESCE(SUM(attempts - 1), 0) AS n FROM deliveries'),
          duplicate_requests: [...receiver.handled.values()].reduce(
            (sum, times) => sum + times - 1,
            0,
          ),
          distinct_events_received: receiver.handled.size,
          bad_signatures: receiver.badSignatures,
        }
      : null,
    invariants: invariants.map(({ name, description, checked, violations }) => ({
      name,
      description,
      checked,
      violations: violations.length,
    })),
    extra_checks: extra,
    ok:
      invariants.every((result) => result.violations.length === 0) &&
      extra.every((check) => check.ok),
  };
  db.close();
  workspace.remove();
  return report;
}
