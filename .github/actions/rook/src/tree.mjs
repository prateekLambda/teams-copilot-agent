import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const SKIP_DIRS = new Set(['runs', 'cache', 'node_modules', '.git']);

async function walk(dir, visit) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(full, visit);
    } else if (entry.isFile()) {
      await visit(full);
    }
  }
}

/**
 * Profiles and MCP configuration in the committed .testmuai/rook tree: the
 * files that name the agent's secrets. Run evidence and caches are skipped.
 */
export async function readConfigFiles(workdir) {
  const root = path.join(workdir, '.testmuai', 'rook');
  const files = [];
  await walk(root, async (full) => {
    const rel = path.relative(workdir, full);
    const inProfiles = rel.split(path.sep).includes('profiles') && /\.ya?ml$/.test(full);
    const isMcp = /mcp[^/\\]*\.(json|ya?ml)$/i.test(path.basename(full));
    if (inProfiles || isMcp) files.push({ file: rel, text: await readFile(full, 'utf8') });
  });
  const rootMcp = path.join(workdir, '.mcp.json');
  try {
    files.push({ file: '.mcp.json', text: await readFile(rootMcp, 'utf8') });
  } catch {
    // no project-level MCP file
  }
  return files;
}
