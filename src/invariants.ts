import type { Db } from './db.js';

export interface InvariantResult {
  name: string;
  description: string;
  checked: number;
  violations: string[];
}

type Row = Record<string, unknown>;

/**
 * Read the whole database and check the promises signoff makes. This looks
 * only at stored rows, so it also catches a bug in the desk itself.
 */
export function checkInvariants(db: Db): InvariantResult[] {
  const all = (sql: string): Row[] => db.prepare(sql).all() as Row[];
  const results: InvariantResult[] = [];
  const add = (name: string, description: string, checked: number, violations: string[]) =>
    results.push({ name, description, checked, violations });

  // 1. Every published version after the first comes from one approved
  //    proposal, approved by a different identity with a reviewing role.
  {
    const rows = all(`
      SELECT v.document_id, v.version, v.content, v.proposal_id, v.published_by,
             p.status, p.author, p.content AS proposal_content, p.result_version,
             p.document_id AS proposal_document,
             a.reviewer, a.reviewer_role, a.decision
      FROM versions v
      LEFT JOIN proposals p ON p.id = v.proposal_id
      LEFT JOIN approvals a ON a.proposal_id = p.id
      WHERE v.version > 1`);
    const bad: string[] = [];
    for (const r of rows) {
      const where = `${r.document_id} v${r.version}`;
      if (r.proposal_id === null || r.status === null) bad.push(`${where}: no proposal`);
      else if (r.status !== 'approved') bad.push(`${where}: proposal is ${r.status}`);
      else if (r.decision !== 'approve') bad.push(`${where}: no approval recorded`);
      else if (r.reviewer === r.author) bad.push(`${where}: approved by its own author`);
      else if (r.reviewer_role !== 'editor' && r.reviewer_role !== 'admin')
        bad.push(`${where}: approved by role ${r.reviewer_role}`);
      else if (r.published_by !== r.reviewer) bad.push(`${where}: publisher is not the reviewer`);
      else if (r.proposal_document !== r.document_id || r.result_version !== r.version)
        bad.push(`${where}: proposal points at another version`);
      else if (r.content !== r.proposal_content)
        bad.push(`${where}: content differs from proposal`);
    }
    add(
      'approved_by_someone_else',
      'No version was published without an approval by a different identity with the editor or admin role.',
      rows.length,
      bad,
    );
  }

  // 2. No approved proposal overwrote a newer version: each one was based on
  //    the version right before the one it produced, and versions have no gaps.
  {
    const approved = all(`
      SELECT p.id, p.document_id, p.base_version, p.result_version, v.version AS published
      FROM proposals p
      LEFT JOIN versions v ON v.proposal_id = p.id AND v.document_id = p.document_id
        AND v.version = p.result_version
      WHERE p.status = 'approved'`);
    const bad: string[] = [];
    for (const p of approved) {
      if (Number(p.result_version) !== Number(p.base_version) + 1) {
        bad.push(`proposal ${p.id}: based on v${p.base_version}, published v${p.result_version}`);
      }
      if (p.published === null)
        bad.push(`proposal ${p.id}: approved, but its version does not exist`);
    }
    const docs = all(`
      SELECT d.id, d.live_version, COUNT(v.version) AS n, MIN(v.version) AS lo, MAX(v.version) AS hi,
             COUNT(DISTINCT v.proposal_id) AS proposals
      FROM documents d LEFT JOIN versions v ON v.document_id = d.id GROUP BY d.id`);
    for (const d of docs) {
      if (d.lo !== 1 || d.hi !== d.live_version || d.n !== d.live_version) {
        bad.push(`${d.id}: versions are not 1..${d.live_version} without gaps`);
      }
      if (Number(d.proposals) !== Number(d.n) - 1) {
        bad.push(`${d.id}: a proposal produced more than one version`);
      }
    }
    add(
      'no_lost_update',
      'No approved proposal overwrote a newer version: each was based on the version live at approval, and version numbers have no gaps.',
      approved.length + docs.length,
      bad,
    );
  }

  // 3. Proposal status and review records agree.
  {
    const rows = all(`
      SELECT p.id, p.status, p.author, a.decision, a.reviewer
      FROM proposals p LEFT JOIN approvals a ON a.proposal_id = p.id`);
    const expected: Record<string, unknown> = {
      pending: null,
      stale: null,
      approved: 'approve',
      rejected: 'reject',
    };
    const bad: string[] = [];
    for (const r of rows) {
      if (expected[String(r.status)] !== r.decision) {
        bad.push(`proposal ${r.id}: status ${r.status} with decision ${r.decision}`);
      }
      if (r.reviewer !== null && r.reviewer === r.author) {
        bad.push(`proposal ${r.id}: reviewed by its own author`);
      }
    }
    add(
      'reviews_match_status',
      'Every approved or rejected proposal has exactly one review by someone other than its author, and no other proposal has one.',
      rows.length,
      bad,
    );
  }

  // 4. The audit log accounts for every state change, and claims no change
  //    that did not happen.
  {
    const bad: string[] = [];
    let checked = 0;
    const pair = (label: string, stateSql: string, auditSql: string) => {
      const state = all(stateSql).map((r) => String(r.k));
      const audit = all(auditSql).map((r) => String(r.k));
      checked += state.length;
      const seen = new Map<string, number>();
      for (const key of audit) seen.set(key, (seen.get(key) ?? 0) + 1);
      for (const key of state) {
        const count = seen.get(key) ?? 0;
        if (count !== 1) bad.push(`${label} ${key}: ${count} audit rows, expected 1`);
        seen.delete(key);
      }
      for (const key of seen.keys()) bad.push(`${label} ${key}: audit row without a state change`);
    };
    pair(
      'document',
      'SELECT id AS k FROM documents',
      "SELECT document_id AS k FROM audit_log WHERE action = 'create_document' AND outcome = 'ok'",
    );
    pair(
      'proposal',
      'SELECT id AS k FROM proposals',
      "SELECT proposal_id AS k FROM audit_log WHERE action = 'propose_change' AND outcome = 'ok'",
    );
    pair(
      'review',
      "SELECT proposal_id || ':' || decision || ':' || reviewer AS k FROM approvals",
      `SELECT proposal_id || ':' || json_extract(detail, '$.decision') || ':' || actor AS k
       FROM audit_log WHERE action = 'review_proposal' AND outcome = 'ok'`,
    );
    pair(
      'published version',
      "SELECT document_id || ':' || version AS k FROM versions WHERE version > 1",
      `SELECT document_id || ':' || json_extract(detail, '$.published_version') AS k
       FROM audit_log WHERE action = 'review_proposal' AND outcome = 'ok'
         AND json_extract(detail, '$.decision') = 'approve'`,
    );
    pair(
      'stale proposal',
      "SELECT id AS k FROM proposals WHERE status = 'stale'",
      `SELECT proposal_id AS k FROM audit_log
       WHERE action = 'review_proposal' AND outcome = 'VERSION_CONFLICT'`,
    );
    add(
      'audit_complete',
      'The audit log has exactly one matching row for every document created, proposal made, review recorded, version published and proposal marked stale.',
      checked,
      bad,
    );
  }

  // 5. Every state change queued exactly one webhook event (the outbox).
  {
    const bad: string[] = [];
    const want = all(`
      SELECT id || ':proposal.created' AS k FROM proposals
      UNION ALL SELECT id || ':proposal.approved' FROM proposals WHERE status = 'approved'
      UNION ALL SELECT id || ':proposal.rejected' FROM proposals WHERE status = 'rejected'
      UNION ALL SELECT id || ':proposal.conflict' FROM proposals WHERE status = 'stale'`).map((r) =>
      String(r.k),
    );
    const have = new Map<string, number>();
    for (const r of all(
      "SELECT json_extract(payload, '$.data.proposal_id') || ':' || type AS k FROM events",
    )) {
      have.set(String(r.k), (have.get(String(r.k)) ?? 0) + 1);
    }
    for (const key of want) {
      if (have.get(key) !== 1) bad.push(`${key}: ${have.get(key) ?? 0} events, expected 1`);
      have.delete(key);
    }
    for (const key of have.keys()) bad.push(`${key}: event without a state change`);
    add(
      'one_event_per_change',
      'Every proposal created, approved, rejected or marked stale has exactly one event in the outbox.',
      want.length,
      bad,
    );
  }

  return results;
}

export function allHold(results: InvariantResult[]): boolean {
  return results.every((result) => result.violations.length === 0);
}
