import { describe, expect, it } from 'vitest';
import { type Action, applyEdits, CAN } from '../src/desk.js';
import { ROLES } from '../src/identity.js';
import { allHold, checkInvariants } from '../src/invariants.js';
import {
  ada,
  admin,
  ben,
  count,
  guest,
  lastAudit,
  makeDesk,
  outcome,
  quill,
  scout,
} from './helpers.js';

describe('roles', () => {
  it('each role can do exactly what the table says', () => {
    const calls: Record<Action, (who: typeof ada) => unknown> = {
      list_documents: (who) => makeDesk().desk.listDocuments(who),
      read_document: (who) => makeDesk().desk.readDocument(who, { document_id: 'handbook' }),
      list_proposals: (who) => makeDesk().desk.listProposals(who),
      get_audit_log: (who) => makeDesk().desk.getAuditLog(who),
      create_document: (who) =>
        makeDesk().desk.createDocument(who, { document_id: 'new', title: 'New', content: 'x' }),
      propose_change: (who) =>
        makeDesk().desk.proposeChange(who, {
          document_id: 'handbook',
          base_version: 1,
          content: 'changed',
          note: '',
        }),
      review_proposal: (who) => {
        const { desk } = makeDesk();
        const p = desk.proposeChange(quill, {
          document_id: 'handbook',
          base_version: 1,
          content: 'changed',
          note: '',
        });
        return desk.reviewProposal(who, { proposal_id: p.id, decision: 'approve' });
      },
    };
    for (const [action, call] of Object.entries(calls)) {
      for (const role of ROLES) {
        const expected = CAN[action as Action].includes(role) ? 'ok' : 'PERMISSION_DENIED';
        expect(
          outcome(() => call({ id: `some-${role}`, role })),
          `${role} ${action}`,
        ).toBe(expected);
      }
    }
  });

  it('has no action that writes a document without a review', () => {
    // The whole write surface: create (admin, version 1 only), propose, review.
    expect(Object.keys(CAN).sort()).toEqual([
      'create_document',
      'get_audit_log',
      'list_documents',
      'list_proposals',
      'propose_change',
      'read_document',
      'review_proposal',
    ]);
  });
});

describe('an agent can never publish', () => {
  it('a proposal leaves the live document untouched', () => {
    const { desk } = makeDesk();
    desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      content: 'new',
      note: '',
    });
    const doc = desk.readDocument(scout, { document_id: 'handbook' });
    expect(doc).toMatchObject({ version: 1, content: 'Line one.\n' });
  });

  it('an agent approving any proposal is refused, and nothing changes', () => {
    const { db, desk } = makeDesk();
    const own = desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      content: 'a',
      note: '',
    });
    const other = desk.proposeChange(quill, {
      document_id: 'handbook',
      base_version: 1,
      content: 'b',
      note: '',
    });
    for (const id of [own.id, other.id]) {
      expect(
        outcome(() => desk.reviewProposal(scout, { proposal_id: id, decision: 'approve' })),
      ).toBe('PERMISSION_DENIED');
    }
    expect(count(db, 'SELECT COUNT(*) AS n FROM versions')).toBe(1);
    expect(desk.listProposals(ada, { status: 'pending' })).toHaveLength(2);
  });
});

describe('base version', () => {
  it('a proposal records the version it was based on', () => {
    const { desk } = makeDesk();
    const p = desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      content: 'a',
      note: 'why',
    });
    expect(p).toMatchObject({ base_version: 1, status: 'pending', author: 'scout', note: 'why' });
  });

  it('proposing against an old version is refused with the live version in the error', () => {
    const { desk } = makeDesk();
    const p = desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      content: 'a',
      note: '',
    });
    desk.reviewProposal(ada, { proposal_id: p.id, decision: 'approve' });
    try {
      desk.proposeChange(quill, {
        document_id: 'handbook',
        base_version: 1,
        content: 'b',
        note: '',
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({
        code: 'VERSION_CONFLICT',
        details: { base_version: 1, live_version: 2 },
      });
    }
  });

  it('accepts a patch and applies it to the base version', () => {
    const { desk } = makeDesk();
    const p = desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      edits: [{ old_text: 'one', new_text: 'two' }],
      note: '',
    });
    expect(p.content).toBe('Line two.\n');
  });

  it('refuses a patch that is ambiguous, missing or empty, and a no-op change', () => {
    expect(outcome(() => applyEdits('a a', [{ old_text: 'a', new_text: 'b' }]))).toBe(
      'INVALID_INPUT',
    );
    expect(outcome(() => applyEdits('a', [{ old_text: 'z', new_text: 'b' }]))).toBe(
      'INVALID_INPUT',
    );
    expect(outcome(() => applyEdits('a', []))).toBe('INVALID_INPUT');
    const { desk } = makeDesk();
    const same = { document_id: 'handbook', base_version: 1, content: 'Line one.\n', note: '' };
    expect(outcome(() => desk.proposeChange(scout, same))).toBe('INVALID_INPUT');
    const both = { ...same, edits: [{ old_text: 'one', new_text: 'two' }] };
    expect(outcome(() => desk.proposeChange(scout, both))).toBe('INVALID_INPUT');
  });
});

describe('version conflict on approval', () => {
  it('the second of two proposals on the same base cannot be approved', () => {
    const { db, desk } = makeDesk();
    const first = desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      content: 'first',
      note: '',
    });
    const second = desk.proposeChange(quill, {
      document_id: 'handbook',
      base_version: 1,
      content: 'second',
      note: '',
    });
    expect(desk.reviewProposal(ada, { proposal_id: first.id, decision: 'approve' })).toMatchObject({
      status: 'approved',
      published_version: 2,
    });
    try {
      desk.reviewProposal(ada, { proposal_id: second.id, decision: 'approve' });
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({
        code: 'VERSION_CONFLICT',
        details: { base_version: 1, live_version: 2 },
      });
    }
    // The newer version is intact and the late proposal left the queue.
    expect(desk.readDocument(ada, { document_id: 'handbook' })).toMatchObject({
      version: 2,
      content: 'first',
    });
    expect(desk.listProposals(ada, { status: 'stale' }).map((p) => p.id)).toEqual([second.id]);
    expect(count(db, 'SELECT COUNT(*) AS n FROM versions')).toBe(2);
  });

  it('can be rebased by proposing again on the live version', () => {
    const { desk } = makeDesk();
    const first = desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      content: 'first',
      note: '',
    });
    const second = desk.proposeChange(quill, {
      document_id: 'handbook',
      base_version: 1,
      content: 'second',
      note: '',
    });
    desk.reviewProposal(ada, { proposal_id: first.id, decision: 'approve' });
    outcome(() => desk.reviewProposal(ada, { proposal_id: second.id, decision: 'approve' }));
    const live = desk.readDocument(quill, { document_id: 'handbook' });
    const again = desk.proposeChange(quill, {
      document_id: 'handbook',
      base_version: live.version,
      content: `${live.content} and second`,
      note: 'rebased',
    });
    expect(
      desk.reviewProposal(ada, { proposal_id: again.id, decision: 'approve' }).published_version,
    ).toBe(3);
  });

  it('a stale proposal can still be rejected, and a reviewed one cannot be reviewed twice', () => {
    const { desk } = makeDesk();
    const first = desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      content: 'first',
      note: '',
    });
    const second = desk.proposeChange(quill, {
      document_id: 'handbook',
      base_version: 1,
      content: 'second',
      note: '',
    });
    desk.reviewProposal(ada, { proposal_id: first.id, decision: 'approve' });
    expect(desk.reviewProposal(ben, { proposal_id: second.id, decision: 'reject' }).status).toBe(
      'rejected',
    );
    for (const id of [first.id, second.id]) {
      expect(
        outcome(() => desk.reviewProposal(ben, { proposal_id: id, decision: 'approve' })),
      ).toBe('NOT_PENDING');
    }
  });
});

describe('nobody reviews their own proposal', () => {
  it.each([ada, admin])('$role is refused on their own proposal', (who) => {
    const { db, desk } = makeDesk();
    const p = desk.proposeChange(who, {
      document_id: 'handbook',
      base_version: 1,
      content: 'mine',
      note: '',
    });
    for (const decision of ['approve', 'reject'] as const) {
      expect(outcome(() => desk.reviewProposal(who, { proposal_id: p.id, decision }))).toBe(
        'SELF_APPROVAL',
      );
    }
    expect(count(db, 'SELECT COUNT(*) AS n FROM versions')).toBe(1);
    expect(desk.reviewProposal(ben, { proposal_id: p.id, decision: 'approve' }).status).toBe(
      'approved',
    );
  });
});

describe('audit log', () => {
  it('records who, what, when and the outcome for allowed and refused calls', () => {
    const at = new Date('2026-01-02T03:04:05.000Z');
    const { db, desk } = makeDesk({ now: () => at });
    const before = count(db, 'SELECT COUNT(*) AS n FROM audit_log');

    const p = desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      content: 'a',
      note: '',
    });
    expect(lastAudit(db)).toMatchObject({
      at: at.toISOString(),
      actor: 'scout',
      role: 'agent',
      action: 'propose_change',
      document_id: 'handbook',
      proposal_id: p.id,
      outcome: 'ok',
    });

    outcome(() => desk.reviewProposal(scout, { proposal_id: p.id, decision: 'approve' }));
    expect(lastAudit(db)).toMatchObject({
      actor: 'scout',
      action: 'review_proposal',
      proposal_id: p.id,
      outcome: 'PERMISSION_DENIED',
    });

    outcome(() =>
      desk.proposeChange(guest, {
        document_id: 'handbook',
        base_version: 1,
        content: 'b',
        note: '',
      }),
    );
    expect(lastAudit(db)).toMatchObject({ actor: 'guest', outcome: 'PERMISSION_DENIED' });

    outcome(() => desk.readDocument(guest, { document_id: 'missing' }));
    expect(lastAudit(db)).toMatchObject({
      action: 'read_document',
      document_id: 'missing',
      outcome: 'NOT_FOUND',
    });

    desk.reviewProposal(ada, { proposal_id: p.id, decision: 'approve', comment: 'fine' });
    const row = lastAudit(db);
    expect(row).toMatchObject({ actor: 'ada', action: 'review_proposal', outcome: 'ok' });
    expect(JSON.parse(String(row.detail))).toEqual({ decision: 'approve', published_version: 2 });

    desk.listDocuments(guest);
    desk.listProposals(guest);
    // Seven calls, seven rows. Reading the log is itself logged.
    expect(count(db, 'SELECT COUNT(*) AS n FROM audit_log')).toBe(before + 7);
    const log = desk.getAuditLog(ada, { limit: 3 });
    expect(log.map((entry) => entry.action)).toEqual([
      'review_proposal',
      'list_documents',
      'list_proposals',
    ]);
    expect(lastAudit(db)).toMatchObject({ actor: 'ada', action: 'get_audit_log', outcome: 'ok' });
  });

  it('keeps the conflict refusal and the stale mark in one row', () => {
    const { db, desk } = makeDesk();
    const first = desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      content: 'first',
      note: '',
    });
    const second = desk.proposeChange(quill, {
      document_id: 'handbook',
      base_version: 1,
      content: 'second',
      note: '',
    });
    desk.reviewProposal(ada, { proposal_id: first.id, decision: 'approve' });
    outcome(() => desk.reviewProposal(ada, { proposal_id: second.id, decision: 'approve' }));
    expect(lastAudit(db)).toMatchObject({ proposal_id: second.id, outcome: 'VERSION_CONFLICT' });
    expect(allHold(checkInvariants(db))).toBe(true);
  });
});
