import { exec, parseJsonDocument } from './exec.mjs';

/** Thin wrapper over the installed `rook` CLI. ROOK_BIN overrides the binary (tests use a fake). */
export class Rook {
  constructor({ cwd, env = {}, grants = [], bin = process.env.ROOK_BIN || 'rook' }) {
    this.cwd = cwd;
    this.env = env;
    this.grants = grants;
    this.bin = bin;
  }

  call(args) {
    return exec(this.bin, args, { cwd: this.cwd, env: childEnv({ ROOK_TELEMETRY: process.env.ROOK_TELEMETRY ?? 'off', ...this.env }), replaceEnv: true });
  }

  async version() {
    const r = await this.call(['--version']);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  async must(args, what) {
    const r = await this.call(args);
    if (r.code !== 0) {
      const doc = parseJsonDocument(r.stdout);
      const detail = doc?.error ?? doc?.reason ?? lastLine(r.stderr) ?? `exit ${r.code}`;
      throw new Error(`${what} failed: ${detail}`);
    }
    return r;
  }

  useProject(id) {
    return this.must(['project', 'use', id], `rook project use ${id}`);
  }

  useAgent(id) {
    return this.must(['agent', 'use', id], `rook agent use ${id}`);
  }

  sync() {
    return this.must(['sync', ...this.grants], 'rook sync');
  }

  async runnableScenarioIds() {
    const r = await this.call(['scenarios', 'list', '--json']);
    const doc = parseJsonDocument(r.stdout);
    if (!doc || !Array.isArray(doc.scenarios)) return null;
    return doc.scenarios.filter((s) => !s.excluded && !s.unrunnable).map((s) => s.scenario_id).sort();
  }

  /** `rook run --json`; returns the parsed document (or null) and the exit code. */
  async run({ name, concurrency, only, klass, category, tag, test }) {
    const args = ['run', '--json', '--name', name, ...this.grants];
    if (concurrency) args.push('--concurrency', String(concurrency));
    if (only) args.push('--only', only);
    if (klass) args.push('--class', klass);
    if (category) args.push('--category', category);
    if (tag) args.push('--tag', tag);
    if (test) args.push('--test');
    const r = await this.call(args);
    return { code: r.code, doc: parseJsonDocument(r.stdout), stderr: r.stderr };
  }

  async report(runId) {
    const r = await this.call(['report', runId, '--json']);
    return { code: r.code, doc: parseJsonDocument(r.stdout), stderr: r.stderr };
  }

  explore() {
    return this.must(['explore', '.', ...this.grants], 'rook explore');
  }

  generate({ total, klass } = {}) {
    const args = ['generate', ...this.grants];
    if (total) args.push('--total', String(total));
    if (klass) args.push('--class', klass);
    return this.must(args, 'rook generate');
  }
}

// The CLI starts the agent's hooks from repository code, so it must not inherit
// this action's credentials: the workflow token, the OIDC request token that
// can mint tokens for the Rook app, or the Actions runtime token.
const WITHHELD = /^(ROOK_IN_|ACTIONS_ID_TOKEN_REQUEST_|ACTIONS_RUNTIME_|ACTIONS_CACHE_URL$|ACTIONS_RESULTS_URL$|GITHUB_TOKEN$|INPUT_GITHUB-TOKEN$)/;

export function childEnv(extra = {}, base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) if (!WITHHELD.test(key)) env[key] = value;
  return { ...env, ...extra };
}

function lastLine(text) {
  const lines = (text ?? '').trim().split(/\r?\n/).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : null;
}
