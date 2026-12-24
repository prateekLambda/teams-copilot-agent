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
  return out;
}

/** Does this selection need the scenario files (anything the CLI's own flags can't express exactly)? */
export function filtersScenarios(sel) {
  return Boolean(sel.tags?.length || sel.require?.length || sel.class || sel.category);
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
  for (const id of runnableIds) {
    const m = meta.get(id);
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
  if (resolved) {
    parts.push(`${resolved.ids.length} scenario${resolved.ids.length === 1 ? '' : 's'} selected`);
    if (resolved.unapproved) parts.push(`${resolved.unapproved} left out: not approved for CI (\`@rook approve <id>\`)`);
  }
  return parts.join(' · ');
}
