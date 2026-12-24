import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';

// Which agents does a change touch? Each agent's agent.yaml lists the files
// /explore read for it under source.tracks, relative to the directory that
// holds its .testmuai/rook tree (its "root"). A changed file touches an agent
// when it is one of those files or inside one of those directories, or when it
// is in the agent's own part of the Rook tree. Project-level Rook files touch
// every agent under that root.

const SKIP = new Set(['node_modules', '.git', 'runs', 'cache', 'dist', '.state']);
const AGENT_YAML = /(?:^|\/)\.testmuai\/rook\/projects\/[^/]+\/agents\/([^/]+)\/agent\.yaml$/;

const posix = (p) => p.split(path.sep).join('/');

/** Agents in a list of repository paths (e.g. a git tree). Root is '' for the repository root. */
export function agentsFromPaths(paths) {
  const agents = [];
  for (const p of paths) {
    const m = p.match(AGENT_YAML);
    if (!m) continue;
    const idx = p.indexOf('.testmuai/rook/');
    agents.push({ root: p.slice(0, idx).replace(/\/$/, ''), id: m[1], yamlPath: p, tracks: [] });
  }
  return agents;
}

export function tracksFrom(yamlText) {
  try {
    const doc = parse(yamlText);
    const tracks = doc?.source?.tracks;
    return Array.isArray(tracks) ? tracks.filter((t) => typeof t === 'string' && t.length > 0) : [];
  } catch {
    return [];
  }
}

/** Find every committed agent under the repository, with its tracked files. */
export async function discoverAgents(repoRoot) {
  const found = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory() && !SKIP.has(e.name)) await walk(path.join(dir, e.name));
      else if (e.isFile() && e.name === 'agent.yaml') found.push(posix(path.relative(repoRoot, path.join(dir, e.name))));
    }
  }
  await walk(repoRoot);
  const agents = agentsFromPaths(found.sort());
  for (const a of agents) a.tracks = tracksFrom(await readFile(path.join(repoRoot, a.yamlPath), 'utf8'));
  return agents;
}

function within(file, root) {
  if (root === '') return file;
  return file.startsWith(`${root}/`) ? file.slice(root.length + 1) : null;
}

/** Agents a set of changed files touches, each with the files that touched it. */
// Tracks are relative to the agent's directory; `.` (or `./`) is the whole
// directory. A track that climbs out of it (`../x`) or is absolute is ignored.
function isTracked(agent, rel) {
  if (rel === null) return false;
  return agent.tracks.some((t) => {
    const track = path.posix.normalize(t).replace(/\/$/, '');
    if (track === '.') return true;
    if (track === '..' || track.startsWith('../') || track.startsWith('/')) return false;
    return rel === track || rel.startsWith(`${track}/`);
  });
}

export function impactedAgents(agents, changedFiles) {
  const out = [];
  for (const agent of agents) {
    const own = `.testmuai/rook/projects/`;
    const reasons = [];
    for (const file of changedFiles) {
      const rel = within(file, agent.root);
      const inOwnTree = rel !== null && rel.startsWith(own) && rel.split('/')[5] === agent.id && rel.split('/')[4] === 'agents';
      const projectLevel = rel === '.mcp.json' || rel === '.testmuai/rook/settings.json';
      if (inOwnTree || projectLevel || isTracked(agent, rel)) reasons.push(file);
    }
    if (reasons.length > 0) out.push({ ...agent, reasons });
  }
  return out;
}

/** "root:id,root:id" ⇄ agent refs. A bare "id" means the repository root. */
export function formatAgentRefs(agents) {
  return agents.map((a) => (a.root ? `${a.root}:${a.id}` : a.id)).join(',');
}

export function parseAgentRefs(text) {
  return String(text ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((ref) => {
      const i = ref.lastIndexOf(':');
      if (i === -1) return { root: '', id: ref };
      const raw = ref.slice(0, i);
      // Reject escapes before normalizing, so "../x" can never become "x".
      if (raw.startsWith('/') || raw.split('/').includes('..')) return null;
      const root = path.posix.normalize(raw).replace(/^\.$/, '').replace(/\/$/, '');
      return { root, id: ref.slice(i + 1) };
    })
    .filter((a) => a && /^[A-Za-z0-9._-]+$/.test(a.id));
}

export function agentKey(agent) {
  return `${agent.root || 'root'}-${agent.id ?? 'default'}`.replace(/[^A-Za-z0-9._-]/g, '-');
}
