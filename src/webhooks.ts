import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Db } from './db.js';

/**
 * Outgoing webhooks. The desk writes each event and its delivery rows in the
 * same transaction as the change (the outbox). This file sends what is due.
 * Delivery is at least once: a receiver may see an event twice and should
 * ignore an event id it has already handled.
 */

export const SIGNATURE_HEADER = 'x-signoff-signature';
export const EVENT_ID_HEADER = 'x-signoff-event-id';
export const EVENT_TYPE_HEADER = 'x-signoff-event';

export interface Endpoint {
  url: string;
  secret: string;
}

/** HMAC-SHA256 over "<unix seconds>.<raw body>", as lower-case hex. */
export function sign(secret: string, timestamp: number, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export function signatureHeader(secret: string, body: string, nowMs: number): string {
  const timestamp = Math.floor(nowMs / 1000);
  return `t=${timestamp},v1=${sign(secret, timestamp, body)}`;
}

export type Verification = { ok: true } | { ok: false; reason: string };

/**
 * For receivers. Pass the raw request body exactly as it arrived, before any
 * JSON parsing. Rejects a wrong signature and a timestamp outside the
 * tolerance, which stops an old captured request from being replayed.
 */
export function verifySignature(input: {
  secret: string;
  header: string | undefined | null;
  body: string;
  toleranceSeconds?: number;
  nowMs?: number;
}): Verification {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(input.header ?? '');
  if (!match) return { ok: false, reason: 'missing or malformed signature header' };
  const timestamp = Number(match[1]);
  const expected = Buffer.from(sign(input.secret, timestamp, input.body), 'hex');
  const given = Buffer.from(String(match[2]), 'hex');
  // Constant-time compare, so the response time does not leak how many
  // leading bytes of a guessed signature were right.
  if (!timingSafeEqual(expected, given)) return { ok: false, reason: 'signature does not match' };
  const age = Math.abs((input.nowMs ?? Date.now()) / 1000 - timestamp);
  if (age > (input.toleranceSeconds ?? 300)) return { ok: false, reason: 'timestamp too old' };
  return { ok: true };
}

export interface DeliveryOptions {
  fetch?: typeof fetch;
  now?: () => number;
  /** Give up and mark the delivery failed after this many tries. */
  maxAttempts?: number;
  /** Wait before try n+1 is baseBackoffMs * 2^(n-1), capped at maxBackoffMs. */
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** How long one worker holds a delivery before another may take it. */
  leaseMs?: number;
  timeoutMs?: number;
}

export interface DeliveryStats {
  delivered: number;
  retried: number;
  failed: number;
}

interface DueRow {
  id: number;
  event_id: string;
  url: string;
  attempts: number;
  type: string;
  payload: string;
}

export function backoffMs(attempts: number, base: number, cap: number): number {
  return Math.min(base * 2 ** (attempts - 1), cap);
}

/** Take one due delivery and hold it, so two workers do not send it together. */
function claim(db: Db, now: number, leaseMs: number): DueRow | undefined {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db
      .prepare(
        `SELECT d.id, d.event_id, d.url, d.attempts, e.type, e.payload
         FROM deliveries d JOIN events e ON e.id = d.event_id
         WHERE d.status = 'pending' AND d.next_attempt_at <= ? AND d.lease_until <= ?
         ORDER BY d.id LIMIT 1`,
      )
      .get(now, now) as DueRow | undefined;
    if (row) {
      db.prepare('UPDATE deliveries SET lease_until = ? WHERE id = ?').run(now + leaseMs, row.id);
    }
    db.exec('COMMIT');
    return row;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Send every delivery that is due right now. Safe to run from several processes. */
export async function deliverDue(
  db: Db,
  endpoints: Endpoint[],
  options: DeliveryOptions = {},
): Promise<DeliveryStats> {
  const send = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const maxAttempts = options.maxAttempts ?? 6;
  const base = options.baseBackoffMs ?? 1000;
  const cap = options.maxBackoffMs ?? 60_000;
  const stats: DeliveryStats = { delivered: 0, retried: 0, failed: 0 };

  for (;;) {
    const row = claim(db, now(), options.leaseMs ?? 30_000);
    if (!row) return stats;

    let problem: string | null = null;
    const endpoint = endpoints.find((candidate) => candidate.url === row.url);
    if (!endpoint) {
      problem = 'no secret configured for this URL';
    } else {
      try {
        const response = await send(row.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [SIGNATURE_HEADER]: signatureHeader(endpoint.secret, row.payload, now()),
            [EVENT_ID_HEADER]: row.event_id,
            [EVENT_TYPE_HEADER]: row.type,
          },
          body: row.payload,
          signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
        });
        if (!response.ok) problem = `HTTP ${response.status}`;
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error);
      }
    }

    const attempts = row.attempts + 1;
    if (problem === null) {
      db.prepare(
        "UPDATE deliveries SET status = 'delivered', attempts = ?, lease_until = 0, last_error = NULL, delivered_at = ? WHERE id = ?",
      ).run(attempts, new Date(now()).toISOString(), row.id);
      stats.delivered += 1;
    } else if (attempts >= maxAttempts || !endpoint) {
      db.prepare(
        "UPDATE deliveries SET status = 'failed', attempts = ?, lease_until = 0, last_error = ? WHERE id = ?",
      ).run(attempts, problem, row.id);
      stats.failed += 1;
    } else {
      db.prepare(
        'UPDATE deliveries SET attempts = ?, lease_until = 0, last_error = ?, next_attempt_at = ? WHERE id = ?',
      ).run(attempts, problem, now() + backoffMs(attempts, base, cap), row.id);
      stats.retried += 1;
    }
  }
}

export interface Dispatcher {
  /** Ask for a delivery pass soon, for example right after an event commits. */
  wake(): void;
  stop(): Promise<void>;
}

/** Poll the outbox in the background. Does nothing when no endpoint is configured. */
export function startDispatcher(
  db: Db,
  endpoints: Endpoint[],
  options: DeliveryOptions & { pollMs?: number } = {},
): Dispatcher {
  if (endpoints.length === 0) return { wake() {}, stop: async () => {} };
  let running: Promise<unknown> | null = null;
  let again = false;
  let stopped = false;
  const pass = () => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = deliverDue(db, endpoints, options)
      .catch((error) => console.error('signoff: webhook delivery pass failed:', error))
      .finally(() => {
        running = null;
        if (again) {
          again = false;
          pass();
        }
      });
  };
  const timer = setInterval(pass, options.pollMs ?? 1000);
  timer.unref();
  return {
    wake: () => setImmediate(pass),
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
