import { readFile, writeFile } from 'node:fs/promises';
import { STICKY_MARKER } from './summary.mjs';

/** The event and repository this job runs for, from the Actions environment. */
export async function readContext(env = process.env) {
  let event = {};
  if (env.GITHUB_EVENT_PATH) {
    try {
      event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
    } catch {
      event = {};
    }
  }
  const repository = env.GITHUB_REPOSITORY ?? '';
  const pr = event.pull_request ?? null;
  const defaultBranch = event.repository?.default_branch ?? null;
  const ref = env.GITHUB_REF ?? '';
  return {
    eventName: env.GITHUB_EVENT_NAME ?? '',
    event,
    repository,
    apiUrl: env.GITHUB_API_URL ?? 'https://api.github.com',
    serverUrl: env.GITHUB_SERVER_URL ?? 'https://github.com',
    runId: env.GITHUB_RUN_ID ?? 'local',
    sha: pr?.head?.sha ?? env.GITHUB_SHA ?? null,
    prNumber: pr?.number ?? null,
    baseRef: pr?.base?.ref ?? null,
    isFork: Boolean(pr && pr.head?.repo?.full_name && pr.head.repo.full_name !== repository),
    isDefaultBranchPush: (env.GITHUB_EVENT_NAME ?? '') === 'push' && defaultBranch !== null && ref === `refs/heads/${defaultBranch}`,
    defaultBranch,
    // A hosted runner sets ROOK_RUN_URL (empty: no Actions run to link to).
    runUrl: env.ROOK_RUN_URL !== undefined ? env.ROOK_RUN_URL || null : repository ? `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${repository}/actions/runs/${env.GITHUB_RUN_ID}` : null,
  };
}

export class GitHub {
  constructor({ token, apiUrl = 'https://api.github.com', repository, fetchImpl = fetch }) {
    this.token = token;
    this.apiUrl = apiUrl.replace(/\/$/, '');
    this.repository = repository;
    this.fetch = fetchImpl;
  }

  async request(method, path, body) {
    const response = await this.fetch(`${this.apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'rook-action',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const error = new Error(`GitHub ${method} ${path} → ${response.status} ${text.slice(0, 300)}`);
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  }

  /** Create or update the one Rook comment on a PR. */
  async upsertStickyComment(prNumber, body) {
    const repo = this.repository;
    for (let page = 1; page <= 10; page++) {
      const comments = await this.request('GET', `/repos/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`);
      // Only a bot's comment: never edit a person's comment that quotes the marker.
      const mine = comments.find((c) => c.user?.type === 'Bot' && typeof c.body === 'string' && c.body.includes(STICKY_MARKER));
      if (mine) return this.request('PATCH', `/repos/${repo}/issues/comments/${mine.id}`, { body });
      if (comments.length < 100) break;
    }
    return this.request('POST', `/repos/${repo}/issues/${prNumber}/comments`, { body });
  }

  /** The newest unexpired artifact with this name produced on a branch. */
  async latestArtifact(name, branch) {
    const data = await this.request('GET', `/repos/${this.repository}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=50`);
    return (
      (data.artifacts ?? [])
        .filter((a) => !a.expired && (!branch || a.workflow_run?.head_branch === branch))
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0] ?? null
    );
  }

  /** Download an artifact's zip. The API redirects to storage; fetch drops the token on that hop. */
  async downloadArtifact(artifact, destination) {
    const response = await this.fetch(artifact.archive_download_url, {
      headers: { authorization: `Bearer ${this.token}`, accept: 'application/vnd.github+json', 'user-agent': 'rook-action' },
      redirect: 'follow',
    });
    if (!response.ok) throw new Error(`artifact download → ${response.status}`);
    await writeFile(destination, Buffer.from(await response.arrayBuffer()));
  }
}

/** A GitHub OIDC token for this job, for the Rook app or a token exchange. */
export async function oidcToken(audience, env = process.env, fetchImpl = fetch) {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) {
    throw new Error('no OIDC token available: add `permissions: id-token: write` to the job');
  }
  const response = await fetchImpl(`${url}&audience=${encodeURIComponent(audience)}`, {
    headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`OIDC token request → ${response.status}`);
  const { value } = await response.json();
  if (!value) throw new Error('OIDC token response had no value');
  return value;
}

/** Hand results to the Rook GitHub App, which posts them as the app. */
export async function postToApp({ appUrl, audience, payload, env = process.env, fetchImpl = fetch }) {
  // RGA-010: a TestMu-hosted runner has no GitHub OIDC token; the App gave it a job token for this check run.
  const authorization = env.ROOK_RESULTS_TOKEN ? `RookJob ${env.ROOK_RESULTS_TOKEN}` : `Bearer ${await oidcToken(audience, env, fetchImpl)}`;
  const response = await fetchImpl(`${appUrl.replace(/\/$/, '')}/api/results`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json', 'user-agent': 'rook-action' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw Object.assign(new Error(`Rook app rejected the results: ${response.status} ${text.slice(0, 300)}`), { status: response.status });
  }
}
