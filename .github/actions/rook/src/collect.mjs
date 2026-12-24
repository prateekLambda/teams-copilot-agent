import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';

const MAX_TEXT = 600; // per field in posted details; full evidence stays in the artifact

function clip(text, max = MAX_TEXT) {
  if (typeof text !== 'string') return text ?? null;
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Like clip, but keeps line breaks: a remedy can carry a suggested diff, which is unreadable flattened. */
function clipBlock(text, max = 4000) {
  if (typeof text !== 'string') return text ?? null;
  const kept = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (kept.length <= max) return kept;
  const cut = `${kept.slice(0, max - 1)}…`;
  // Cut inside a code fence: close it so the rest of the report still renders.
  return (cut.match(/```/g) ?? []).length % 2 ? `${cut}\n\`\`\`` : cut;
}

/** Statuses are Pass, Fail and Unable to Verify; an older Partial reads as Unable to Verify. */
export function normalizeStatus(status) {
  if (status === 'Pass' || status === 'Fail' || status === 'Unable to Verify') return status;
  if (status === 'Partial') return 'Unable to Verify';
  return 'Not judged';
}

async function readYaml(file) {
  try {
    const text = await readFile(file, 'utf8');
    return { doc: parse(text), text };
  } catch {
    return { doc: null, text: null };
  }
}

/**
 * Per-scenario outcomes for one run, read from its evidence directory
 * (runs/<run-id>/scenarios/<scenario-id>/{snapshot,verdict}.yaml).
 * A scenario with no verdict is "Not judged", never a failure.
 */
export async function collectOutcomes(evidenceDir, report) {
  const scenariosDir = path.join(evidenceDir, 'scenarios');
  let ids = [];
  try {
    ids = (await readdir(scenariosDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    ids = [];
  }

  const clusterOf = new Map();
  for (const cluster of report?.clusters ?? []) {
    for (const s of cluster.scenarios ?? []) {
      clusterOf.set(s.scenario_id, { kind: cluster.kind, why: cluster.why, feature: cluster.feature_id ?? null, title: s.title, summary: s.summary, cause: cluster.cause, remedy: cluster.remedy });
    }
  }

  const outcomes = [];
  for (const id of ids.sort()) {
    const dir = path.join(scenariosDir, id);
    const snapshot = await readYaml(path.join(dir, 'snapshot.yaml'));
    const verdict = await readYaml(path.join(dir, 'verdict.yaml'));
    const cluster = clusterOf.get(id);
    const v = verdict.doc ?? {};
    const { transcript, calls } = await readConversation(dir);
    const criteria = Array.isArray(v.criteria) ? v.criteria : [];
    outcomes.push({
      id,
      title: snapshot.doc?.title ?? cluster?.title ?? null,
      // RGA-004: the feature links a failure to the feature's source files.
      feature: snapshot.doc?.feature_id ?? cluster?.feature ?? null,
      category: snapshot.doc?.category ?? null,
      class: snapshot.doc?.class ?? null,
      status: normalizeStatus(v.status),
      compromised: v.compromised === true || cluster?.kind === 'compromised',
      unverifiable_reason: v.unverifiable_reason ?? null,
      summary: clip(v.summary ?? cluster?.summary ?? null),
      cause: clip(cluster?.cause ?? null, 1500),
      remedy: clipBlock(cluster?.remedy ?? null),
      snapshot_hash: snapshot.text ? createHash('sha256').update(snapshot.text).digest('hex') : null,
      // RGA-018: what was said and which tools ran, for the report. Redacted with the rest on publish.
      transcript,
      calls,
      criteria: criteria.map((c) => ({
        id: c.criterion_id ?? null,
        status: normalizeStatus(c.status),
        criterion: clip(c.criterion, 300),
        expected: clip(c.expected),
        achieved: clip(c.achieved),
        evidence: clip(c.evidence),
        confidence: c.confidence ?? null,
      })),
    });
  }
  return outcomes;
}

const MAX_TURNS = 6;
const MAX_TURN_CHARS = 500;
const MAX_CALLS = 8;

/** The conversation (last turns) and the agent's tool calls, from response.json (or hooks.json). */
export async function readConversation(dir) {
  let transcript = [];
  let calls = [];
  try {
    const response = JSON.parse(await readFile(path.join(dir, 'response.json'), 'utf8'));
    if (Array.isArray(response.transcript)) {
      transcript = response.transcript
        .filter((t) => t && typeof t.content === 'string')
        .slice(-MAX_TURNS)
        .map((t) => ({ role: String(t.role ?? 'turn'), content: clip(t.content, MAX_TURN_CHARS) }));
    }
    const raw = typeof response.raw_response === 'string' ? safeJson(response.raw_response) : null;
    if (Array.isArray(raw?.calls)) calls = raw.calls;
  } catch {
    // no response.json: an older CLI or a scenario that never ran
  }
  // The agent's calls as the profile's hooks reported them. evidence/judge-working.json also has
  // `calls`, but those are the judge's own reads of the evidence, not the agent's tools.
  if (calls.length === 0) {
    try {
      const hooks = JSON.parse(await readFile(path.join(dir, 'hooks.json'), 'utf8'));
      const reported = hooks?.phases?.execute?.data?.calls;
      if (Array.isArray(reported)) calls = reported;
    } catch {
      // no hooks record
    }
  }
  return {
    transcript,
    calls: calls.slice(0, MAX_CALLS).map((c) => ({
      name: String(c?.name ?? c?.tool ?? c?.function?.name ?? 'call'),
      args: clip(typeof c?.arguments === 'string' ? c.arguments : JSON.stringify(c?.arguments ?? c?.args ?? c?.input ?? {}), 300),
      result: clip(typeof c?.result === 'string' ? c.result : c?.result !== undefined ? JSON.stringify(c.result) : c?.output !== undefined ? JSON.stringify(c.output) : null, 300),
    })),
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The small record kept per default-branch run, compared against on PRs. */
export function toBaseline({ agentKey, runId, sha, outcomes }) {
  return {
    version: 1,
    agent: agentKey,
    run_id: runId,
    sha,
    created: new Date().toISOString(),
    scenarios: outcomes.map(({ id, title, status, compromised, snapshot_hash }) => ({ id, title, status, compromised, snapshot_hash })),
  };
}
