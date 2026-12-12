import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Desk } from './desk.js';
import { DeskError } from './errors.js';
import type { Identity } from './identity.js';

export const SERVER_NAME = 'signoff';
export const SERVER_VERSION = '0.1.0';

const ok = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
});

/** A refusal is a normal tool result with isError set, so the model can read why. */
function guard(fn: () => unknown): CallToolResult {
  try {
    return ok(fn());
  } catch (error) {
    if (error instanceof DeskError) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: error.toJSON() }, null, 2) }],
      };
    }
    throw error;
  }
}

/**
 * Build an MCP server that acts as one identity. This file only translates:
 * every rule is in desk.ts.
 */
export function buildMcpServer(desk: Desk, who: Identity): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions: `You are connected to signoff as "${who.id}" with the role "${who.role}". Documents change only when a person with the editor or admin role approves a proposal. To suggest a change: read_document, then propose_change with the version you read as base_version. If you get VERSION_CONFLICT, read the document again and propose against the new version.`,
    },
  );

  server.registerTool(
    'list_documents',
    {
      title: 'List documents',
      description: 'List every document with its title and live version number.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () => guard(() => ({ documents: desk.listDocuments(who) })),
  );

  server.registerTool(
    'read_document',
    {
      title: 'Read a document',
      description:
        'Return the content and version of a document. Without "version" this is the live version. Keep the version number: propose_change needs it as base_version.',
      inputSchema: {
        document_id: z.string(),
        version: z.number().int().positive().optional().describe('An older version to read.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) => guard(() => desk.readDocument(who, args)),
  );

  server.registerTool(
    'propose_change',
    {
      title: 'Propose a change',
      description:
        'Propose a new version of a document. Nothing goes live until a human reviewer approves it. Give base_version (the version you read) and either the full new "content" or a list of "edits". Fails with VERSION_CONFLICT if the document has moved on since base_version.',
      inputSchema: {
        document_id: z.string(),
        base_version: z
          .number()
          .int()
          .positive()
          .describe('The version this change was written against.'),
        content: z.string().optional().describe('The full new text of the document.'),
        edits: z
          .array(z.object({ old_text: z.string(), new_text: z.string() }))
          .optional()
          .describe(
            'Exact-text replacements, applied in order. Each old_text must occur exactly once.',
          ),
        note: z.string().describe('One or two sentences for the reviewer: what changed and why.'),
      },
    },
    (args) => guard(() => ({ proposal: desk.proposeChange(who, args) })),
  );

  server.registerTool(
    'list_proposals',
    {
      title: 'List proposals',
      description: 'List proposals, oldest first. Filter by status or document.',
      inputSchema: {
        status: z.enum(['pending', 'approved', 'rejected', 'stale']).optional(),
        document_id: z.string().optional(),
        include_base: z
          .boolean()
          .optional()
          .describe('Also return base_content, the text each proposal was written against.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) => guard(() => ({ proposals: desk.listProposals(who, args) })),
  );

  server.registerTool(
    'review_proposal',
    {
      title: 'Approve or reject a proposal',
      description:
        'Approve or reject a pending proposal. Editors and admins only, and never the author of the proposal. Approving publishes the proposal as the next version. Fails with VERSION_CONFLICT if the document has moved on since the proposal was written.',
      inputSchema: {
        proposal_id: z.number().int().positive(),
        decision: z.enum(['approve', 'reject']),
        comment: z.string().optional(),
      },
    },
    (args) => guard(() => desk.reviewProposal(who, args)),
  );

  server.registerTool(
    'get_audit_log',
    {
      title: 'Read the audit log',
      description:
        'Return the most recent audit entries, oldest first: who did what, when, and whether it was allowed. Editors and admins only.',
      inputSchema: {
        limit: z.number().int().min(1).max(500).optional(),
        document_id: z.string().optional(),
        after_id: z.number().int().optional().describe('Only entries with a larger id.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) => guard(() => ({ entries: desk.getAuditLog(who, args) })),
  );

  server.registerTool(
    'create_document',
    {
      title: 'Create a document',
      description: 'Create a new document at version 1. Admins only.',
      inputSchema: {
        document_id: z.string().describe('Lower-case letters, digits and hyphens.'),
        title: z.string(),
        content: z.string(),
      },
    },
    (args) => guard(() => ({ document: desk.createDocument(who, args) })),
  );

  // Documents are also resources, so a client can attach one as context.
  // Reads go through the desk, so they are checked and logged like tool calls.
  server.registerResource(
    'document',
    new ResourceTemplate('signoff://documents/{document_id}', {
      list: () => ({
        resources: desk.listDocuments(who).map((doc) => ({
          uri: `signoff://documents/${doc.id}`,
          name: doc.title,
          description: `Live version ${doc.version}`,
          mimeType: 'text/markdown',
        })),
      }),
    }),
    {
      title: 'Document',
      description: 'The live version of a document.',
      mimeType: 'text/markdown',
    },
    (uri, variables) => {
      const doc = desk.readDocument(who, { document_id: String(variables.document_id) });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: doc.content,
            _meta: { version: doc.version },
          },
        ],
      };
    },
  );

  return server;
}
