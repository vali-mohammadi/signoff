import { type Db, openDb } from '../src/db.js';
import { Desk, type DeskOptions } from '../src/desk.js';
import { DeskError, type ErrorCode } from '../src/errors.js';
import type { Identity } from '../src/identity.js';

export const admin: Identity = { id: 'root', role: 'admin' };
export const ada: Identity = { id: 'ada', role: 'editor' };
export const ben: Identity = { id: 'ben', role: 'editor' };
export const scout: Identity = { id: 'scout', role: 'agent' };
export const quill: Identity = { id: 'quill', role: 'agent' };
export const guest: Identity = { id: 'guest', role: 'viewer' };

export function makeDesk(options: DeskOptions = {}): { db: Db; desk: Desk } {
  const db = openDb(':memory:');
  const desk = new Desk(db, options);
  desk.createDocument(admin, {
    document_id: 'handbook',
    title: 'Handbook',
    content: 'Line one.\n',
  });
  return { db, desk };
}

/** Run fn and return the DeskError code it throws, or 'ok'. */
export function outcome(fn: () => unknown): ErrorCode | 'ok' {
  try {
    fn();
    return 'ok';
  } catch (error) {
    if (error instanceof DeskError) return error.code;
    throw error;
  }
}

export function lastAudit(db: Db): Record<string, unknown> {
  return db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 1').get() as Record<
    string,
    unknown
  >;
}

export function count(db: Db, sql: string): number {
  return Number((db.prepare(sql).get() as { n: number }).n);
}
