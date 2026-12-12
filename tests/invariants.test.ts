import { describe, expect, it } from 'vitest';
import { checkInvariants } from '../src/invariants.js';
import { ada, makeDesk, outcome, quill, scout } from './helpers.js';

/** A desk with one approved, one stale, one rejected and one pending proposal. */
function busyDesk() {
  const { db, desk } = makeDesk();
  const propose = (who: typeof scout, base: number, content: string) =>
    desk.proposeChange(who, { document_id: 'handbook', base_version: base, content, note: '' });
  const first = propose(scout, 1, 'first');
  const second = propose(quill, 1, 'second');
  desk.reviewProposal(ada, { proposal_id: first.id, decision: 'approve' });
  outcome(() => desk.reviewProposal(ada, { proposal_id: second.id, decision: 'approve' }));
  desk.reviewProposal(ada, { proposal_id: propose(quill, 2, 'third').id, decision: 'reject' });
  propose(scout, 2, 'fourth');
  return db;
}

const failing = (db: ReturnType<typeof busyDesk>) =>
  checkInvariants(db)
    .filter((result) => result.violations.length > 0)
    .map((result) => result.name);

describe('the invariant checker', () => {
  it('passes on data the desk wrote', () => {
    const results = checkInvariants(busyDesk());
    expect(results.map((result) => [result.name, result.violations])).toEqual([
      ['approved_by_someone_else', []],
      ['no_lost_update', []],
      ['reviews_match_status', []],
      ['audit_complete', []],
      ['one_event_per_change', []],
    ]);
  });

  // The checker is only worth something if it fails on bad data. Each case
  // writes the kind of row a broken or bypassed desk would leave behind.
  it.each([
    [
      'a version written without a proposal',
      "INSERT INTO versions VALUES ('handbook', 3, 'sneaked in', NULL, 'scout', '2026-01-01'); UPDATE documents SET live_version = 3",
      ['approved_by_someone_else', 'no_lost_update', 'audit_complete'],
    ],
    [
      'a proposal approved by its own author',
      "UPDATE approvals SET reviewer = 'scout' WHERE proposal_id = 1",
      ['approved_by_someone_else', 'reviews_match_status', 'audit_complete'],
    ],
    [
      'an approval recorded for an agent',
      "UPDATE approvals SET reviewer_role = 'agent' WHERE proposal_id = 1",
      ['approved_by_someone_else'],
    ],
    [
      'an approved proposal that was based on an older version',
      'UPDATE proposals SET base_version = 0 WHERE id = 1',
      ['no_lost_update'],
    ],
    [
      'published content that differs from what was approved',
      "UPDATE versions SET content = 'edited after approval' WHERE version = 2",
      ['approved_by_someone_else'],
    ],
    [
      'a status flipped to approved without a review',
      "UPDATE proposals SET status = 'approved', result_version = 3 WHERE id = 4",
      ['no_lost_update', 'reviews_match_status', 'one_event_per_change'],
    ],
    [
      'a missing audit row',
      "DELETE FROM audit_log WHERE action = 'propose_change' AND proposal_id = 2",
      ['audit_complete'],
    ],
    [
      'an audit row for a review that never happened',
      `INSERT INTO audit_log (at, actor, role, action, document_id, proposal_id, outcome, detail)
       VALUES ('2026-01-01', 'ada', 'editor', 'review_proposal', 'handbook', 4, 'ok', '{"decision":"reject"}')`,
      ['audit_complete'],
    ],
    [
      'a missing webhook event',
      "DELETE FROM events WHERE type = 'proposal.conflict'",
      ['one_event_per_change'],
    ],
  ])('catches %s', (_name, sql, expected) => {
    const db = busyDesk();
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec(sql);
    expect(failing(db).sort()).toEqual([...expected].sort());
  });
});
