import { describe, expect, it } from 'vitest';
import { runSimulation } from '../scripts/simulation.js';

describe('simulation', () => {
  it('a small concurrent run through real MCP clients keeps every invariant', async () => {
    const report = await runSimulation({
      seed: 3,
      agents: 3,
      editors: 2,
      viewers: 1,
      documents: 2,
      operations: 250,
      webhooks: true,
    });
    expect(report.invariants.filter((result) => result.violations > 0)).toEqual([]);
    expect(report.extra_checks.filter((check) => !check.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    // The run has to exercise the rules, not only the happy path.
    expect(report.proposals.approved).toBeGreaterThan(0);
    expect(report.refused.permission).toBeGreaterThan(0);
    expect(report.calls.audit_rows).toBe(report.calls.total);
    expect(report.webhooks?.delivered).toBe(report.webhooks?.events);
  });
});
