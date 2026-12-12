import { randomUUID } from 'node:crypto';
import type { Db } from './db.js';
import { DeskError } from './errors.js';
import type { Identity, Role } from './identity.js';

/**
 * The desk is the only code that reads or writes documents. The MCP server,
 * the review screen and the scripts all call it, so every rule lives here:
 *
 *  1. Roles. Each action lists the roles that may perform it (CAN below).
 *  2. No direct publish. The only way to create version N+1 is to approve a
 *     proposal. There is no "write document" action for any role.
 *  3. Base version. A proposal names the version it was written against.
 *  4. Conflict. Approving a proposal whose base is no longer live fails.
 *  5. No self-approval. The reviewer must be someone other than the author.
 *  6. Audit. Every call writes one audit row, allowed or refused, in the same
 *     transaction as the change it describes.
 */

export type Action =
  | 'list_documents'
  | 'read_document'
  | 'create_document'
  | 'propose_change'
  | 'list_proposals'
  | 'review_proposal'
  | 'get_audit_log';

export const CAN: Record<Action, readonly Role[]> = {
  list_documents: ['viewer', 'agent', 'editor', 'admin'],
  read_document: ['viewer', 'agent', 'editor', 'admin'],
  list_proposals: ['viewer', 'agent', 'editor', 'admin'],
  propose_change: ['agent', 'editor', 'admin'],
  review_proposal: ['editor', 'admin'],
  get_audit_log: ['editor', 'admin'],
  create_document: ['admin'],
};

export type ProposalStatus = 'pending' | 'approved' | 'rejected' | 'stale';
export type EventType =
  | 'proposal.created'
  | 'proposal.approved'
  | 'proposal.rejected'
  | 'proposal.conflict';

export interface DocumentSummary {
  id: string;
  title: string;
  version: number;
}

export interface DocumentView extends DocumentSummary {
  content: string;
  live_version: number;
}

export interface Proposal {
  id: number;
  document_id: string;
  base_version: number;
  live_version: number;
  content: string;
  note: string;
  author: string;
  author_role: Role;
  status: ProposalStatus;
  result_version: number | null;
  created_at: string;
  /** The text the proposal was written against. Only with include_base. */
  base_content?: string;
}

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  role: string;
  action: string;
  document_id: string | null;
  proposal_id: number | null;
  outcome: string;
  detail: Record<string, unknown>;
}

export interface Edit {
  old_text: string;
  new_text: string;
}

export interface ReviewResult {
  proposal_id: number;
  document_id: string;
  status: 'approved' | 'rejected';
  published_version: number | null;
}

export interface DeskOptions {
  /** Clock, replaceable in tests. */
  now?: () => Date;
  /** Webhook URLs. One delivery row per URL is queued with each event. */
  webhookUrls?: string[];
  /** Called after an event is committed, so a dispatcher can wake up. */
  onEvent?: () => void;
}

interface AuditTarget {
  document_id?: string | null;
  proposal_id?: number | null;
  detail?: Record<string, unknown>;
}

const MAX_CONTENT = 200_000;

export class Desk {
  private readonly now: () => Date;
  private readonly webhookUrls: string[];
  private readonly onEvent: (() => void) | undefined;

  constructor(
    readonly db: Db,
    options: DeskOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.webhookUrls = options.webhookUrls ?? [];
    this.onEvent = options.onEvent;
  }

  listDocuments(who: Identity): DocumentSummary[] {
    return this.run(who, 'list_documents', {}, () => {
      const rows = this.db
        .prepare('SELECT id, title, live_version AS version FROM documents ORDER BY id')
        .all();
      return rows as unknown as DocumentSummary[];
    });
  }

  readDocument(who: Identity, input: { document_id: string; version?: number }): DocumentView {
    const target: AuditTarget = { document_id: input.document_id };
    return this.run(who, 'read_document', target, () => {
      const doc = this.requireDocument(input.document_id);
      const version = input.version ?? doc.live_version;
      const row = this.db
        .prepare('SELECT content FROM versions WHERE document_id = ? AND version = ?')
        .get(doc.id, version) as { content: string } | undefined;
      if (!row) {
        throw new DeskError('NOT_FOUND', `${doc.id} has no version ${version}`, {
          live_version: doc.live_version,
        });
      }
      target.detail = { version };
      return {
        id: doc.id,
        title: doc.title,
        version,
        live_version: doc.live_version,
        content: row.content,
      };
    });
  }

  createDocument(
    who: Identity,
    input: { document_id: string; title: string; content: string },
  ): DocumentSummary {
    const target: AuditTarget = { document_id: input.document_id };
    return this.run(who, 'create_document', target, () => {
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.document_id)) {
        throw new DeskError(
          'INVALID_INPUT',
          'document_id must be lower-case letters, digits and hyphens',
        );
      }
      checkContent(input.content);
      const existing = this.db
        .prepare('SELECT 1 FROM documents WHERE id = ?')
        .get(input.document_id);
      if (existing) {
        throw new DeskError('INVALID_INPUT', `document ${input.document_id} already exists`);
      }
      const at = this.now().toISOString();
      this.db
        .prepare(
          'INSERT INTO documents (id, title, live_version, created_by, created_at) VALUES (?, ?, 1, ?, ?)',
        )
        .run(input.document_id, input.title, who.id, at);
      this.db
        .prepare(
          'INSERT INTO versions (document_id, version, content, proposal_id, published_by, published_at) VALUES (?, 1, ?, NULL, ?, ?)',
        )
        .run(input.document_id, input.content, who.id, at);
      target.detail = { version: 1 };
      return { id: input.document_id, title: input.title, version: 1 };
    });
  }

  proposeChange(
    who: Identity,
    input: {
      document_id: string;
      base_version: number;
      content?: string;
      edits?: Edit[];
      note: string;
    },
  ): Proposal {
    const target: AuditTarget = {
      document_id: input.document_id,
      detail: { base_version: input.base_version },
    };
    const proposal = this.run(who, 'propose_change', target, () => {
      const doc = this.requireDocument(input.document_id);
      if ((input.content === undefined) === (input.edits === undefined)) {
        throw new DeskError('INVALID_INPUT', 'give either content or edits, not both');
      }
      if (input.base_version !== doc.live_version) {
        throw new DeskError(
          'VERSION_CONFLICT',
          `${doc.id} is at version ${doc.live_version}, but this change was written against version ${input.base_version}. Read the document again and propose against the live version.`,
          { base_version: input.base_version, live_version: doc.live_version },
        );
      }
      const base = this.db
        .prepare('SELECT content FROM versions WHERE document_id = ? AND version = ?')
        .get(doc.id, doc.live_version) as { content: string };
      const content = input.content ?? applyEdits(base.content, input.edits ?? []);
      checkContent(content);
      if (content === base.content) {
        throw new DeskError('INVALID_INPUT', 'the proposal does not change the document');
      }
      const at = this.now().toISOString();
      const result = this.db
        .prepare(
          `INSERT INTO proposals (document_id, base_version, content, note, author, author_role, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(doc.id, input.base_version, content, input.note, who.id, who.role, at);
      const id = Number(result.lastInsertRowid);
      target.proposal_id = id;
      this.emit('proposal.created', at, {
        proposal_id: id,
        document_id: doc.id,
        base_version: input.base_version,
        author: who.id,
        note: input.note,
      });
      return this.requireProposal(id);
    });
    this.onEvent?.();
    return proposal;
  }

  listProposals(
    who: Identity,
    input: { status?: ProposalStatus; document_id?: string; include_base?: boolean } = {},
  ): Proposal[] {
    const target: AuditTarget = { document_id: input.document_id ?? null, detail: { ...input } };
    return this.run(who, 'list_proposals', target, () => {
      const proposals = this.db
        .prepare(
          `${PROPOSAL_SELECT}
           WHERE (?1 IS NULL OR p.status = ?1) AND (?2 IS NULL OR p.document_id = ?2)
           ORDER BY p.id`,
        )
        .all(input.status ?? null, input.document_id ?? null) as unknown as Proposal[];
      if (input.include_base) {
        const base = this.db.prepare(
          'SELECT content FROM versions WHERE document_id = ? AND version = ?',
        );
        for (const proposal of proposals) {
          const row = base.get(proposal.document_id, proposal.base_version) as { content: string };
          proposal.base_content = row.content;
        }
      }
      return proposals;
    });
  }

  reviewProposal(
    who: Identity,
    input: { proposal_id: number; decision: 'approve' | 'reject'; comment?: string },
  ): ReviewResult {
    const target: AuditTarget = {
      proposal_id: input.proposal_id,
      detail: { decision: input.decision },
    };
    try {
      return this.run(who, 'review_proposal', target, () => {
        const proposal = this.requireProposal(input.proposal_id);
        target.document_id = proposal.document_id;
        if (proposal.status !== 'pending') {
          throw new DeskError(
            'NOT_PENDING',
            `proposal ${proposal.id} is already ${proposal.status}`,
            { status: proposal.status },
          );
        }
        if (proposal.author === who.id) {
          throw new DeskError(
            'SELF_APPROVAL',
            'you wrote this proposal, so someone else has to review it',
          );
        }
        const at = this.now().toISOString();
        const comment = input.comment ?? '';
        const common = {
          proposal_id: proposal.id,
          document_id: proposal.document_id,
          base_version: proposal.base_version,
          author: proposal.author,
          reviewer: who.id,
        };

        if (input.decision === 'reject') {
          this.db.prepare("UPDATE proposals SET status = 'rejected' WHERE id = ?").run(proposal.id);
          this.recordDecision(proposal.id, who, 'reject', comment, at);
          this.emit('proposal.rejected', at, { ...common, comment });
          return {
            proposal_id: proposal.id,
            document_id: proposal.document_id,
            status: 'rejected' as const,
            published_version: null,
          };
        }

        if (proposal.base_version !== proposal.live_version) {
          // The one refusal that also changes state: the proposal leaves the
          // queue as "stale". run() commits this together with the audit row.
          this.db.prepare("UPDATE proposals SET status = 'stale' WHERE id = ?").run(proposal.id);
          this.emit('proposal.conflict', at, {
            ...common,
            live_version: proposal.live_version,
          });
          throw new DeskError(
            'VERSION_CONFLICT',
            `proposal ${proposal.id} was written against version ${proposal.base_version} of ${proposal.document_id}, which is now at version ${proposal.live_version}. Nothing was published. Read the document again and propose against the live version.`,
            { base_version: proposal.base_version, live_version: proposal.live_version },
          );
        }

        const next = proposal.base_version + 1;
        // Compare-and-set: the update only matches while the base is still live.
        const moved = this.db
          .prepare('UPDATE documents SET live_version = ? WHERE id = ? AND live_version = ?')
          .run(next, proposal.document_id, proposal.base_version);
        if (Number(moved.changes) !== 1) throw new Error('live version moved inside a transaction');
        this.db
          .prepare(
            'INSERT INTO versions (document_id, version, content, proposal_id, published_by, published_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(proposal.document_id, next, proposal.content, proposal.id, who.id, at);
        this.db
          .prepare("UPDATE proposals SET status = 'approved', result_version = ? WHERE id = ?")
          .run(next, proposal.id);
        this.recordDecision(proposal.id, who, 'approve', comment, at);
        target.detail = { decision: 'approve', published_version: next };
        this.emit('proposal.approved', at, { ...common, published_version: next, comment });
        return {
          proposal_id: proposal.id,
          document_id: proposal.document_id,
          status: 'approved' as const,
          published_version: next,
        };
      });
    } finally {
      this.onEvent?.();
    }
  }

  getAuditLog(
    who: Identity,
    input: { limit?: number; document_id?: string; after_id?: number } = {},
  ): AuditEntry[] {
    const target: AuditTarget = { document_id: input.document_id ?? null, detail: { ...input } };
    return this.run(who, 'get_audit_log', target, () => {
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 500);
      // Newest entries, returned oldest first so they read as a story.
      const rows = this.db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM audit_log
             WHERE (?1 IS NULL OR document_id = ?1) AND id > ?2
             ORDER BY id DESC LIMIT ?3
           ) ORDER BY id`,
        )
        .all(input.document_id ?? null, input.after_id ?? 0, limit) as unknown as Array<
        Omit<AuditEntry, 'detail'> & { detail: string }
      >;
      return rows.map((row) => ({ ...row, detail: JSON.parse(row.detail) }));
    });
  }

  /**
   * Record something that happens outside the actions above, such as a
   * sign-in to the review screen or a request with an unknown token.
   */
  recordAccess(
    who: { id: string; role: string },
    action: string,
    outcome: 'ok' | 'PERMISSION_DENIED',
    message?: string,
  ): void {
    this.writeAudit(who, action, outcome, { detail: message ? { message } : {} });
  }

  /**
   * Every action goes through here. One transaction holds the permission
   * check, the change and its audit row, so they commit or fail together.
   * BEGIN IMMEDIATE takes the write lock first, which is what makes the
   * version check safe when several server processes share the file.
   */
  private run<T>(who: Identity, action: Action, target: AuditTarget, fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!CAN[action].includes(who.role)) {
        throw new DeskError('PERMISSION_DENIED', `role "${who.role}" may not ${action}`, {
          role: who.role,
          allowed_roles: CAN[action],
        });
      }
      const result = fn();
      this.writeAudit(who, action, 'ok', target);
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (error instanceof DeskError) {
        // A refusal is a fact worth keeping. Refusals are thrown before any
        // write, except the stale mark, which is meant to be kept.
        this.writeAudit(who, action, error.code, {
          ...target,
          detail: { ...target.detail, message: error.message },
        });
        this.db.exec('COMMIT');
      } else {
        this.db.exec('ROLLBACK');
      }
      throw error;
    }
  }

  private writeAudit(
    who: { id: string; role: string },
    action: string,
    outcome: string,
    target: AuditTarget,
  ): void {
    this.db
      .prepare(
        'INSERT INTO audit_log (at, actor, role, action, document_id, proposal_id, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        this.now().toISOString(),
        who.id,
        who.role,
        action,
        target.document_id ?? null,
        target.proposal_id ?? null,
        outcome,
        JSON.stringify(target.detail ?? {}),
      );
  }

  private recordDecision(
    proposalId: number,
    who: Identity,
    decision: 'approve' | 'reject',
    comment: string,
    at: string,
  ): void {
    this.db
      .prepare(
        'INSERT INTO approvals (proposal_id, reviewer, reviewer_role, decision, comment, decided_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(proposalId, who.id, who.role, decision, comment, at);
  }

  /** Outbox: the event row is written in the same transaction as the change. */
  private emit(type: EventType, at: string, data: Record<string, unknown>): void {
    const id = `evt_${randomUUID()}`;
    const payload = JSON.stringify({ id, type, created_at: at, data });
    this.db
      .prepare('INSERT INTO events (id, type, payload, created_at) VALUES (?, ?, ?, ?)')
      .run(id, type, payload, at);
    const queue = this.db.prepare(
      "INSERT INTO deliveries (event_id, url, status, next_attempt_at) VALUES (?, ?, 'pending', ?)",
    );
    for (const url of this.webhookUrls) queue.run(id, url, this.now().getTime());
  }

  private requireDocument(id: string): { id: string; title: string; live_version: number } {
    const doc = this.db
      .prepare('SELECT id, title, live_version FROM documents WHERE id = ?')
      .get(id) as { id: string; title: string; live_version: number } | undefined;
    if (!doc) throw new DeskError('NOT_FOUND', `no document with id "${id}"`);
    return doc;
  }

  private requireProposal(id: number): Proposal {
    const row = this.db.prepare(`${PROPOSAL_SELECT} WHERE p.id = ?`).get(id) as
      | Proposal
      | undefined;
    if (!row) throw new DeskError('NOT_FOUND', `no proposal with id ${id}`);
    return row;
  }
}

const PROPOSAL_SELECT = `
  SELECT p.id, p.document_id, p.base_version, d.live_version, p.content, p.note,
         p.author, p.author_role, p.status, p.result_version, p.created_at
  FROM proposals p JOIN documents d ON d.id = p.document_id`;

function checkContent(content: string): void {
  if (content.length > MAX_CONTENT) {
    throw new DeskError('INVALID_INPUT', `content is longer than ${MAX_CONTENT} characters`);
  }
}

/** Apply exact-text replacements in order. Each old_text must occur once. */
export function applyEdits(base: string, edits: Edit[]): string {
  if (edits.length === 0) throw new DeskError('INVALID_INPUT', 'edits is empty');
  let text = base;
  edits.forEach((edit, index) => {
    if (edit.old_text === '') {
      throw new DeskError('INVALID_INPUT', `edit ${index + 1}: old_text is empty`);
    }
    const first = text.indexOf(edit.old_text);
    if (first === -1) {
      throw new DeskError('INVALID_INPUT', `edit ${index + 1}: old_text was not found`);
    }
    if (text.indexOf(edit.old_text, first + 1) !== -1) {
      throw new DeskError('INVALID_INPUT', `edit ${index + 1}: old_text occurs more than once`);
    }
    text = text.slice(0, first) + edit.new_text + text.slice(first + edit.old_text.length);
  });
  return text;
}
