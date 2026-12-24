import { readFile } from 'node:fs/promises';
import path from 'node:path';
/**
 * The run's page on TestMu AI. A recorded run's run.yaml names its upstream run; the agent's
 * state.json names the agent upstream; the project folder ends in the project's ID
 * (`<name>--<ID>`). A test run (every PR run) is not uploaded, so it links to the agent's runs.
 */
export async function testmuLink(evidenceDir, cloudUrl) {
  if (!evidenceDir) return null;
  const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
  const read = (p) => readFile(p, 'utf8').catch(() => null);
  const runYaml = await read(path.join(evidenceDir, 'run.yaml'));
  const runId = runYaml?.match(/^upstream:\s*\n\s+run_id:\s*['"]?([0-9A-Z]{26})/m)?.[1] ?? null;
  let agentId = null;
  let projectId = null;
  let dir = evidenceDir;
  for (let i = 0; i < 6 && (!agentId || !projectId); i++) {
    if (!agentId) {
      const state = await read(path.join(dir, 'state.json'));
      try {
        const id = state ? JSON.parse(state).agent_id : null;
        if (typeof id === 'string' && ULID.test(id)) agentId = id;
      } catch {
        // not a state file
      }
    }
    const m = path.basename(dir).match(/--([0-9A-HJKMNP-TV-Z]{26})$/);
    if (m && !projectId) projectId = m[1];
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const base = String(cloudUrl).replace(/\/$/, '');
  if (!/^https:\/\//.test(base) || !projectId) return null;
  if (agentId && runId) return { url: `${base}/projects/${projectId}/agents/${agentId}/runs/${runId}`, label: 'Open this run in TestMu AI' };
  if (agentId) return { url: `${base}/projects/${projectId}/agents/${agentId}/runs`, label: "Open the agent's runs in TestMu AI" };
  return { url: `${base}/projects/${projectId}`, label: 'Open the project in TestMu AI' };
}
