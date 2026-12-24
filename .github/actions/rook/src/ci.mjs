// RGA-022: `rook ci`, when the installed CLI has it. One command runs the
// selection, applies the gate, compares with a baseline and prints one
// versioned document (rook.ci.v1, schema/rook.ci.v1.json), so the testing
// logic lives in Rook and this Action becomes a thin wrapper. CLIs without it
// keep the Action's own gate, collection and comparison.

export const CI_SCHEMA = 'rook.ci.v1';
const STATUSES = new Set(['Pass', 'Fail', 'Unable to Verify', 'Not judged', 'Not run']);
const CONCLUSIONS = new Set(['success', 'failure', 'neutral']);

/** `rook ci` arguments for one agent's run. */
export function ciArgs({ name, grants = [], profile, concurrency, only, klass, category, tag, test, localFlag = '--local', failOnUnverifiable, baseline }) {
  const args = ['ci', '--json', '--name', name, ...grants];
  if (profile) args.push('--profile', profile);
  if (concurrency) args.push('--concurrency', String(concurrency));
  if (only) args.push('--only', only);
  if (klass) args.push('--class', klass);
  if (category) args.push('--category', category);
  if (tag) args.push('--tag', tag);
  if (test) args.push(localFlag);
  if (failOnUnverifiable) args.push('--fail-on-unverifiable');
  if (baseline) args.push('--baseline', baseline);
  return args;
}

/** Is this a complete rook.ci.v1 document? Never a pass when anything is missing. */
export function checkCi(doc) {
  if (!doc) return { valid: false, problem: 'rook ci returned no JSON document' };
  if (doc.schema !== CI_SCHEMA) return { valid: false, problem: `rook ci returned schema ${doc.schema ?? 'none'}, not ${CI_SCHEMA}` };
  if (doc.ok !== true) return { valid: false, problem: doc.error ?? 'rook ci reported ok: false' };
  if (typeof doc.run_id !== 'string' || !doc.run_id) return { valid: false, problem: 'rook ci returned no run_id' };
  if (typeof doc.dir !== 'string' || !doc.dir) return { valid: false, problem: 'rook ci returned no evidence directory' };
  if (typeof doc.credits !== 'number') return { valid: false, problem: 'rook ci returned no credits figure' };
  if (!doc.report || typeof doc.report !== 'object' || !doc.report.totals) return { valid: false, problem: 'rook ci returned no report' };
  if (!Array.isArray(doc.outcomes) || doc.outcomes.some((o) => typeof o?.id !== 'string' || !STATUSES.has(o.status))) return { valid: false, problem: 'rook ci outcomes are missing or malformed' };
  const g = doc.gate;
  if (!g || !CONCLUSIONS.has(g.conclusion) || !Array.isArray(g.reasons) || !Array.isArray(g.gaps)) return { valid: false, problem: 'rook ci returned no gate decision' };
  if (g.conclusion === 'success' && doc.outcomes.some((o) => o.status === 'Fail' || o.compromised)) return { valid: false, problem: 'rook ci gate says success but a scenario failed' };
  if (doc.comparison !== null && doc.comparison !== undefined) {
    const c = doc.comparison;
    if (!['newly_failing', 'fixed', 'newly_compromised', 'added'].every((k) => Array.isArray(c[k]))) return { valid: false, problem: 'rook ci comparison is malformed' };
  }
  return { valid: true };
}
