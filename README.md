<h1 align="center">signoff</h1>

<p align="center">
  <b>An MCP server where AI agents propose changes to shared documents.<br>
  A person signs off before anything goes live, and every step is logged.</b><br>
  <sub>In a 4,002-call load test, agents tried to approve a proposal 222 times. None succeeded.</sub>
</p>

<p align="center">
  <a href="https://github.com/vali-mohammadi/signoff/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/vali-mohammadi/signoff/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node 22.13+" src="https://img.shields.io/badge/node-22.13%2B-5FA04E?logo=nodedotjs&logoColor=white">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white">
  <img alt="Model Context Protocol" src="https://img.shields.io/badge/MCP-server-111111">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<p align="center">
  <a href="https://cdn.jsdelivr.net/gh/vali-mohammadi/signoff@main/docs/media/signoff.mp4"><img src="docs/media/signoff-poster.png" alt="Video, 22 seconds with sound: an AI agent proposes a change, is refused when it tries to approve it, a person signs off, and an approval against an old version is stopped" width="760"></a>
</p>

## Try it with your coding agent

Clone the repo, open it in Claude Code or any coding agent, and paste:

```text
Walk me through this repo in 10 minutes. Show real output, not summaries.
1. Read README.md and src/desk.ts. In 5 sentences: the roles, and who can publish a version.
2. Run `pnpm install` and `pnpm demo` (no API key needed). Show me where the agent's
   self-approval is refused and where the stale approval is stopped, in src/desk.ts.
3. Run `pnpm test` and name the test that proves an agent can never approve.
4. Help me break it: suggest 3 calls that should be refused and check each against docs/rules.md.
Don't commit, push, or touch files outside this folder.
```

<details>
<summary>A prompt for product managers</summary>

```text
Explain this repository to me like a product manager, no code, under 300 words: what an AI agent
may and may not do here, what a person still decides, what the load test shows and what it does
not, and what you would still worry about before agents edit a real company handbook.
End with three questions to ask a team that wants to deploy something like this.
```
</details>

## Results

`pnpm simulate` starts 12 server processes on one database (8 scripted agents, 2 editors, 1 viewer, 1 admin), each with its own MCP client, and lets them work at the same time. Run on 12 December 2026 with seed 7, 4,002 tool calls. Then the stored data was checked row by row:

| Invariant | Rows checked | Violations |
|---|:-:|:-:|
| No version was published without an approval by a different person with the editor or admin role | 159 | 0 |
| No approved proposal overwrote a newer version | 165 | 0 |
| Every review belongs to exactly one proposal and was not written by its author | 943 | 0 |
| The audit log accounts for every state change, and claims none that did not happen | 1,377 | 0 |
| The audit log has one row per tool call, with the outcome the client was given | 4,002 | 0 |

- **Agents tried to approve a proposal 222 times and never succeeded.**
- **39 approvals would have replaced a newer version** with text written against an older one. Each was stopped.
- **Most proposals were still waiting at the end** (674 of 943), because two editors review slower than eight agents write.

<sub>The actors are scripted, not language models: this tests the rules under concurrency, not the quality of proposals. The seed fixes each actor's choices but not the timing between processes, so the counts move a little from run to run. Full output: [results/simulation.json](results/simulation.json).</sub>

<details>
<summary>Every outcome in the run</summary>

| What happened | Count |
|---|:-:|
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
</details>

## What happened

From `pnpm demo`: two AI agents and one human editor share a handbook, each as a separate MCP client.

| Step | |
|---|---|
| **1. The proposal** | The drafting agent proposes new support hours, 8:00 to 18:00 instead of 9:00 to 17:00. The live document stays at version 1. |
| **2. The refusal** | The agent tries to approve its own proposal: `Refused (PERMISSION_DENIED): role "agent" may not review_proposal.` |
| **3. The sign-off** | Maya, the human editor, approves it. The handbook is now at version 2. |
| **4. The stale edit** | Maya approves a second proposal that was written against version 1. `Version conflict (VERSION_CONFLICT)`: it would have silently undone the new hours, so nothing is published. The second agent reads again and proposes against version 2. |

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
- **Version check.** A proposal names the version it was written against. If that version is no longer live at approval, the approval fails with `VERSION_CONFLICT` and nothing is published.
- **No self-approval.** The reviewer must be someone other than the author.
- **Audit log.** Every call, allowed or refused, writes one row (who, what, when, outcome) in the same transaction as the change.

All of this is in [`src/desk.ts`](src/desk.ts). The MCP tools are `list_documents`, `read_document`, `propose_change`, `list_proposals`, `review_proposal`, `get_audit_log` and `create_document`. Documents are also MCP resources. [docs/rules.md](docs/rules.md) maps each rule to its test.

## Run it

Needs Node 22.13 or newer and pnpm. No API key:

```bash
git clone https://github.com/vali-mohammadi/signoff && cd signoff
pnpm install
pnpm demo          # a one-minute story in the terminal
pnpm review:demo   # the human review screen, with proposals waiting
pnpm test          # 55 tests
pnpm simulate      # rebuilds results/simulation.json
```

<details>
<summary>Use it with Claude Code or Claude Desktop</summary>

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
</details>

<details>
<summary>Webhooks and sign-in</summary>

- **Webhooks.** signoff POSTs a signed JSON event when a proposal is created, approved, rejected or hits a version conflict, from an outbox table with retries. See [docs/webhooks.md](docs/webhooks.md).
- **Sign-in.** The review screen can ask people to sign in with Google or any OpenID Connect provider (authorization code flow with PKCE), and maps the verified email to a role. See [docs/sign-in.md](docs/sign-in.md).
</details>

## Known gaps

- **The token is not production authentication.** Tokens sit in a config file in plain text, do not expire, and whoever has one is that identity. Sign-in covers the review screen only, and I tested it against a mock provider, not a real one.
- **The simulation uses scripted actors, not language models.** It tests the rules under concurrency. It says nothing about how good an agent's proposals are.
- One SQLite file on one machine. Writes are serialised, which is what makes the version check simple. I did not measure throughput or latency.
- Whole documents only. A proposal on an old version is refused, even when the two changes touch different lines. There is no three-way merge.
- The audit log is a normal table. Someone with access to the file can edit it. It is not signed or chained.
- Streamable HTTP is included (`serve --http <port>`, bearer token, local only) and has one test. The numbers above are from stdio.

Running agents against your own documents? [Open an issue](https://github.com/vali-mohammadi/signoff/issues/new/choose).

<details>
<summary>Repo layout</summary>

| Folder | Contents |
|---|---|
| [`src/`](src/) | The desk (all rules), the MCP server, the HTTP transport, the review screen, the CLI |
| [`scripts/`](scripts/) | The demo, the review-screen demo and the load simulation |
| [`tests/`](tests/) | Rule, MCP, webhook and sign-in tests |
| [`results/`](results/) | The simulation output |
| [`docs/`](docs/) | Rules and their tests, webhooks, sign-in |
| [`examples/`](examples/) | A webhook receiver |
</details>

## Follow Agent Deployed

Agent Deployed simulates one piece of a real company, then solves its problem with AI agents.

<p>
  <a href="https://www.youtube.com/@AgentDeployed"><img alt="YouTube" src="https://img.shields.io/badge/YouTube-Agent%20Deployed-FF0000?logo=youtube&logoColor=white"></a>
  <a href="https://www.instagram.com/agentdeployed/"><img alt="Instagram" src="https://img.shields.io/badge/Instagram-Agent%20Deployed-E4405F?logo=instagram&logoColor=white"></a>
  <a href="https://www.linkedin.com/in/vali-mohammadi/"><img alt="LinkedIn" src="https://img.shields.io/badge/LinkedIn-Vali%20Mohammadi-0A66C2?logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0id2hpdGUiIGQ9Ik0yMC40NDcgMjAuNDUyaC0zLjU1NHYtNS41NjljMC0xLjMyOC0uMDI3LTMuMDM3LTEuODUyLTMuMDM3LTEuODUzIDAtMi4xMzYgMS40NDUtMi4xMzYgMi45Mzl2NS42NjdIOS4zNTFWOWgzLjQxNHYxLjU2MWguMDQ2Yy40NzctLjkgMS42MzctMS44NSAzLjM3LTEuODUgMy42MDEgMCA0LjI2NyAyLjM3IDQuMjY3IDUuNDU1djYuMjg2ek01LjMzNyA3LjQzM2MtMS4xNDQgMC0yLjA2My0uOTI2LTIuMDYzLTIuMDY1IDAtMS4xMzguOTItMi4wNjMgMi4wNjMtMi4wNjMgMS4xNCAwIDIuMDY0LjkyNSAyLjA2NCAyLjA2MyAwIDEuMTM5LS45MjUgMi4wNjUtMi4wNjQgMi4wNjV6bTEuNzgyIDEzLjAxOUgzLjU1NVY5aDMuNTY0djExLjQ1MnpNMjIuMjI1IDBIMS43NzFDLjc5MiAwIDAgLjc3NCAwIDEuNzI5djIwLjU0MkMwIDIzLjIyNy43OTIgMjQgMS43NzEgMjRoMjAuNDUxQzIzLjIgMjQgMjQgMjMuMjI3IDI0IDIyLjI3MVYxLjcyOUMyNCAuNzc0IDIzLjIgMCAyMi4yMjIgMGguMDAzeiIvPjwvc3ZnPg%3D%3D"></a>
</p>

## Licence

MIT. See [LICENSE](LICENSE). To cite this work, use [CITATION.cff](CITATION.cff).

Built on the official [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (MIT), [jsdiff](https://github.com/kpdecker/jsdiff) (BSD-3-Clause), [jose](https://github.com/panva/jose) (MIT), [zod](https://github.com/colinhacks/zod) (MIT) and Node's built-in SQLite. Tests use vitest and fast-check.
