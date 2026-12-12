import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createReceiver, type ReceivedEvent } from '../examples/webhook-receiver.js';
import { type Db, openDb } from '../src/db.js';
import { Desk } from '../src/desk.js';
import {
  backoffMs,
  deliverDue,
  EVENT_ID_HEADER,
  SIGNATURE_HEADER,
  signatureHeader,
  verifySignature,
} from '../src/webhooks.js';
import { ada, admin, outcome, quill, scout } from './helpers.js';

const URL_A = 'https://hooks.example.test/signoff';
const SECRET = 'whsec_test_0123456789';
const endpoints = [{ url: URL_A, secret: SECRET }];

interface Sent {
  url: string;
  body: string;
  headers: Record<string, string>;
}

/** A fake receiver: answers with the queued statuses, then 200. */
function fakeFetch(statuses: Array<number | 'network'> = []) {
  const sent: Sent[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({
      url: String(url),
      body: String(init?.body),
      headers: init?.headers as Record<string, string>,
    });
    const next = statuses.shift() ?? 200;
    if (next === 'network') throw new Error('connection refused');
    return new Response(null, { status: next });
  }) as typeof fetch;
  return { sent, impl };
}

function deskWithHook(
  db: Db = openDb(':memory:'),
  clock = { ms: Date.parse('2026-03-01T10:00:00Z') },
) {
  const desk = new Desk(db, { webhookUrls: [URL_A], now: () => new Date(clock.ms) });
  desk.createDocument(admin, {
    document_id: 'handbook',
    title: 'Handbook',
    content: 'Line one.\n',
  });
  return { db, desk, clock };
}

const propose = (desk: Desk, who = scout, content = 'changed') =>
  desk.proposeChange(who, { document_id: 'handbook', base_version: 1, content, note: '' });

describe('signature', () => {
  const body = '{"id":"evt_1","type":"proposal.created"}';
  const nowMs = Date.parse('2026-03-01T10:00:00Z');
  const header = signatureHeader(SECRET, body, nowMs);

  it('verifies an untouched request', () => {
    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(verifySignature({ secret: SECRET, header, body, nowMs })).toEqual({ ok: true });
  });

  it('rejects a changed body, a changed timestamp, a wrong secret and a broken header', () => {
    const bad = (input: Partial<Parameters<typeof verifySignature>[0]>) =>
      verifySignature({ secret: SECRET, header, body, nowMs, ...input });
    expect(bad({ body: body.replace('created', 'approved') })).toMatchObject({
      ok: false,
      reason: 'signature does not match',
    });
    expect(bad({ header: header.replace(/t=\d+/, `t=${nowMs / 1000 + 1}`) })).toMatchObject({
      ok: false,
    });
    expect(bad({ secret: 'another-secret' })).toMatchObject({ ok: false });
    for (const broken of [undefined, '', 'v1=abc', 't=1,v1=zz']) {
      expect(bad({ header: broken })).toMatchObject({
        ok: false,
        reason: 'missing or malformed signature header',
      });
    }
  });

  it('rejects a valid signature that is older than the tolerance (replay)', () => {
    const sixMinutes = 6 * 60 * 1000;
    expect(verifySignature({ secret: SECRET, header, body, nowMs: nowMs + sixMinutes })).toEqual({
      ok: false,
      reason: 'timestamp too old',
    });
    expect(
      verifySignature({
        secret: SECRET,
        header,
        body,
        nowMs: nowMs + sixMinutes,
        toleranceSeconds: 600,
      }),
    ).toEqual({ ok: true });
  });
});

describe('outbox', () => {
  it('queues one event per state change, in the same transaction, and none for a refusal', () => {
    const { db, desk } = deskWithHook();
    const first = propose(desk, scout, 'first');
    const second = propose(desk, quill, 'second');
    desk.reviewProposal(ada, { proposal_id: first.id, decision: 'approve' });
    outcome(() => desk.reviewProposal(ada, { proposal_id: second.id, decision: 'approve' }));
    const third = desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 2,
      content: 'third',
      note: '',
    });
    desk.reviewProposal(ada, { proposal_id: third.id, decision: 'reject' });
    // Refused calls: no event.
    outcome(() => propose(desk, scout, 'stale base'));
    outcome(() => desk.reviewProposal(scout, { proposal_id: third.id, decision: 'approve' }));

    const types = db
      .prepare('SELECT type FROM events ORDER BY rowid')
      .all()
      .map((row) => row.type);
    expect(types).toEqual([
      'proposal.created',
      'proposal.created',
      'proposal.approved',
      'proposal.conflict',
      'proposal.created',
      'proposal.rejected',
    ]);
    const queued = db
      .prepare("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'pending'")
      .get();
    expect(queued).toEqual({ n: 6 });
  });

  it('loses no event when the process stops between commit and delivery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signoff-outbox-'));
    try {
      const path = join(dir, 'signoff.db');
      // Process one: commits a change and dies before sending anything.
      const first = openDb(path);
      const { desk } = deskWithHook(first);
      const proposal = propose(desk);
      first.close();

      // Process two: starts later, finds the event in the outbox and sends it.
      const second = openDb(path);
      const { sent, impl } = fakeFetch();
      expect(await deliverDue(second, endpoints, { fetch: impl })).toEqual({
        delivered: 1,
        retried: 0,
        failed: 0,
      });
      expect(JSON.parse(sent[0]?.body ?? '')).toMatchObject({
        type: 'proposal.created',
        data: { proposal_id: proposal.id, document_id: 'handbook', author: 'scout' },
      });
      // Nothing is sent twice once it is marked delivered.
      expect(await deliverDue(second, endpoints, { fetch: impl })).toEqual({
        delivered: 0,
        retried: 0,
        failed: 0,
      });
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('delivery', () => {
  it('signs each request so the receiver helper accepts it', async () => {
    const { db, desk, clock } = deskWithHook();
    propose(desk);
    const { sent, impl } = fakeFetch();
    await deliverDue(db, endpoints, { fetch: impl, now: () => clock.ms });
    const request = sent[0];
    if (!request) throw new Error('nothing sent');
    expect(request.url).toBe(URL_A);
    expect(
      verifySignature({
        secret: SECRET,
        header: request.headers[SIGNATURE_HEADER],
        body: request.body,
        nowMs: clock.ms,
      }),
    ).toEqual({ ok: true });
    expect(request.headers[EVENT_ID_HEADER]).toBe(JSON.parse(request.body).id);
  });

  it('retries a failing receiver with growing waits, and the retry carries the same event id', async () => {
    const { db, desk, clock } = deskWithHook();
    propose(desk);
    const { sent, impl } = fakeFetch([500, 'network', 503]);
    const options = { fetch: impl, now: () => clock.ms, baseBackoffMs: 1000, maxAttempts: 6 };
    const waits: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      expect(await deliverDue(db, endpoints, options)).toEqual({
        delivered: 0,
        retried: 1,
        failed: 0,
      });
      // Not due yet: asking again right away sends nothing.
      expect(await deliverDue(db, endpoints, options)).toEqual({
        delivered: 0,
        retried: 0,
        failed: 0,
      });
      const row = db.prepare('SELECT next_attempt_at, last_error FROM deliveries').get() as {
        next_attempt_at: number;
      };
      waits.push(row.next_attempt_at - clock.ms);
      clock.ms = row.next_attempt_at;
    }
    expect(waits).toEqual([1000, 2000, 4000]);
    expect(await deliverDue(db, endpoints, options)).toEqual({
      delivered: 1,
      retried: 0,
      failed: 0,
    });
    expect(db.prepare('SELECT status, attempts FROM deliveries').get()).toEqual({
      status: 'delivered',
      attempts: 4,
    });

    // Four requests for one event: same id header, same body. A receiver can dedupe on it.
    expect(sent).toHaveLength(4);
    expect(new Set(sent.map((request) => request.headers[EVENT_ID_HEADER])).size).toBe(1);
    expect(new Set(sent.map((request) => request.body)).size).toBe(1);
  });

  it('gives up after the configured number of tries and marks the delivery failed', async () => {
    const { db, desk, clock } = deskWithHook();
    propose(desk);
    const { sent, impl } = fakeFetch([500, 500, 500, 500, 500]);
    const options = { fetch: impl, now: () => clock.ms, maxAttempts: 3 };
    for (let round = 0; round < 5; round += 1) {
      await deliverDue(db, endpoints, options);
      clock.ms += 120_000;
    }
    expect(sent).toHaveLength(3);
    expect(db.prepare('SELECT status, attempts, last_error FROM deliveries').get()).toEqual({
      status: 'failed',
      attempts: 3,
      last_error: 'HTTP 500',
    });
  });

  it('caps the wait', () => {
    expect([1, 2, 3, 10].map((attempt) => backoffMs(attempt, 1000, 60_000))).toEqual([
      1000, 2000, 4000, 60_000,
    ]);
  });

  it('a delivery held by a worker that died is picked up after the lease runs out', async () => {
    const { db, desk, clock } = deskWithHook();
    propose(desk);
    // Worker one takes the delivery and never comes back.
    const hang = (() => new Promise<Response>(() => {})) as typeof fetch;
    void deliverDue(db, endpoints, { fetch: hang, now: () => clock.ms, leaseMs: 30_000 });
    await new Promise((done) => setImmediate(done));

    const { sent, impl } = fakeFetch();
    const options = { fetch: impl, now: () => clock.ms, leaseMs: 30_000 };
    expect((await deliverDue(db, endpoints, options)).delivered).toBe(0);
    clock.ms += 30_001;
    expect((await deliverDue(db, endpoints, options)).delivered).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it('works over real HTTP against the example receiver, which drops duplicates', async () => {
    const got: ReceivedEvent[] = [];
    const receiver = createReceiver(SECRET, (event) => got.push(event));
    await new Promise<void>((done) => receiver.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
    try {
      const db = openDb(':memory:');
      const desk = new Desk(db, { webhookUrls: [url] });
      desk.createDocument(admin, {
        document_id: 'handbook',
        title: 'Handbook',
        content: 'Line one.\n',
      });
      const proposal = propose(desk);
      desk.reviewProposal(ada, { proposal_id: proposal.id, decision: 'approve' });

      expect(await deliverDue(db, [{ url, secret: SECRET }])).toEqual({
        delivered: 2,
        retried: 0,
        failed: 0,
      });
      expect(got.map((event) => event.type)).toEqual(['proposal.created', 'proposal.approved']);
      expect(got[1]?.data).toMatchObject({
        proposal_id: proposal.id,
        published_version: 2,
        reviewer: 'ada',
      });

      // Send everything again, as if the 2xx had been lost: the receiver handles nothing twice.
      db.exec("UPDATE deliveries SET status = 'pending'");
      expect((await deliverDue(db, [{ url, secret: SECRET }])).delivered).toBe(2);
      expect(got).toHaveLength(2);

      // A sender with the wrong secret is turned away and, after its tries, marked failed.
      db.exec("UPDATE deliveries SET status = 'pending', attempts = 0");
      const wrong = await deliverDue(db, [{ url, secret: 'not-the-secret' }], { maxAttempts: 1 });
      expect(wrong).toEqual({ delivered: 0, retried: 0, failed: 2 });
      expect(db.prepare('SELECT DISTINCT last_error FROM deliveries').all()).toEqual([
        { last_error: 'HTTP 401' },
      ]);
    } finally {
      receiver.close();
    }
  });
});
