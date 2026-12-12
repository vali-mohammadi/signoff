/**
 * pnpm review:demo: open the review screen on a throwaway desk that already
 * has proposals waiting, two of them written against the same version.
 */
import { openDb } from '../src/db.js';
import { Desk } from '../src/desk.js';
import { createReviewServer } from '../src/web.js';
import { makeWorkspace } from './workspace.js';

const HANDBOOK = `# Team handbook

## Support hours
We answer support requests on weekdays from 9:00 to 17:00.
Urgent requests outside these hours go to the on-call phone.

## Releases
We release on Tuesdays. A release needs one reviewer.
Release notes go out the same day.

## Incidents
Whoever notices an incident opens a channel and writes down what they see.
`;

const FAQ = `# Customer FAQ

## How do I reset my password?
Use the "Forgot password" link on the sign-in page.

## Can I export my data?
Yes. Go to Settings, then Export, and choose CSV.
`;

const workspace = makeWorkspace({});
const desk = new Desk(openDb(workspace.db));
const admin = { id: 'admin', role: 'admin' } as const;
const maya = { id: 'maya', role: 'editor' } as const;
const drafter = { id: 'drafting-agent', role: 'agent' } as const;
const second = { id: 'second-agent', role: 'agent' } as const;

desk.createDocument(admin, { document_id: 'handbook', title: 'Team handbook', content: HANDBOOK });
desk.createDocument(admin, { document_id: 'faq', title: 'Customer FAQ', content: FAQ });
desk.proposeChange(drafter, {
  document_id: 'handbook',
  base_version: 1,
  edits: [{ old_text: 'from 9:00 to 17:00', new_text: 'from 8:00 to 18:00' }],
  note: 'Support now starts an hour earlier and ends an hour later.',
});
desk.proposeChange(second, {
  document_id: 'handbook',
  base_version: 1,
  edits: [
    { old_text: 'on Tuesdays', new_text: 'on Thursdays' },
    {
      old_text: 'Release notes go out the same day.',
      new_text: 'Release notes go out the next morning.',
    },
  ],
  note: 'Move the release day to Thursday, and send the notes the morning after.',
});
desk.proposeChange(drafter, {
  document_id: 'faq',
  base_version: 1,
  content: `${FAQ}\n## Can I change my email address?\nYes. Go to Settings, then Account. We send a confirmation link to the new address.\n`,
  note: 'Add the email question.',
});

const port = Number(process.env.PORT ?? 4700);
createReviewServer(desk, { mode: 'token', identity: maya }).listen(port, '127.0.0.1', () => {
  console.log(`Review screen: http://localhost:${port}  (you are maya, an editor)`);
  console.log('Approve #1, then try to approve #2 to see the version conflict. Ctrl-C to stop.');
});
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    workspace.remove();
    process.exit(0);
  });
