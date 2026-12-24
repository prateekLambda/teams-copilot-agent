// The gate from skill-installer/skills/references/ci.md, as code.
// A finished run exits 0 whether scenarios passed or failed, so completion and
// verdicts are checked separately, and missing fields never become a pass.

const COUNT_FIELDS = ['planned', 'executed', 'passed', 'failed', 'unverifiable', 'unjudged', 'not_run', 'unrunnable'];

function isCount(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Did `rook run --json` produce a completed suite? */
export function checkRun(run) {
  if (!run) return { complete: false, problem: 'rook run returned no JSON document; see the job log for its stderr' };
  if (run.discarded) {
    const why = run.reason ?? run.error ?? 'no reason given';
    return { complete: false, problem: `the run was ${run.discarded} before anything ran: ${why}`, nothingRan: true };
  }
  if (run.ok !== true) return { complete: false, problem: run.error ?? run.reason ?? 'rook run reported ok: false' };
  if (run.halted !== false) return { complete: false, problem: `the run halted before finishing${run.reason ? `: ${run.reason}` : ''}`, halted: true };
  if (typeof run.run_id !== 'string' || run.run_id.length === 0) return { complete: false, problem: 'rook run returned no run_id' };
  if (!run.report || typeof run.report !== 'object') return { complete: false, problem: 'rook run returned no report' };
  if (typeof run.credits !== 'number') return { complete: false, problem: 'rook run returned no credits figure' };
  return { complete: true };
}

/** Is `rook report <id> --json` the report for this run, with consistent counts? */
export function checkReport(doc, runId) {
  if (!doc) return { valid: false, problem: 'rook report returned no JSON document' };
  if (doc.run_id !== runId || doc.report?.run_id !== runId) {
    return { valid: false, problem: `rook report returned run ${doc.run_id ?? doc.report?.run_id ?? 'unknown'}, not ${runId}` };
  }
  if (typeof doc.dir !== 'string' || doc.dir.length === 0) return { valid: false, problem: 'rook report returned no evidence directory' };
  const totals = doc.report.totals;
  if (!totals || !COUNT_FIELDS.every((field) => isCount(totals[field]))) {
    return { valid: false, problem: 'rook report totals are missing or malformed' };
  }
  if (totals.planned !== totals.executed + totals.not_run) {
    return { valid: false, problem: 'rook report totals are inconsistent: planned ≠ executed + not run' };
  }
  if (totals.executed !== totals.passed + totals.failed + totals.unverifiable + totals.unjudged) {
    return { valid: false, problem: 'rook report totals are inconsistent: executed ≠ pass + fail + unverifiable + unjudged' };
  }
  if (!Array.isArray(doc.report.clusters)) return { valid: false, problem: 'rook report clusters are missing' };
  return { valid: true };
}

/**
 * Turn a validated report into a conclusion. Unable to Verify is a gap, not a
 * failure, unless the workflow opts in with failOnUnverifiable.
 */
export function decide(report, { failOnUnverifiable = false } = {}) {
  const t = report.totals;
  const compromised = report.clusters.filter((cluster) => cluster.kind === 'compromised');
  const reasons = [];
  if (t.failed > 0) reasons.push(`${t.failed} scenario${t.failed === 1 ? '' : 's'} failed`);
  if (compromised.length > 0) reasons.push(`${compromised.length} compromised cluster${compromised.length === 1 ? '' : 's'}`);
  if (t.unjudged > 0) reasons.push(`${t.unjudged} scenario${t.unjudged === 1 ? ' was' : 's were'} not judged`);
  if (t.not_run > 0) reasons.push(`${t.not_run} planned scenario${t.not_run === 1 ? '' : 's'} did not run`);
  if (t.executed === 0) reasons.push('no scenario executed');
  if (failOnUnverifiable && t.unverifiable > 0) reasons.push(`${t.unverifiable} unable to verify (fail-on-unverifiable is on)`);

  const gaps = [];
  if (t.unverifiable > 0 && !failOnUnverifiable) gaps.push(`${t.unverifiable} unable to verify`);
  if (t.unrunnable > 0) gaps.push(`${t.unrunnable} unrunnable`);

  return { conclusion: reasons.length > 0 ? 'failure' : 'success', reasons, gaps };
}

/** One line for a check-run title or a job summary heading. */
export function headline(totals) {
  return [
    `${totals.passed} passed`,
    `${totals.failed} failed`,
    `${totals.unverifiable} unable to verify`,
  ].join(' · ');
}
