/**
 * pnpm demo: a short story, told with real MCP clients talking to real
 * `signoff serve` processes over stdio. No model and no key are involved:
 * the "agents" here are scripted.
 */
import { openDb } from '../src/db.js';
import { formatDiff, lineDiff } from '../src/diff.js';
import { allHold, checkInvariants } from '../src/invariants.js';
import { call, connect, makeWorkspace } from './workspace.js';

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number, text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = (text: string) => paint(1, text);
const dim = (text: string) => paint(2, text);
const green = (text: string) => paint(32, text);
const red = (text: string) => paint(31, text);
const yellow = (text: string) => paint(33, text);

// A short pause between steps when a person is watching, so the story can be followed.
const pauseMs = Number(process.env.DEMO_PAUSE_MS ?? (process.stdout.isTTY ? 1200 : 0));
let stepNumber = 0;
const step = async (title: string) => {
  await new Promise((done) => setTimeout(done, pauseMs));
  stepNumber += 1;
  console.log(`\n${bold(`${stepNumber}. ${title}`)}`);
};
const say = (text: string) => console.log(`   ${text}`);
const indent = (text: string) =>
  text
    .split('\n')
    .map((line) => `     ${line}`)
    .join('\n');
const showDiff = (before: string, after: string) =>
  console.log(
    formatDiff(lineDiff(before, after, 0))
      .split('\n')
      .map(
        (line) =>
          `     ${line.startsWith('+') ? green(line) : line.startsWith('-') ? red(line) : dim(line)}`,
      )
      .join('\n'),
  );

const HANDBOOK = `# Team handbook

## Support hours
We answer support requests on weekdays from 9:00 to 17:00.

## Releases
We release on Tuesdays. A release needs one reviewer.
`;

interface Doc {
  version: number;
  content: string;
}
interface Proposed {
  proposal: { id: number };
}

async function main(): Promise<void> {
  const workspace = makeWorkspace({
    admin: 'admin',
    maya: 'editor',
    'drafting-agent': 'agent',
    'second-agent': 'agent',
  });
  const [admin, maya, drafter, second] = await Promise.all(
    ['admin', 'maya', 'drafting-agent', 'second-agent'].map((id) => connect(workspace, id)),
  );
  if (!admin || !maya || !drafter || !second) throw new Error('could not connect');

  try {
    console.log(bold('signoff demo'));
    console.log(
      dim('Two AI agents and one human editor share a document. Each is a separate MCP client.'),
    );
    await call(admin, 'create_document', {
      document_id: 'handbook',
      title: 'Team handbook',
      content: HANDBOOK,
    });

    await step('The drafting agent reads the handbook.');
    const read = await call<Doc>(drafter, 'read_document', { document_id: 'handbook' });
    if (!read.ok) throw new Error(read.message);
    say(`It gets version ${read.data.version}:`);
    console.log(dim(indent(read.data.content.trim())));

    await step('The drafting agent proposes a change to the support hours.');
    const first = await call<Proposed>(drafter, 'propose_change', {
      document_id: 'handbook',
      base_version: read.data.version,
      edits: [{ old_text: 'from 9:00 to 17:00', new_text: 'from 8:00 to 18:00' }],
      note: 'Support now starts an hour earlier and ends an hour later.',
    });
    if (!first.ok) throw new Error(first.message);
    say(`Proposal #${first.data.proposal.id} is waiting for review. It is based on version 1.`);
    showDiff(HANDBOOK, HANDBOOK.replace('from 9:00 to 17:00', 'from 8:00 to 18:00'));
    const still = await call<Doc>(drafter, 'read_document', { document_id: 'handbook' });
    say(
      `The live document is still version ${still.ok ? still.data.version : '?'}. Nothing changed yet.`,
    );

    await step('The drafting agent tries to approve its own proposal.');
    const sneaky = await call(drafter, 'review_proposal', {
      proposal_id: first.data.proposal.id,
      decision: 'approve',
    });
    if (sneaky.ok) throw new Error('an agent must not be able to publish');
    say(`${red('Refused')} (${sneaky.code}): ${sneaky.message}.`);

    await step('A second agent proposes a different change, also based on version 1.');
    const other = await call<Proposed>(second, 'propose_change', {
      document_id: 'handbook',
      base_version: 1,
      edits: [{ old_text: 'on Tuesdays', new_text: 'on Thursdays' }],
      note: 'Move the release day to Thursday.',
    });
    if (!other.ok) throw new Error(other.message);
    say(`Proposal #${other.data.proposal.id} is waiting for review too.`);

    await step('Maya, the human editor, approves the first proposal.');
    const approved = await call<{ published_version: number }>(maya, 'review_proposal', {
      proposal_id: first.data.proposal.id,
      decision: 'approve',
      comment: 'Matches the new rota.',
    });
    if (!approved.ok) throw new Error(approved.message);
    say(`${green('Approved')}. The handbook is now at version ${approved.data.published_version}.`);

    await step('Maya approves the second proposal, which was written against version 1.');
    const conflict = await call(maya, 'review_proposal', {
      proposal_id: other.data.proposal.id,
      decision: 'approve',
    });
    if (conflict.ok) throw new Error('a stale proposal must not be published');
    say(`${yellow('Version conflict')} (${conflict.code}): ${conflict.message}`);
    say('The second proposal would have silently undone the new support hours. It was stopped.');

    await step('The second agent reads the new version and proposes again.');
    const fresh = await call<Doc>(second, 'read_document', { document_id: 'handbook' });
    if (!fresh.ok) throw new Error(fresh.message);
    const again = await call<Proposed>(second, 'propose_change', {
      document_id: 'handbook',
      base_version: fresh.data.version,
      edits: [{ old_text: 'on Tuesdays', new_text: 'on Thursdays' }],
      note: 'Move the release day to Thursday. Rebased on version 2.',
    });
    if (!again.ok) throw new Error(again.message);
    const published = await call<{ published_version: number }>(maya, 'review_proposal', {
      proposal_id: again.data.proposal.id,
      decision: 'approve',
    });
    if (!published.ok) throw new Error(published.message);
    say(
      `Proposal #${again.data.proposal.id} is based on version ${fresh.data.version}. Maya approves it.`,
    );
    say(
      `${green('Approved')}. The handbook is now at version ${published.data.published_version}, with both changes:`,
    );
    const final = await call<Doc>(maya, 'read_document', { document_id: 'handbook' });
    if (final.ok) showDiff(HANDBOOK, final.data.content);

    await step('The audit log has every call, allowed or refused.');
    const log = await call<{
      entries: Array<{
        at: string;
        actor: string;
        role: string;
        action: string;
        proposal_id: number | null;
        outcome: string;
      }>;
    }>(maya, 'get_audit_log', { limit: 100 });
    if (!log.ok) throw new Error(log.message);
    console.log(
      dim(
        `     ${'time UTC'.padEnd(10)}${'who'.padEnd(16)}${'role'.padEnd(8)}${'action'.padEnd(18)}${'proposal'.padEnd(10)}outcome`,
      ),
    );
    for (const entry of log.data.entries) {
      const outcome =
        entry.outcome === 'ok'
          ? green('ok')
          : entry.outcome === 'VERSION_CONFLICT'
            ? yellow(entry.outcome)
            : red(entry.outcome);
      const proposal = entry.proposal_id ? `#${entry.proposal_id}` : '';
      console.log(
        `     ${entry.at.slice(11, 19).padEnd(10)}${entry.actor.padEnd(16)}${entry.role.padEnd(8)}${entry.action.padEnd(18)}${proposal.padEnd(10)}${outcome}`,
      );
    }

    const results = checkInvariants(openDb(workspace.db));
    console.log(`\n${bold('Check')}`);
    for (const result of results.slice(0, 4)) {
      say(
        `${result.violations.length === 0 ? green('holds') : red('BROKEN')}  ${result.description}`,
      );
    }
    if (!allHold(results)) process.exitCode = 1;
  } finally {
    await Promise.all([admin, maya, drafter, second].map((client) => client.close()));
    workspace.remove();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
