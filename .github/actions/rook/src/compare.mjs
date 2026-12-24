// Compare this run's scenarios with the default branch's last baseline.
// Newly failing / fixed are reported only for scenarios present in both runs;
// a changed snapshot marks the scenario as redefined, since its result may
// differ because the test changed rather than the agent.

const BAD = new Set(['Fail']);

export function compare(baseline, outcomes) {
  if (!baseline || !Array.isArray(baseline.scenarios)) return null;
  const before = new Map(baseline.scenarios.map((s) => [s.id, s]));
  const result = { base_run_id: baseline.run_id, base_sha: baseline.sha, newly_failing: [], fixed: [], newly_compromised: [], redefined: [], added: [] };

  for (const now of outcomes) {
    const prev = before.get(now.id);
    if (!prev) {
      result.added.push(now.id);
      continue;
    }
    const redefined = Boolean(prev.snapshot_hash && now.snapshot_hash && prev.snapshot_hash !== now.snapshot_hash);
    if (redefined) result.redefined.push(now.id);
    const entry = { id: now.id, title: now.title, before: prev.status, after: now.status, redefined };
    if (BAD.has(now.status) && !BAD.has(prev.status)) result.newly_failing.push(entry);
    else if (BAD.has(prev.status) && now.status === 'Pass') result.fixed.push(entry);
    if (now.compromised && !prev.compromised) result.newly_compromised.push(entry);
  }
  return result;
}
