import { ciArgs } from './ci.mjs';
import { exec, parseJsonDocument } from './exec.mjs';

/** Thin wrapper over the installed `rook` CLI. ROOK_BIN overrides the binary (tests use a fake). */
export class Rook {
  constructor({ cwd, env = {}, grants = [], bin = process.env.ROOK_BIN || 'rook' }) {
    this.cwd = cwd;
    this.env = env;
    this.grants = grants;
    this.bin = bin;
  }

  call(args, { onStderrLine } = {}) {
    return exec(this.bin, args, { cwd: this.cwd, env: childEnv({ ROOK_TELEMETRY: process.env.ROOK_TELEMETRY ?? 'off', ...this.env }), replaceEnv: true, onStderrLine });
  }

  /** The Agent Assurance credit balance from `rook plan --json`, when the CLI gives one. Best effort. */
  async creditBalance() {
    const r = await this.call(['plan', '--json']);
    const doc = parseJsonDocument(r.stdout);
    return doc ? findBalance(doc) : null;
  }

  async version() {
    const r = await this.call(['--version']);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  async must(args, what) {
    const r = await this.call(args);
    if (r.code !== 0) {
      const doc = parseJsonDocument(r.stdout);
      const detail = doc?.error ?? doc?.reason ?? cause(r.stderr) ?? `exit ${r.code}`;
      throw new Error(`${what} failed: ${detail}`);
    }
    return r;
  }

  /** What this CLI supports, read from its own help so the action works across versions. */
  async capabilities() {
    if (this.caps) return this.caps;
    const run = await this.call(['help', 'run']);
    const profile = await this.call(['help', 'profile']);
    const runs = await this.call(['help', 'runs']);
    const top = await this.call(['help']);
    this.caps = {
      // RGA-022: one command that runs, gates and compares (rook.ci.v1).
      ci: top.code === 0 && /^\s+ci\b/m.test(top.stdout + top.stderr),
      // 0.2.0 replaced `run --test` with `run --local`.
      localFlag: /--local\b/.test(run.stdout + run.stderr) ? '--local' : '--test',
      // 0.2.0: hook scripts run only once approved on this machine.
      approve: /\bapprove\b/.test(profile.stdout + profile.stderr),
      runsSync: runs.code === 0 && /\bsync\b/.test(runs.stdout + runs.stderr),
    };
    return this.caps;
  }

  /**
   * Trust the committed profile and scripts/ on this runner (rook 0.2.0+).
   * The workflow already runs this commit's code; review hook changes as code.
   */
  async approveProfiles() {
    if ((await this.capabilities()).approve) await this.must(['profile', 'approve', '--all'], 'rook profile approve --all');
  }

  /** Send verdicts a recorded run could not upload, before the runner is discarded. Best effort. */
  async runsSync() {
    if ((await this.capabilities()).runsSync) await this.call(['runs', 'sync']);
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
  async run({ name, concurrency, only, klass, category, tag, test, profile, onProgress }) {
    const caps = await this.capabilities();
    const args = ['run', '--json', '--name', name, ...this.grants];
    if (profile) args.push('--profile', profile);
    if (concurrency) args.push('--concurrency', String(concurrency));
    if (only) args.push('--only', only);
    if (klass) args.push('--class', klass);
    if (category) args.push('--category', category);
    if (tag) args.push('--tag', tag);
    if (test) args.push(caps.localFlag);
    // Rook prints "  SC-004: judging" lines while it works; they feed the check's live progress.
    const onStderrLine = onProgress
      ? (line) => {
          const m = line.match(/^\s*([A-Za-z]+-\d+):\s+([a-z][a-z _-]*)\s*$/);
          if (m) onProgress(m[1], m[2].trim());
        }
      : undefined;
    const r = await this.call(args, { onStderrLine });
    return { code: r.code, doc: parseJsonDocument(r.stdout), stderr: r.stderr };
  }

  /** `rook ci --json` (RGA-022); returns the parsed rook.ci.v1 document (or null) and the exit code. */
  async ci({ onProgress, ...opts }) {
    const caps = await this.capabilities();
    const onStderrLine = onProgress
      ? (line) => {
          const m = line.match(/^\s*([A-Za-z]+-\d+):\s+([a-z][a-z _-]*)\s*$/);
          if (m) onProgress(m[1], m[2].trim());
        }
      : undefined;
    const r = await this.call(ciArgs({ ...opts, grants: this.grants, localFlag: caps.localFlag }), { onStderrLine });
    return { code: r.code, doc: parseJsonDocument(r.stdout), stderr: r.stderr };
  }

  async report(runId) {
    const r = await this.call(['report', runId, '--json']);
    return { code: r.code, doc: parseJsonDocument(r.stdout), stderr: r.stderr };
  }

  explore() {
    return this.must(['explore', '.', ...this.grants], 'rook explore');
  }

  generate({ total, klass, instruction } = {}) {
    const args = ['generate', ...this.grants];
    if (total) args.push('--total', String(total));
    if (klass) args.push('--class', klass);
    // Free text after -- goes to the planner and writers (RGA-002: what the PR changed).
    if (instruction) args.push('--', instruction);
    return this.must(args, 'rook generate');
  }
}

/** A credit balance anywhere in the plan document: the first number under a key naming a balance or what remains. */
export function findBalance(doc, depth = 0) {
  if (!doc || typeof doc !== 'object' || depth > 4) return null;
  for (const [key, value] of Object.entries(doc)) {
    if (typeof value === 'number' && /balance|remaining|available/i.test(key)) return value;
  }
  for (const value of Object.values(doc)) {
    const found = typeof value === 'object' ? findBalance(value, depth + 1) : null;
    if (found !== null) return found;
  }
  return null;
}

// The CLI starts the agent's hooks from repository code, so it must not inherit
// this action's credentials: the workflow token, the OIDC request token that
// can mint tokens for the Rook app, or the Actions runtime token.
const WITHHELD = /^(ROOK_IN_|ROOK_RESULTS_TOKEN$|ACTIONS_ID_TOKEN_REQUEST_|ACTIONS_RUNTIME_|ACTIONS_CACHE_URL$|ACTIONS_RESULTS_URL$|GITHUB_TOKEN$|INPUT_GITHUB-TOKEN$)/;

export function childEnv(extra = {}, base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) if (!WITHHELD.test(key)) env[key] = value;
  return { ...env, ...extra };
}

// Rook ends errors with a "Diagnostic ID … Log …" footer; the cause is above it.
const FOOTER = /^(Diagnostic ID|Error: .*Diagnostic ID|Run rook export logs|Log:)/;

export function cause(text) {
  const lines = (text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !FOOTER.test(l) && !/^(sync|agent|project) ok$/.test(l));
  if (!lines.length) return null;
  const detail = lines.slice(-3).join(' ');
  const id = (text ?? '').match(/Diagnostic ID: ([0-9a-f-]{36})/)?.[1];
  return id ? `${detail} (diagnostic ${id})` : detail;
}
