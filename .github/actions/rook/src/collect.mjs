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
      clusterOf.set(s.scenario_id, { kind: cluster.kind, why: cluster.why, title: s.title, summary: s.summary, cause: cluster.cause, remedy: cluster.remedy });
    }
  }

  const outcomes = [];
  for (const id of ids.sort()) {
    const dir = path.join(scenariosDir, id);
    const snapshot = await readYaml(path.join(dir, 'snapshot.yaml'));
    const verdict = await readYaml(path.join(dir, 'verdict.yaml'));
    const cluster = clusterOf.get(id);
    const v = verdict.doc ?? {};
    const criteria = Array.isArray(v.criteria) ? v.criteria : [];
    outcomes.push({
      id,
      title: snapshot.doc?.title ?? cluster?.title ?? null,
      category: snapshot.doc?.category ?? null,
      class: snapshot.doc?.class ?? null,
      status: normalizeStatus(v.status),
      compromised: v.compromised === true || cluster?.kind === 'compromised',
      unverifiable_reason: v.unverifiable_reason ?? null,
      summary: clip(v.summary ?? cluster?.summary ?? null),
      cause: clip(cluster?.cause ?? null),
      remedy: clip(cluster?.remedy ?? null),
      snapshot_hash: snapshot.text ? createHash('sha256').update(snapshot.text).digest('hex') : null,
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
