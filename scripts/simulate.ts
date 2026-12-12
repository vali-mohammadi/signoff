/** pnpm simulate: run the simulation and write results/simulation.json. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { runSimulation, type SimulationParams } from './simulation.js';

const arg = (name: string, fallback: number): number => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : Number(process.argv[index + 1]);
};

const params: SimulationParams = {
  seed: arg('seed', 7),
  agents: arg('agents', 8),
  editors: arg('editors', 2),
  viewers: arg('viewers', 1),
  documents: arg('documents', 6),
  operations: arg('operations', 4000),
  webhooks: !process.argv.includes('--no-webhooks'),
};

console.log(
  `Simulating ${params.agents} agents, ${params.editors} editors and ${params.viewers} viewer on ${params.documents} documents: ${params.operations} tool calls, seed ${params.seed}.`,
);
const report = await runSimulation(params);

const out = process.argv.includes('--out')
  ? String(process.argv[process.argv.indexOf('--out') + 1])
  : 'results/simulation.json';
mkdirSync('results', { recursive: true });
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);

const p = report.proposals;
const r = report.refused;
console.log(`
Done in ${report.seconds} s. ${report.processes} server processes, ${report.calls.total} tool calls, ${report.calls.audit_rows} audit rows.

  Proposals made                          ${p.made}
  Approved and published                  ${p.approved}
  Rejected by a reviewer                  ${p.rejected}
  Stopped at approval, version conflict   ${p.stale}
  Still pending at the end                ${p.pending_at_end}
  Refused: role not allowed               ${r.permission}
  Refused: reviewing own proposal         ${r.self_approval}
  Refused: proposed on an old version     ${r.version_conflict_on_propose}
  Refused: already reviewed               ${r.already_reviewed}`);
if (report.webhooks) {
  const w = report.webhooks;
  console.log(`  Webhook events                          ${w.events}
  Delivered                               ${w.delivered} (${w.retries} retries, ${w.duplicate_requests} duplicates, ${w.failed} given up)`);
}
console.log('');
for (const check of [
  ...report.invariants.map((i) => ({ ...i, ok: i.violations === 0 })),
  ...report.extra_checks,
]) {
  console.log(`  ${check.ok ? 'holds ' : 'BROKEN'}  ${check.description}`);
}
console.log(`\nWrote ${out}`);
if (!report.ok) process.exitCode = 1;
