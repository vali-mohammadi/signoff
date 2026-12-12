import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { Desk } from '../src/desk.js';
import type { Identity } from '../src/identity.js';
import { checkInvariants } from '../src/invariants.js';
import { count, outcome } from './helpers.js';

const actors: Identity[] = [
  { id: 'agent-1', role: 'agent' },
  { id: 'agent-2', role: 'agent' },
  { id: 'editor-1', role: 'editor' },
  { id: 'editor-2', role: 'editor' },
  { id: 'admin-1', role: 'admin' },
  { id: 'viewer-1', role: 'viewer' },
];
const docs = ['a', 'b'];

type Command =
  | { kind: 'propose'; actor: number; doc: number; behind: number; text: number }
  | { kind: 'review'; actor: number; proposal: number; approve: boolean };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant('propose' as const),
    actor: fc.nat(actors.length - 1),
    doc: fc.nat(docs.length - 1),
    // 0 = written against the live version, 1 or 2 = against an older one.
    behind: fc.constantFrom(0, 0, 0, 1, 2),
    text: fc.nat(1000),
  }),
  fc.record({
    kind: fc.constant('review' as const),
    actor: fc.nat(actors.length - 1),
    proposal: fc.integer({ min: 1, max: 12 }),
    approve: fc.boolean(),
  }),
);

/** A second, much simpler statement of the rules, to compare the desk against. */
class Model {
  live: Record<string, number> = { a: 1, b: 1 };
  proposals: Array<{ doc: string; base: number; author: string; status: string }> = [];

  propose(who: Identity, doc: string, base: number): string {
    if (who.role === 'viewer') return 'PERMISSION_DENIED';
    if (base < 1) return 'INVALID';
    if (base !== this.live[doc]) return 'VERSION_CONFLICT';
    this.proposals.push({ doc, base, author: who.id, status: 'pending' });
    return 'ok';
  }

  review(who: Identity, id: number, approve: boolean): string {
    if (who.role !== 'editor' && who.role !== 'admin') return 'PERMISSION_DENIED';
    const proposal = this.proposals[id - 1];
    if (!proposal) return 'NOT_FOUND';
    if (proposal.status !== 'pending') return 'NOT_PENDING';
    if (proposal.author === who.id) return 'SELF_APPROVAL';
    if (!approve) {
      proposal.status = 'rejected';
      return 'ok';
    }
    if (proposal.base !== this.live[proposal.doc]) {
      proposal.status = 'stale';
      return 'VERSION_CONFLICT';
    }
    proposal.status = 'approved';
    this.live[proposal.doc] = proposal.base + 1;
    return 'ok';
  }
}

describe('any sequence of calls by any mix of roles', () => {
  it('gets the outcome the rules predict and leaves every invariant intact', () => {
    fc.assert(
      fc.property(fc.array(command, { maxLength: 60 }), (commands) => {
        const db = openDb(':memory:');
        const desk = new Desk(db);
        const admin = actors[4] as Identity;
        for (const id of docs)
          desk.createDocument(admin, { document_id: id, title: id, content: 'v1' });
        const model = new Model();
        let calls = docs.length;

        for (const step of commands) {
          const who = actors[step.actor] as Identity;
          calls += 1;
          if (step.kind === 'propose') {
            const doc = docs[step.doc] as string;
            const base = (model.live[doc] as number) - step.behind;
            if (base < 1) {
              calls -= 1;
              continue;
            }
            const actual = outcome(() =>
              desk.proposeChange(who, {
                document_id: doc,
                base_version: base,
                content: `text ${step.text} at ${calls}`,
                note: '',
              }),
            );
            expect(actual).toBe(model.propose(who, doc, base));
          } else {
            const actual = outcome(() =>
              desk.reviewProposal(who, {
                proposal_id: step.proposal,
                decision: step.approve ? 'approve' : 'reject',
              }),
            );
            expect(actual).toBe(model.review(who, step.proposal, step.approve));
          }
        }

        for (const result of checkInvariants(db))
          expect(result.violations, result.name).toEqual([]);
        // One audit row per call, and the stored state matches the model.
        expect(count(db, 'SELECT COUNT(*) AS n FROM audit_log')).toBe(calls);
        for (const id of docs) {
          expect(count(db, `SELECT live_version AS n FROM documents WHERE id = '${id}'`)).toBe(
            model.live[id],
          );
        }
        const statuses = db
          .prepare('SELECT status FROM proposals ORDER BY id')
          .all()
          .map((row) => row.status);
        expect(statuses).toEqual(model.proposals.map((proposal) => proposal.status));
        db.close();
      }),
      { numRuns: 300, seed: 20261212 },
    );
  });
});
