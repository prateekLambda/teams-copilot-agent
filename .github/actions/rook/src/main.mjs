import { appendFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { testmuLink } from './testmu.mjs';
import { checkCi } from './ci.mjs';
import { collectOutcomes, toBaseline } from './collect.mjs';
import { compare } from './compare.mjs';
import { exec } from './exec.mjs';
import { checkReport, checkRun, decide, headline } from './gate.mjs';
import { GitHub, oidcToken, postToApp, readContext } from './github.mjs';
import { agentKey, discoverAgents, formatAgentRefs, impactedAgents, parseAgentRefs } from './impact.mjs';
import { existsSync } from 'node:fs';
import { findLiteralSecrets, findMachinePaths } from './profilecheck.mjs';
import { collectSecretValues, makeRedactor, redactDeep } from './redact.mjs';
import { Rook } from './rook.mjs';
import { filtersScenarios, parseSelection, readScenarioMeta, resolveSelection, selectionForAgent, selectionNote } from './select.mjs';
import { clipBody, renderNotice, renderRun, STICKY_MARKER } from './summary.mjs';
import { readConfigFiles } from './tree.mjs';

const env = process.env;
const input = (name, fallback = '') => {
  const value = env[`ROOK_IN_${name.toUpperCase().replace(/-/g, '_')}`];
  return value === undefined || value === '' ? fallback : value.trim();
};
const flag = (name, fallback) => {
  const value = input(name, String(fallback)).toLowerCase();
  return value === 'true' || value === 'yes' || value === '1';
};
const lines = (name) => input(name).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
const tmpRoot = () => env.RUNNER_TEMP || path.join(process.cwd(), '.rook-tmp');
const BASELINE_ARTIFACT = 'rook-baseline';

function log(message) {
  process.stderr.write(`rook-action: ${message}\n`);
}

async function setOutput(name, value) {
  if (!env.GITHUB_OUTPUT) return;
  await appendFile(env.GITHUB_OUTPUT, `${name}<<__ROOK__\n${value ?? ''}\n__ROOK__\n`);
}

async function stepSummary(markdown) {
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

function mask(value) {
  // GitHub then hides the value in this job's log, too.
  if (value) process.stdout.write(`::add-mask::${value}\n`);
}

/** Copy a run's evidence for upload, redacting every text file on the way. */
async function stageEvidence(sourceDir, target, redact) {
  await rm(target, { recursive: true, force: true });
  await mkdir(path.dirname(target), { recursive: true });
  await cp(sourceDir, target, { recursive: true });
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        const buffer = await readFile(full);
        if (buffer.includes(0)) continue; // binary
        const text = buffer.toString('utf8');
        const clean = redact(text);
        if (clean !== text) await writeFile(full, clean);
      }
    }
  }
  await walk(target);
}

/** The default branch's baselines: one artifact holding <agent-key>.json per agent. */
async function loadBaselines(gh, branch) {
  if (!gh || !branch) return null;
  try {
    const artifact = await gh.latestArtifact(BASELINE_ARTIFACT, branch);
    if (!artifact) return null;
    const dir = path.join(tmpRoot(), 'rook-baseline-download');
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const zip = path.join(dir, 'baseline.zip');
    await gh.downloadArtifact(artifact, zip);
    const unzip = await exec('unzip', ['-o', '-q', zip, '-d', dir]);
    if (unzip.code !== 0) throw new Error('unzip failed');
    return dir;
  } catch (error) {
    log(`no usable baseline from ${branch}: ${error.message}`);
    return null;
  }
}

async function readBaseline(dir, key) {
  if (!dir) return null;
  try {
    return JSON.parse(await readFile(path.join(dir, `${key}.json`), 'utf8'));
  } catch {
    return null;
  }
}

/** Sign in from LT_USERNAME/LT_ACCESS_KEY, or trade this job's OIDC token for them. */
async function credentials() {
  if (env.LT_USERNAME && env.LT_ACCESS_KEY) return {};
  const exchange = input('token-exchange-url');
  if (!exchange) {
    throw new Error('no Rook credentials: set LT_USERNAME and LT_ACCESS_KEY from repository secrets, or token-exchange-url for OIDC sign-in');
  }
  const token = await oidcToken(input('token-exchange-audience', 'rook'));
  const response = await fetch(exchange, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'rook-action' },
    body: JSON.stringify({ token }),
  });
  if (!response.ok) {
    // 403 names what is not linked and where an admin links it; show that, not just the status.
    const detail = await response.json().then((b) => b?.error).catch(() => null);
    throw new Error(`OIDC sign-in refused (${response.status})${detail ? `: ${String(detail).slice(0, 300)}` : ''}`);
  }
  const body = await response.json();
  if (!body.username || !body.access_key) throw new Error('OIDC token exchange returned no username/access_key');
  mask(body.access_key);
  const expires = Date.parse(body.expires_at ?? '');
  if (!Number.isFinite(expires)) log('the token exchange gave no expires_at; credentials should be short-lived');
  else if (expires - Date.now() > 65 * 60_000) log(`warning: the exchanged credentials last until ${body.expires_at}, more than an hour`);
  return { LT_USERNAME: body.username, LT_ACCESS_KEY: body.access_key };
}

async function changedFiles(gh, prNumber) {
  const files = [];
  for (let page = 1; page <= 30; page++) {
    const batch = await gh.request('GET', `/repos/${gh.repository}/pulls/${prNumber}/files?per_page=100&page=${page}`);
    for (const f of batch) {
      files.push(f.filename);
      if (f.previous_filename) files.push(f.previous_filename);
    }
    if (batch.length < 100) break;
  }
  return files;
}

const sumTotals = (results) => {
  const keys = ['planned', 'executed', 'passed', 'failed', 'unverifiable', 'unjudged', 'not_run', 'unrunnable'];
  const total = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const r of results) if (r.rep) for (const k of keys) total[k] += r.rep.totals[k] ?? 0;
  return total;
};

/** How a scenario moved against the base branch: regression, fixed, stable, new, or null without a baseline. */
function changeOf(cmp, id) {
  if (!cmp) return null;
  if (cmp.newly_failing.some((e) => e.id === id)) return 'regression';
  if (cmp.fixed.some((e) => e.id === id)) return 'fixed';
  if (cmp.added.includes(id)) return 'new';
  return 'stable';
}

/** The comparison across agents, for the app: available only when every agent that ran had a baseline. */
function summarizeComparison(ran) {
  if (ran.length === 0 || ran.some((r) => !r.comparison)) return { available: false };
  const pick = (key) => ran.flatMap((r) => r.comparison[key].map((e) => ({ id: e.id, agent: r.label, title: e.title ?? null, before: e.before, after: e.after })));
  return { available: true, newly_failing: pick('newly_failing'), fixed: pick('fixed'), newly_compromised: pick('newly_compromised') };
}

/** One comment for several agents: a roll-up table, then each agent's section. */
function renderMulti(results, runUrl) {
  const totals = sumTotals(results);
  const failed = results.some((r) => r.conclusion === 'failure');
  const lines = [
    STICKY_MARKER,
    `## ${failed ? '❌' : results.every((r) => r.conclusion === 'neutral') ? '⚪' : '✅'} Rook — ${headline(totals)} across ${results.length} agents`,
    '',
    '| Agent | Pass | Fail | Unable to verify | Result |',
    '| --- | ---: | ---: | ---: | --- |',
    ...results.map((r) =>
      r.rep
        ? `| ${r.label} | ${r.rep.totals.passed} | ${r.rep.totals.failed} | ${r.rep.totals.unverifiable} | ${r.conclusion === 'failure' ? '❌' : '✅'} |`
        : `| ${r.label} | — | — | — | ${r.conclusion === 'neutral' ? '⚪' : '❌'} ${r.title} |`,
    ),
    '',
    ...results.map((r) => r.section),
  ];
  if (runUrl) lines.push('', `<sub>[Evidence and logs](${runUrl})</sub>`);
  return clipBody(lines.join('\n'));
}

async function main() {
  const ctx = await readContext();
  const workdir = path.resolve(input('working-directory', '.'));
  const prNumber = Number(input('pr-number')) || ctx.prNumber;
  const appUrl = input('app-url');
  const checkRunId = Number(input('check-run-id')) || null;
  const failJob = flag('fail-job', true);
  const gh = input('github-token') ? new GitHub({ token: input('github-token'), apiUrl: ctx.apiUrl, repository: ctx.repository }) : null;

  let mode = input('mode', 'auto');
  // A push or a scheduled run on the default branch records the baseline PRs compare with.
  if (mode === 'auto') mode = ctx.eventName === 'push' || ctx.eventName === 'schedule' ? 'baseline' : 'run';
  const record = input('record', 'auto');
  const recorded = record === 'always' || (record === 'auto' && mode === 'baseline');

  let redact = (text) => text;

  async function toApp(payload) {
    await postToApp({ appUrl, audience: input('app-audience', 'rook-github-app'), payload: redactDeep(payload, redact) });
  }

  /** Report a result everywhere it should go, redacted. */
  async function publish({ kind, conclusion, title, body, extra = {} }) {
    const safeBody = redact(body);
    await stepSummary(safeBody);
    await setOutput('conclusion', conclusion);
    if (appUrl) {
      try {
        await toApp({
          kind,
          conclusion,
          title,
          summary: safeBody,
          check_run_id: checkRunId,
          pr_number: prNumber || null,
          comment_id: Number(input('comment-id')) || null,
          head_sha: input('head-sha') || ctx.sha,
          workflow_run_url: ctx.runUrl,
          // For the App's run history and scheduled-regression issues.
          trigger: env.GITHUB_EVENT_NAME ?? null,
          ref: env.GITHUB_REF_NAME ?? null,
          mode,
          ...extra,
        });
        return;
      } catch (error) {
        log(`${error.message}; falling back to a comment from the workflow token`);
      }
    }
    if (gh && prNumber && flag('comment', true)) {
      try {
        await gh.upsertStickyComment(prNumber, safeBody);
      } catch (error) {
        log(`could not comment on #${prNumber}: ${error.message} (does the job have pull-requests: write?)`);
      }
    }
  }

  /**
   * RGA-009: forward the CLI's per-scenario progress to the App's check, at most every 15 seconds.
   * Best effort: a failed progress call never affects the run.
   */
  function progressReporter(label, expected) {
    if (!appUrl || !checkRunId) return undefined;
    const phases = new Map();
    let last = 0;
    let inFlight = false;
    return (id, phase) => {
      phases.set(id, phase);
      const now = Date.now();
      if (inFlight || now - last < Number(env.ROOK_PROGRESS_INTERVAL_MS ?? 15000)) return;
      last = now;
      inFlight = true;
      const done = [...phases.values()].filter((p) => /^(judged|done|passed|failed|complete)/.test(p)).length;
      const lines = [...phases.entries()].map(([sid, p]) => `- \`${sid}\` ${p}`);
      toApp({
        kind: 'progress', conclusion: 'neutral', title: 'Running',
        summary: [`**${label}**: ${phases.size}${expected ? ` of ${expected}` : ''} scenario${phases.size === 1 ? '' : 's'} started${done ? `, ${done} done` : ''}.`, '', ...lines.slice(-30)].join('\n'),
        check_run_id: checkRunId, pr_number: prNumber || null, comment_id: null, workflow_run_url: ctx.runUrl,
      }).catch(() => undefined).finally(() => { inFlight = false; });
    };
  }

  const notice = (kind, conclusion, title, body) => publish({ kind, conclusion, title, body: renderNotice({ title, conclusion, body, runUrl: ctx.runUrl }) });

  try {
    return await execute();
  } catch (error) {
    // Publish errors too, so an app check run never stays "in progress".
    const message = error?.message ?? String(error);
    process.stdout.write(`::error::${redact(message)}\n`);
    await notice('error', 'failure', 'error', message);
    return 1;
  }

  /** Which agents this job runs: given, discovered and narrowed to the PR's changes, or the current selection. */
  async function resolveAgents() {
    const given = input('agents');
    const discovered = await discoverAgents(workdir);
    if (given === 'all') return discovered;
    if (given) return parseAgentRefs(given);
    if (input('agent-id')) return [{ root: '', id: input('agent-id') }];
    if (discovered.length === 0) return [{ root: '', id: null }]; // no tree found: use the committed selection
    if (mode === 'run' && prNumber && gh) {
      const impacted = impactedAgents(discovered, await changedFiles(gh, prNumber));
      for (const a of impacted) log(`${a.id}: touched by ${a.reasons.slice(0, 3).join(', ')}${a.reasons.length > 3 ? ', …' : ''}`);
      return impacted;
    }
    return discovered;
  }

  async function execute() {
    if (ctx.isFork) {
      await notice('skipped', 'neutral', 'skipped: pull request from a fork',
        'GitHub does not give repository secrets to workflows run for forks, so Rook cannot sign in or reach the agent. A maintainer can run the same commit from a branch in this repository.');
      return 0;
    }

    const grants = lines('allow').flatMap((rule) => ['--allow', rule]);
    if (flag('approve-tool-calls', false)) grants.push('--yes');
    if (grants.length === 0) {
      throw new Error('no tool grants: review what the agent under test can do, then set approve-tool-calls: true or list allow rules');
    }

    const agents = await resolveAgents();
    if (agents.length === 0) {
      await notice('skipped', 'neutral', 'no agent affected', 'This change does not touch any file an agent tracks (`source.tracks` in its agent.yaml) or its part of the Rook tree, so nothing ran and no credits were spent. Comment `@rook run` to run anyway.');
      return 0;
    }
    const roots = [...new Set(agents.map((a) => a.root))];

    // Secrets and the profile check come before anything runs or is posted.
    const configFiles = [];
    for (const root of roots) {
      for (const f of await readConfigFiles(path.join(workdir, root))) configFiles.push({ ...f, file: root ? `${root}/${f.file}` : f.file });
    }
    const found = findLiteralSecrets(configFiles);
    const secretValues = collectSecretValues({ extraNames: lines('redact-env'), profileTexts: configFiles.map((f) => f.text) });
    const signIn = await credentials();
    secretValues.push(...Object.values(signIn).filter((v) => v && v.length >= 6));
    secretValues.forEach(mask);
    redact = makeRedactor(secretValues);
    if (found.length > 0) {
      const where = found.map((f) => `- \`${f.file}:${f.line}\` looks like a ${f.kind}`).join('\n');
      await notice('error', 'failure', 'refused: a profile contains a literal secret',
        `Reference secrets as \`\${VAR}\` and supply them from GitHub secrets or your vault. Nothing ran.\n\n${where}\n\nRotate any real credential that was committed.`);
      return 1;
    }

    const elsewhere = findMachinePaths(configFiles, existsSync);
    if (elsewhere.length > 0) {
      const where = elsewhere.slice(0, 10).map((f) => `- \`${f.file}:${f.line}\` points at \`${f.path}\``).join('\n');
      await notice('error', 'failure', 'refused: a profile points at files on another machine',
        `These paths do not exist on this runner, so the profile's hooks cannot start. Use paths relative to the repository, or regenerate the profile in a workflow step before Rook runs. Nothing ran.\n\n${where}`);
      return 1;
    }

    if (appUrl && checkRunId) {
      // Moves the app's check from queued to in progress, linked to this run.
      let cancelled = false;
      await toApp({ kind: 'started', conclusion: 'neutral', title: 'Running', summary: `Running ${formatAgentRefs(agents) || 'the selected agent'}.`, check_run_id: checkRunId, pr_number: prNumber || null, comment_id: null, workflow_run_url: ctx.runUrl })
        .catch((error) => {
          // 409: the check is already complete: superseded by a newer commit or cancelled. Spend nothing.
          if (error.status === 409) cancelled = true;
          else log(`could not mark the check in progress: ${error.message}`);
        });
      if (cancelled) {
        log('the Rook check was cancelled or superseded before this run started; nothing ran');
        await setOutput('conclusion', 'cancelled');
        return 0;
      }
    }

    const rookFor = (root) => new Rook({ cwd: path.join(workdir, root), env: signIn, grants });
    const version = await rookFor('').version();
    if (!version) throw new Error('the rook CLI is not installed or did not start');
    log(`Rook CLI ${version} · mode ${mode} · ${recorded ? 'recorded upstream' : 'test run'} · ${agents.length} agent${agents.length === 1 ? '' : 's'}`);
    for (const root of roots) if (input('project-id')) await rookFor(root).useProject(input('project-id'));

    if (mode === 'generate') return generate({ ctx, roots, rookFor, gh, prNumber, publish });
    if (recorded) {
      for (const root of roots) {
        // sync can refuse until each agent's hooks are approved on this runner.
        if (flag('approve-profiles', true)) {
          for (const a of agents.filter((x) => x.root === root)) {
            if (a.id) await rookFor(root).useAgent(a.id); // no id: the committed selection
            await rookFor(root).approveProfiles();
          }
        }
        await rookFor(root).sync();
      }
    }

    const baselineDir = mode === 'run' ? await loadBaselines(gh, input('base-ref') || ctx.baseRef) : null;
    const evidenceRoot = path.join(tmpRoot(), 'rook-evidence');
    const baselineOut = path.join(tmpRoot(), 'rook-baseline');
    const results = [];
    for (const agent of agents) results.push(await runAgent(agent, rookFor(agent.root), baselineDir, evidenceRoot, baselineOut, agents.length > 1));

    const ran = results.filter((r) => r.rep);
    // Neutral only when no agent ran and none failed: e.g. a suite that matched nothing.
    const conclusion = results.some((r) => r.conclusion === 'failure') ? 'failure' : results.every((r) => r.conclusion === 'neutral') ? 'neutral' : 'success';
    const totals = sumTotals(results);
    await setOutput('run-id', ran.map((r) => r.runId).join(','));
    await setOutput('passed', totals.passed);
    await setOutput('failed', totals.failed);
    await setOutput('unverifiable', totals.unverifiable);
    if (ran.length) {
      await setOutput('evidence-path', evidenceRoot);
      await setOutput('evidence-name', `rook-evidence-${ctx.runId}`);
    }
    if (mode === 'baseline' && ran.length) await setOutput('baseline-path', baselineOut);

    const single = results.length === 1 ? results[0] : null;
    await publish({
      kind: ran.length || conclusion === 'neutral' ? 'run' : 'error',
      conclusion,
      title: single?.title ?? `${headline(totals)} across ${results.length} agents`,
      body: single ? single.body : renderMulti(results, ctx.runUrl),
      extra: {
        run_id: ran.map((r) => r.runId).join(',') || null,
        totals,
        credits: ran.reduce((n, r) => n + (r.credits ?? 0), 0),
        balance: ran.length ? await rookFor(agents[0].root).creditBalance().catch(() => null) : null,
        suite: parseSelection(input('selection')).suite ?? null,
        agents: results.map((r) => ({ agent: r.label, run_id: r.runId ?? null, conclusion: r.conclusion })),
        // Kept by the app so `@rook explain <id>` answers without a new run.
        scenarios: ran.flatMap((r) => r.outcomes.filter((o) => o.status !== 'Pass' || o.compromised).map((o) => ({ ...o, agent: r.label }))).slice(0, 100),
        // For the app's gate policy and the check's scenario table.
        outcomes: ran.flatMap((r) => r.outcomes.map((o) => ({ id: o.id, agent: r.label, title: o.title ?? null, status: o.status, compromised: Boolean(o.compromised), change: changeOf(r.comparison, o.id) }))).slice(0, 300),
        comparison: summarizeComparison(ran),
        errors: results.filter((r) => !r.rep && r.conclusion === 'failure').length,
        // For the App's comment: Rook's one-line verdict, how the scenarios were picked, and how many could have run.
        headline: single?.headline ?? null,
        selection_note: results.map((r) => (r.note ? (single ? r.note : `${r.label}: ${r.note}`) : null)).filter(Boolean).join(' · ') || null,
        fail_on_unverifiable: flag('fail-on-unverifiable', false),
        // The run on TestMu AI (recorded runs) or the agent's runs there: PR runs stay on the runner.
        testmu_url: single?.testmu?.url ?? null,
        testmu_label: single?.testmu?.label ?? null,
        runnable: ran.length && ran.every((r) => typeof r.runnable === 'number') ? ran.reduce((n, r) => n + r.runnable, 0) : null,
      },
    });
    return conclusion === 'failure' && (failJob || ran.length === 0) ? 1 : 0;
  }

  /** Run one agent end to end; never throws, so one agent's error doesn't hide the others' results. */
  async function runAgent(agent, rook, baselineDir, evidenceRoot, baselineOut, embedded) {
    const key = agentKey(agent);
    let label = agent.id ?? 'agent';
    const failed = (title, problem, runId = null) => ({
      label,
      runId,
      conclusion: 'failure',
      title,
      body: renderNotice({ title: embedded ? `${label}: ${title}` : title, conclusion: 'failure', body: `${problem}.`, runUrl: ctx.runUrl }),
      section: `### ❌ ${label} — ${title}\n\n${problem}.\n`,
    });
    try {
      if (agent.id) await rook.useAgent(agent.id);
      if (flag('approve-profiles', true)) await rook.approveProfiles();
      let only = input('only');
      const selection = selectionForAgent(parseSelection(input('selection')), agent);
      let note = selectionNote(selection, null);
      let klass = input('class');
      // Explicit IDs win: QA can try a scenario before approving it.
      if (!only && filtersScenarios(selection)) {
        const runnable = await rook.runnableScenarioIds();
        if (!runnable) return failed('scenarios could not be listed', '`rook scenarios list --json` gave no list, so the suite could not be resolved');
        const resolved = resolveSelection(runnable, await readScenarioMeta(rook.cwd, agent.id), selection, klass);
        note = selectionNote(selection, resolved);
        log(`${label}: ${note.replace(/\*\*|`/g, '')}`);
        if (resolved.ids.length === 0) {
          const what = selection.suite ? `suite ${selection.suite}` : 'this selection';
          const why = resolved.unapproved ? `: ${resolved.unapproved} match but none is approved for CI. Approve them with \`@rook approve <id>\`` : '';
          return {
            label,
            runId: null,
            conclusion: 'neutral',
            title: `no scenarios in ${what}`,
            body: renderNotice({ title: embedded ? `${label}: no scenarios in ${what}` : `no scenarios in ${what}`, conclusion: 'neutral', body: `No runnable scenario of **${label}** is in ${what}${why}. Nothing ran and no credits were spent.`, runUrl: ctx.runUrl }),
            section: `### ⚪ ${label} — no scenarios in ${what}\n\nNothing ran${why}.\n`,
          };
        }
        only = resolved.ids.join(',');
        klass = ''; // already applied
      }
      const maxScenarios = Number(input('max-scenarios')) || 0;
      if (maxScenarios > 0) {
        const ids = only ? only.split(',') : await rook.runnableScenarioIds();
        if (ids && ids.length > maxScenarios) {
          only = ids.slice(0, maxScenarios).join(',');
          log(`${label}: max-scenarios ${maxScenarios}, running ${only}`);
          note = [note, `capped at ${maxScenarios} by max-scenarios`].filter(Boolean).join(' · ');
        }
      }
      const runName = `gh-${ctx.runId}${prNumber ? `-pr${prNumber}` : ''}`;
      const caps = await rook.capabilities();
      let runId, rep, evidenceDir, outcomes, decision, comparison, credits;
      if (caps.ci && env.ROOK_CI !== 'off') {
        // RGA-022: Rook runs, gates and compares; the Action only reports.
        const base = mode === 'run' ? await readBaseline(baselineDir, key) : null;
        let baselineFile = null;
        if (base) {
          baselineFile = path.join(tmpRoot(), `rook-baseline-${key}.json`);
          await writeFile(baselineFile, JSON.stringify(base));
        }
        const ci = await rook.ci({
          name: runName,
          concurrency: Number(input('concurrency', '3')) || 3,
          only,
          klass,
          profile: selection.profile,
          category: input('category'),
          tag: input('tag'),
          test: !recorded,
          failOnUnverifiable: flag('fail-on-unverifiable', false),
          baseline: baselineFile,
          onProgress: progressReporter(label, only ? only.split(',').length : null),
        });
        const ciCheck = checkCi(ci.doc);
        if (!ciCheck.valid) return failed('rook ci did not complete', `${ciCheck.problem}. An incomplete result is never treated as a pass`, ci.doc?.run_id ?? null);
        ({ run_id: runId, report: rep, credits } = ci.doc);
        // Optional lists default to empty, so the report renders the same as from the Action's own collection.
        outcomes = ci.doc.outcomes.map((o) => ({ title: null, compromised: false, summary: null, cause: null, remedy: null, feature: null, transcript: [], calls: [], ...o, criteria: o.criteria ?? [] }));
        evidenceDir = path.resolve(rook.cwd, ci.doc.dir);
        decision = ci.doc.gate;
        comparison = mode === 'run' && ci.doc.comparison ? { base_run_id: null, base_sha: null, redefined: [], ...ci.doc.comparison } : null;
        label = rep.agent_id ?? label;
        if (recorded) await rook.runsSync();
      } else {
        const run = await rook.run({
          name: runName,
          concurrency: Number(input('concurrency', '3')) || 3,
          only,
          klass,
          profile: selection.profile,
          onProgress: progressReporter(label, only ? only.split(',').length : null),
          category: input('category'),
          tag: input('tag'),
          test: !recorded,
        });
        const runCheck = checkRun(run.doc);
        if (!runCheck.complete) {
          const title = runCheck.nothingRan ? 'no run: refused before anything ran' : runCheck.halted ? 'incomplete run' : 'run did not complete';
          return failed(title, runCheck.problem, run.doc?.run_id ?? null);
        }
        runId = run.doc.run_id;
        credits = run.doc.credits;
        if (recorded) await rook.runsSync();
        const report = await rook.report(runId);
        const reportCheck = checkReport(report.doc, runId);
        if (!reportCheck.valid) return failed('report could not be read', `${reportCheck.problem}. A malformed report is never treated as a pass`, runId);
        rep = report.doc.report;
        label = rep.agent_id ?? label;
        evidenceDir = path.resolve(rook.cwd, report.doc.dir);
        outcomes = await collectOutcomes(evidenceDir, rep);
        decision = decide(rep, { failOnUnverifiable: flag('fail-on-unverifiable', false) });
        comparison = mode === 'run' ? compare(await readBaseline(baselineDir, key), outcomes) : null;
      }
      const testmu = await testmuLink(evidenceDir, env.ROOK_CLOUD_URL || 'https://rook.lambdatest.com');
      const args = { report: rep, runCredits: credits, decision, outcomes, comparison, runUrl: ctx.runUrl, agentLabel: label, recorded, note, baseRef: input('base-ref') || ctx.baseRef || null, testmuUrl: testmu?.url ?? null, testmuLabel: testmu?.label ?? null };
      // For the App's comment: "Why these 6 of 14 scenarios".
      const runnable = mode === 'run' ? ((await rook.runnableScenarioIds().catch(() => null))?.length ?? null) : null;

      await stageEvidence(evidenceDir, path.join(evidenceRoot, key, runId), redact);
      if (mode === 'baseline') {
        await mkdir(baselineOut, { recursive: true });
        await writeFile(path.join(baselineOut, `${key}.json`), JSON.stringify(toBaseline({ agentKey: key, runId, sha: ctx.sha, outcomes }), null, 2));
      }
      return {
        label,
        runId,
        rep,
        outcomes,
        comparison,
        credits,
        conclusion: decision.conclusion,
        title: headline(rep.totals),
        headline: typeof rep.headline === 'string' ? rep.headline : null,
        testmu,
        note: note || null,
        runnable,
        body: renderRun(args),
        section: renderRun({ ...args, embedded: true }),
      };
    } catch (error) {
      return failed('error', error?.message ?? String(error));
    }
  }
}

/** `@rook generate`: write scenarios for the agents and propose them as a PR into the branch. */
async function generate({ ctx, roots, rookFor, gh, prNumber, publish }) {
  for (const root of roots) {
    const rook = rookFor(root);
    await rook.explore();
    // Without a terminal, generate needs --total (rook 0.1.30+).
    const instruction = parseSelection(input('selection')).instruction;
    if (instruction) log(`generate: instruction from the pull request (${instruction.length} characters)`);
    await rook.generate({ total: Number(input('generate-total')) || 10, klass: input('class') || undefined, instruction });
  }
  const workdir = path.resolve(input('working-directory', '.'));
  const trees = roots.map((root) => path.join(root, '.testmuai', 'rook'));
  const git = (...args) => exec('git', args, { cwd: workdir });
  const status = await git('status', '--porcelain', '--', ...trees);
  if (!status.stdout.trim()) {
    await publish({ kind: 'generate', conclusion: 'neutral', title: 'no new scenarios', body: renderNotice({ title: 'no new scenarios', body: 'Rook explored the agent and found nothing new to cover.', runUrl: ctx.runUrl }) });
    return 0;
  }
  const headRef = input('head-ref') || env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME;
  const branch = `rook/scenarios-pr-${prNumber || 'x'}-${ctx.runId}`;
  await git('config', 'user.name', 'rook[bot]');
  await git('config', 'user.email', 'rook[bot]@users.noreply.github.com');
  await git('checkout', '-b', branch);
  await git('add', '--', ...trees);
  const commit = await git('commit', '-m', `Add Rook scenarios for #${prNumber}`);
  const push = commit.code === 0 ? await git('push', 'origin', `HEAD:refs/heads/${branch}`) : commit;
  if (push.code !== 0) throw new Error('could not push the scenarios branch (does the job have contents: write?)');

  let link = `${ctx.serverUrl}/${ctx.repository}/compare/${headRef}...${branch}`;
  try {
    const pr = await gh.request('POST', `/repos/${ctx.repository}/pulls`, {
      title: `Rook scenarios for #${prNumber}`,
      head: branch,
      base: headRef,
      body: `Scenarios written by \`rook generate\` for #${prNumber}. Review them before merging: they define what Rook checks.`,
    });
    link = pr.html_url;
  } catch (error) {
    log(`could not open a PR (${error.message}); linking the comparison instead`);
  }
  await publish({
    kind: 'generate',
    conclusion: 'success',
    title: 'new scenarios proposed',
    body: renderNotice({ title: 'new scenarios proposed', conclusion: 'success', body: `Rook wrote new scenarios for this agent: ${link}`, runUrl: ctx.runUrl }),
    extra: { link },
  });
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch(async (error) => {
    const message = error?.message ?? String(error);
    process.stdout.write(`::error::${message}\n`);
    await stepSummary(renderNotice({ title: 'error', conclusion: 'failure', body: message }));
    await setOutput('conclusion', 'failure');
    process.exitCode = 1;
  });

