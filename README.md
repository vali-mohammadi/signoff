# signoff

[![CI](https://github.com/vali-mohammadi/signoff/actions/workflows/ci.yml/badge.svg)](https://github.com/vali-mohammadi/signoff/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

A shared desk where AI assistants can draft, but a person signs off before anything changes, and every step is logged.

signoff is an MCP (Model Context Protocol) server for a set of documents: a handbook, an FAQ, a policy. Agents can read them and propose changes. A person with the right role approves or rejects each proposal. Nothing an agent writes goes live without that, and nobody overwrites a newer version by accident.

```text
2. The drafting agent proposes a change to the support hours.
   Proposal #1 is waiting for review. It is based on version 1.
     - We answer support requests on weekdays from 9:00 to 17:00.
     + We answer support requests on weekdays from 8:00 to 18:00.
   The live document is still version 1. Nothing changed yet.

3. The drafting agent tries to approve its own proposal.
   Refused (PERMISSION_DENIED): role "agent" may not review_proposal.

5. Maya, the human editor, approves the first proposal.
   Approved. The handbook is now at version 2.

6. Maya approves the second proposal, which was written against version 1.
   Version conflict (VERSION_CONFLICT). It was stopped.
```

That is part of what `pnpm demo` prints.

## Quick start

Needs Node 22.13 or newer and pnpm.

```bash
git clone https://github.com/vali-mohammadi/signoff && cd signoff
pnpm install
pnpm demo          # a one-minute story in the terminal, no key needed
pnpm review:demo   # the human review screen, with proposals waiting
pnpm test          # 55 tests
pnpm simulate      # rebuilds results/simulation.json
```

## Does it hold under load

There is no model to benchmark here, so the evidence is a simulation. `pnpm simulate` starts 12 server processes on one database (8 scripted agents, 2 editors, 1 viewer, 1 admin), each with its own MCP client, and lets them work at the same time. I ran it on 12 December 2026 with seed 7, for 4,002 tool calls.

| What happened | Count |
|---|---|
| Proposals made | 943 |
| Approved by an editor and published | 159 |
| Rejected by an editor | 71 |
| Stopped at approval: the document had moved on (version conflict) | 39 |
| Still waiting for review when the run ended | 674 |
| Refused: proposed against an old version | 206 |
| Refused: the role may not do this (an agent approving or reading the audit log, a viewer proposing) | 425 |
| Refused: an editor reviewing their own proposal | 20 |
| Refused: another editor had already reviewed it | 1 |
| Webhook events, all delivered | 1,212 (150 retries) |

Then the stored data was checked, row by row:

| Invariant | Rows checked | Violations |
|---|---|---|
| No version was published without an approval by a different person with the editor or admin role | 159 | 0 |
| No approved proposal overwrote a newer version | 165 | 0 |
| Every review belongs to exactly one proposal and was not written by its author | 943 | 0 |
| The audit log accounts for every state change, and claims none that did not happen | 1,377 | 0 |
| The audit log has one row per tool call, with the outcome the client was given | 4,002 | 0 |

Agents tried to approve a proposal 222 times and never succeeded. 39 approvals would have replaced a newer version with text written against an older one, and each was stopped. Most proposals were still waiting at the end, because two editors review slower than eight agents write. The seed fixes each actor's choices but not the timing between processes, so the counts move a little from run to run. The full output is in [`results/simulation.json`](results/simulation.json).

## How it works

```mermaid
flowchart LR
    A[Agent<br>MCP client] -- read, propose --> D
    H[Person<br>review screen] -- approve, reject --> D
    D[Desk<br>all rules, one file] --> S[(SQLite<br>documents, versions,<br>proposals, approvals,<br>audit log, outbox)]
    S -. signed webhooks .-> W[Other systems]
```

- **Roles.** viewer (read), agent (read and propose), editor (propose, and review other people's proposals), admin (also create documents). The caller's identity comes from a token set when the server starts.
- **No direct publish.** There is no tool that writes a document. The only way to make version N+1 is to approve a proposal.
- **Version check.** A proposal names the version it was written against. If that version is no longer live at approval, the approval fails with `VERSION_CONFLICT` and nothing is published. The agent reads again and proposes again.
- **No self-approval.** The reviewer must be someone other than the author.
- **Audit log.** Every call, allowed or refused, writes one row (who, what, when, outcome) in the same transaction as the change.

All of this is in [`src/desk.ts`](src/desk.ts). The MCP tools are `list_documents`, `read_document`, `propose_change`, `list_proposals`, `review_proposal`, `get_audit_log` and `create_document`. Documents are also MCP resources. [docs/rules.md](docs/rules.md) maps each rule to its test.

## Use it with Claude Code or Claude Desktop

```bash
pnpm build
node dist/cli.js init    # creates signoff.db and signoff.config.json, with a token per identity
```

Add this to `.mcp.json` in your project (Claude Code) or to `claude_desktop_config.json` (Claude Desktop). Use the token of an identity with the agent role:

```json
{
  "mcpServers": {
    "signoff": {
      "command": "node",
      "args": ["/absolute/path/to/signoff/dist/cli.js", "serve"],
      "env": {
        "SIGNOFF_DB": "/absolute/path/to/signoff/signoff.db",
        "SIGNOFF_CONFIG": "/absolute/path/to/signoff/signoff.config.json",
        "SIGNOFF_TOKEN": "paste the token of one identity from signoff.config.json"
      }
    }
  }
}
```

A test reads this block from the README and connects the official SDK client with it. I also ran it once with Claude Code 2.1.339: the model read a document, proposed a change, and was refused when it tried to approve it.

Then review what the agent proposed, as an editor:

```bash
SIGNOFF_TOKEN=<the editor token> node dist/cli.js review    # http://localhost:4700
```

## Webhooks and sign-in

- **Webhooks.** signoff POSTs a signed JSON event when a proposal is created, approved, rejected or hits a version conflict, from an outbox table with retries. See [docs/webhooks.md](docs/webhooks.md).
- **Sign-in.** The review screen can ask people to sign in with Google or any OpenID Connect provider (authorization code flow with PKCE), and maps the verified email to a role. See [docs/sign-in.md](docs/sign-in.md).

## Limits

- The token is not production authentication. Tokens sit in a config file in plain text, do not expire, and whoever has one is that identity. Sign-in covers the review screen only, and I tested it against a mock provider, not a real one.
- The simulation uses scripted actors, not language models. It tests the rules under concurrency. It says nothing about how good an agent's proposals are.
- One SQLite file on one machine. Writes are serialised, which is what makes the version check simple. I did not measure throughput or latency.
- Whole documents only. A proposal on an old version is refused, even when the two changes touch different lines. There is no three-way merge.
- The audit log is a normal table. Someone with access to the file can edit it. It is not signed or chained.
- Streamable HTTP is included (`serve --http <port>`, bearer token, local only) and has one test. The numbers above are from stdio.

## Credits

Built on the official [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (MIT), [jsdiff](https://github.com/kpdecker/jsdiff) (BSD-3-Clause), [jose](https://github.com/panva/jose) (MIT), [zod](https://github.com/colinhacks/zod) (MIT) and Node's built-in SQLite. Tests use vitest and fast-check.

MIT licence.
