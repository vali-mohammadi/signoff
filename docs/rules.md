# The rules, and where each one is checked

All rules live in one file, [`src/desk.ts`](../src/desk.ts). The MCP server, the HTTP transport, the review screen and the scripts all call it. None of them touches the database on its own.

## Roles

| Action | viewer | agent | editor | admin |
|---|---|---|---|---|
| list_documents, read_document, list_proposals | yes | yes | yes | yes |
| propose_change | no | yes | yes | yes |
| review_proposal (never your own) | no | no | yes | yes |
| get_audit_log | no | no | yes | yes |
| create_document | no | no | no | yes |

There is no action that writes a new version directly, for any role. Version 1 comes from `create_document`. Every later version comes from an approved proposal.

## Rules and tests

| Rule | How it is enforced | Test |
|---|---|---|
| An agent can never publish | `review_proposal` is closed to the agent role, and there is no other write path | `tests/rules.test.ts`, "an agent can never publish" |
| A proposal names its base version | `base_version` is required and stored. A proposal against a version that is no longer live is refused at once | "base version" |
| Approving a stale proposal fails | Inside one `BEGIN IMMEDIATE` transaction: compare base and live version, then update with `WHERE live_version = base` | "version conflict on approval" |
| It can be rebased | Read again, propose against the live version | "can be rebased by proposing again" |
| Nobody reviews their own proposal | reviewer id must differ from author id, for approve and reject | "nobody reviews their own proposal" |
| Every call is logged | `run()` writes one audit row per call in the same transaction, for allowed and refused calls | "audit log" |

`tests/property.test.ts` generates random sequences of calls by random roles (300 sequences of up to 60 calls), compares each outcome with a second, much shorter statement of the rules, and runs the invariant checker after each sequence.

## The invariant checker

[`src/invariants.ts`](../src/invariants.ts) reads the stored rows and checks them without using the desk. `signoff check` runs it on any database.

1. Every version after the first comes from one approved proposal, approved by a different identity with the editor or admin role, and its content is the approved content.
2. Every approved proposal was based on the version right before the one it produced, and version numbers have no gaps.
3. Approved and rejected proposals have exactly one review by someone else. Pending and stale ones have none.
4. The audit log has exactly one matching row for every document, proposal, review, published version and stale mark, and no row that claims a change that did not happen.
5. Every proposal created, approved, rejected or marked stale has exactly one event in the outbox.

`tests/invariants.test.ts` breaks a database in nine different ways with plain SQL and checks that the right invariant fails each time. A checker that cannot fail proves nothing.

## The simulation

`pnpm simulate` starts one `signoff serve` process per actor (8 agents, 2 editors, 1 viewer, 1 admin), each with its own MCP client over stdio, all on one SQLite file. The actors run at the same time:

- agents read and propose, sometimes after a pause, sometimes from memory without reading again, and sometimes try to approve a proposal or read the audit log;
- editors review the queue (mostly proposals that are still current), propose changes themselves, and sometimes try to approve their own;
- the viewer reads and sometimes tries to propose.

Each actor has its own seeded random generator, so its choices repeat. The interleaving between processes is real and does not repeat, so the counts move a little from run to run. The invariants are checked on whatever happened.

The full result is in [`results/simulation.json`](../results/simulation.json).

## Why the version check is safe across processes

SQLite allows one writer at a time. `BEGIN IMMEDIATE` takes the write lock before the transaction reads anything, so the "is the base still live?" check and the update that follows cannot be interleaved with another process's approval. The second approver waits (up to 10 seconds, `busy_timeout`), then sees the new live version and gets the conflict.

This is the same idea as an `If-Match` header with an ETag, or a `version` column with `UPDATE ... WHERE version = ?`: optimistic concurrency. Nobody holds a lock while a person thinks. The check happens at the moment of writing.
