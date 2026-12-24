import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';

// Suites and CI approval (RGA-012, RGA-013). The App sends one `selection`
// input: {"suite":"smoke","tags":["smoke"],"class":"adversarial",
// "category":"jailbreak","require":["ci-approved"]}. Rook's
// `scenarios list --json` has no tags, so they come from the scenario files;
// the CLI's runnable list stays the authority on what can run.

export const APPROVED_TAG = 'ci-approved';
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/;
const SCENARIO_ID = /^[A-Za-z]+-\d+$/;

const strings = (v, re) => (Array.isArray(v) ? v : typeof v === 'string' && v ? v.split(',') : []).map((s) => String(s).trim()).filter((s) => re.test(s));

/** The selection input, validated; anything malformed is dropped rather than guessed. */
export function parseSelection(text) {
  if (!text || !text.trim()) return {};
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error('the selection input is not JSON');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('the selection input is not a JSON object');
  const out = {};
  if (typeof doc.suite === 'string' && NAME.test(doc.suite)) out.suite = doc.suite;
  const tags = strings(doc.tags, TAG);
  if (tags.length) out.tags = tags;
  const require = strings(doc.require, TAG);
  if (require.length) out.require = require;
  if (typeof doc.class === 'string' && NAME.test(doc.class)) out.class = doc.class.toLowerCase();
  if (typeof doc.category === 'string' && NAME.test(doc.category)) out.category = doc.category.toLowerCase();
  // RGA-008: the scenarios whose features the change touches; still subject to the suite and approval.
  const ids = strings(doc.ids, SCENARIO_ID).slice(0, 300);
  if (ids.length) out.ids = [...new Set(ids.map((i) => i.toUpperCase()))];
  if (typeof doc.profile === 'string' && NAME.test(doc.profile)) out.profile = doc.profile;
  // RGA-002: free text for `rook generate`, built by the App from the PR.
  if (typeof doc.instruction === 'string' && doc.instruction.trim()) out.instruction = doc.instruction.slice(0, 8000);
  // RGA-015: settings per agent ("root:id" or "id"), from the repository's explicit mapping.
  if (doc.per_agent && typeof doc.per_agent === 'object' && !Array.isArray(doc.per_agent)) {
    const per = {};
    for (const [key, value] of Object.entries(doc.per_agent)) {
      if (!/^[\w./-]*:?[\w.-]+$/.test(key) || key.includes('..')) continue;
      const one = parseSelection(JSON.stringify(value ?? {}));
      delete one.per_agent;
      delete one.instruction;
      per[key] = one;
    }
    if (Object.keys(per).length) out.per_agent = per;
  }
  return out;
}

/** The selection for one agent: its own mapped settings over the shared ones. */
export function selectionForAgent(sel, agent) {
  const key = agent.root ? `${agent.root}:${agent.id}` : agent.id;
  const own = (sel.per_agent && (sel.per_agent[key] ?? (agent.id ? sel.per_agent[agent.id] : undefined))) || {};
  const { per_agent: _p, ...shared } = sel;
  // An agent mapped to its own suite takes that suite's filter instead of the shared one; approval still holds.
  if (own.suite) for (const k of ['suite', 'tags', 'class', 'category']) delete shared[k];
  return { ...shared, ...own };
}

/** Does this selection need the scenario files (anything the CLI's own flags can't express exactly)? */
export function filtersScenarios(sel) {
  return Boolean(sel.tags?.length || sel.require?.length || sel.class || sel.category || sel.ids?.length);
}

/**
 * Tags, class and category of each scenario of an agent, by scenario ID, from
 * <root>/.testmuai/rook/projects/<project>/agents/<agent>/scenarios/*.yaml.
 * Without an agent ID, every agent's scenarios (IDs are per agent, so callers
 * pass one whenever they have it).
 */
export async function readScenarioMeta(rootDir, agentId) {
  const meta = new Map();
  const projects = path.join(rootDir, '.testmuai', 'rook', 'projects');
  for (const project of await dirs(projects)) {
    const agentsDir = path.join(projects, project, 'agents');
    for (const agent of agentId ? [agentId] : await dirs(agentsDir)) {
      const scenariosDir = path.join(agentsDir, agent, 'scenarios');
      let files = [];
      try {
        files = (await readdir(scenariosDir)).filter((f) => /\.ya?ml$/.test(f));
      } catch {
        continue;
      }
      for (const file of files) {
        let doc;
        try {
          doc = parse(await readFile(path.join(scenariosDir, file), 'utf8'));
        } catch {
          continue; // the CLI reports broken files itself
        }
        if (!doc || typeof doc !== 'object') continue;
        const id = typeof doc.local_id === 'string' ? doc.local_id : file.replace(/\.ya?ml$/, '');
        meta.set(id, {
          tags: Array.isArray(doc.tags) ? doc.tags.map(String) : [],
          class: typeof doc.class === 'string' ? doc.class.toLowerCase() : null,
          category: typeof doc.category === 'string' ? doc.category.toLowerCase() : null,
        });
      }
    }
  }
  return meta;
}

async function dirs(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

/**
 * Which runnable scenarios the selection picks. `klass` is the separate class
 * input (the adversarial-label policy or `@rook run adversarial`); both must hold.
 * Returns the IDs and how many matched everything except approval, so the
 * report can say how many were left out for that reason.
 */
export function resolveSelection(runnableIds, meta, sel, klass) {
  const classes = [sel.class, ...String(klass ?? '').split(',')].map((c) => (c ?? '').trim().toLowerCase()).filter(Boolean);
  const picked = [];
  let unapproved = 0;
  let unknown = 0;
  const metaNeeded = Boolean(sel.tags?.length || sel.require?.length || sel.category || classes.length);
  for (const id of runnableIds) {
    if (sel.ids?.length && !sel.ids.includes(String(id).toUpperCase())) continue;
    const m = meta.get(id);
    if (!m && !metaNeeded) {
      picked.push(id);
      continue;
    }
    if (!m) {
      unknown++;
      continue;
    }
    if (classes.length && !classes.every((c) => c === m.class)) continue;
    if (sel.category && m.category !== sel.category) continue;
    if (sel.tags?.length && !sel.tags.some((t) => m.tags.includes(t))) continue;
    if (sel.require?.length && !sel.require.every((t) => m.tags.includes(t))) {
      unapproved++;
      continue;
    }
    picked.push(id);
  }
  return { ids: picked, unapproved, unknown };
}

/** One line for the report: which suite, and what was left out. */
export function selectionNote(sel, resolved) {
  const parts = [];
  if (sel.suite) parts.push(`Suite **${sel.suite}**`);
  if (sel.ids?.length) parts.push(`${sel.ids.length} scenario${sel.ids.length === 1 ? '' : 's'} linked to the changed files`);
  if (resolved) {
    parts.push(`${resolved.ids.length} scenario${resolved.ids.length === 1 ? '' : 's'} selected`);
    if (resolved.unapproved) parts.push(`${resolved.unapproved} left out: not approved for CI (\`@rook approve <id>\`)`);
  }
  return parts.join(' · ');
}
