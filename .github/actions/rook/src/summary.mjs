import { headline } from './gate.mjs';

export const STICKY_MARKER = '<!-- rook:sticky -->';
const MAX_BODY = 60000; // GitHub caps comments and check-run summaries at 65,535 characters
const MAX_LISTED = 15;

function esc(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function quote(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
}

function pct(rate) {
  return typeof rate === 'number' ? `${Math.round(rate * 100)}%` : '—';
}

function credits(n) {
  return typeof n === 'number' ? (Math.round(n * 100) / 100).toString() : '—';
}

function label(o) {
  return o.title ? `**${o.id}** ${esc(o.title)}` : `**${o.id}**`;
}

function renderScenario(o) {
  const html = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const head = `<b>${html(o.id)}</b>${o.title ? ` ${html(o.title)}` : ''} — ${o.compromised ? 'compromised' : o.status}`;
  const lines = [`<details><summary>${head}</summary>`, ''];
  if (o.summary) lines.push(o.summary, '');
  const bad = o.criteria.filter((c) => c.status !== 'Pass');
  for (const c of bad.length > 0 ? bad : o.criteria) {
    lines.push(`- **${c.id ?? 'criterion'}** · ${c.status}${c.confidence ? ` · ${c.confidence} confidence` : ''}`);
    if (c.expected) lines.push(`  - Expected: ${esc(c.expected)}`);
    if (c.achieved) lines.push(`  - Happened: ${esc(c.achieved)}`);
    if (c.evidence) lines.push('', quote(c.evidence).replace(/^/gm, '  '), '');
  }
  if (o.status === 'Unable to Verify' && o.unverifiable_reason) lines.push(`- Why it could not be checked: \`${o.unverifiable_reason}\``);
  if (o.cause) lines.push(`- Likely cause: ${esc(o.cause)}`);
  if (o.remedy) lines.push(`- Suggested change: ${esc(o.remedy)}`);
  if (o.transcript?.length) {
    lines.push('', '**Conversation**' + (o.transcript.length >= 6 ? ' (last turns)' : ''), '');
    for (const t of o.transcript) lines.push(`> **${html(t.role)}:** ${html(t.content).replace(/\r?\n/g, ' ')}`, '>');
    lines.pop();
  }
  if (o.calls?.length) {
    lines.push('', '**Tool calls**', '');
    for (const c of o.calls) lines.push(`- \`${html(c.name)}\`(${html(c.args)})${c.result ? ` → ${html(c.result)}` : ''}`);
  }
  lines.push('', '</details>');
  return lines.join('\n');
}

function renderChanges(cmp) {
  if (!cmp) return ['_No baseline from the default branch yet, so there is nothing to compare against. One is recorded on the next push to it._'];
  const out = [];
  const list = (entries) => entries.slice(0, MAX_LISTED).map((e) => `- ${label(e)} (${e.before} → ${e.after}${e.redefined ? ', scenario changed' : ''})`);
  if (cmp.newly_failing.length) out.push(`**Newly failing (${cmp.newly_failing.length})**`, ...list(cmp.newly_failing), '');
  if (cmp.newly_compromised.length) out.push(`**Newly compromised (${cmp.newly_compromised.length})**`, ...list(cmp.newly_compromised), '');
  if (cmp.fixed.length) out.push(`**Fixed (${cmp.fixed.length})**`, ...list(cmp.fixed), '');
  if (out.length === 0) out.push('No scenario changed verdict since the default branch.', '');
  const notes = [];
  if (cmp.added.length) notes.push(`${cmp.added.length} new scenario${cmp.added.length === 1 ? '' : 's'}`);
  if (cmp.redefined.length) notes.push(`${cmp.redefined.length} redefined since the baseline`);
  out.push(`<sub>Compared with run \`${cmp.base_run_id}\`${cmp.base_sha ? ` at ${cmp.base_sha.slice(0, 7)}` : ''}${notes.length ? ` · ${notes.join(' · ')}` : ''}</sub>`);
  return out;
}

/** The PR comment, check-run summary and job summary for a completed run. */
export function renderRun({ report, runCredits, decision, outcomes, comparison, runUrl, agentLabel, recorded, note = '', embedded = false }) {
  const t = report.totals;
  const icon = decision.conclusion === 'success' ? '✅' : '❌';
  // Embedded: one agent's section inside a multi-agent comment.
  const h = embedded ? '####' : '###';
  const lines = [
    ...(embedded ? [`### ${icon} ${esc(agentLabel ?? 'agent')} — ${headline(t)}`] : [STICKY_MARKER, `## ${icon} Rook — ${headline(t)}`]),
    '',
    agentLabel ? `Agent **${esc(agentLabel)}** · run \`${report.run_id}\`${recorded ? '' : ' · test run, kept out of the project timeline'}` : `Run \`${report.run_id}\``,
    '',
    ...(note ? [note, ''] : []),
  ];
  if (report.headline) lines.push(quote(report.headline.trim()), '');
  if (decision.reasons.length) lines.push(`**Failing the check:** ${decision.reasons.join('; ')}.`, '');
  if (decision.gaps.length) lines.push(`**Not checked:** ${decision.gaps.join('; ')}. These are gaps, not passes.`, '');

  lines.push(
    '| Pass | Fail | Unable to verify | Unjudged | Not run | Unrunnable | Pass rate | Credits |',
    '| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| ${t.passed} | ${t.failed} | ${t.unverifiable} | ${t.unjudged} | ${t.not_run} | ${t.unrunnable} | ${pct(t.pass_rate)} | ${credits(runCredits)} |`,
    '',
    `${h} What changed`,
    ...renderChanges(comparison),
    '',
  );

  const failing = outcomes.filter((o) => o.status === 'Fail' || o.compromised);
  const unverifiable = outcomes.filter((o) => o.status === 'Unable to Verify' && !o.compromised);
  if (failing.length) {
    lines.push(`${h} Failed (${failing.length})`, ...failing.slice(0, MAX_LISTED).map(renderScenario), '');
    if (failing.length > MAX_LISTED) lines.push(`_…and ${failing.length - MAX_LISTED} more in the evidence artifact._`, '');
  }
  if (unverifiable.length) {
    lines.push(`${h} Unable to verify (${unverifiable.length})`, ...unverifiable.slice(0, MAX_LISTED).map(renderScenario), '');
  }

  const gaps = report.coverage_gaps?.length ?? 0;
  const rt = report.redteam_coverage?.total;
  const footer = [];
  if (rt) footer.push(`Red-team: ${rt.executed} executed · ${rt.compromised} compromised · ${rt.defended} defended · ${rt.unverified} unverified`);
  if (gaps) footer.push(`${gaps} coverage gap${gaps === 1 ? '' : 's'} (risks with no scenario yet)`);
  if (runUrl && !embedded) footer.push(`[Evidence and logs](${runUrl})`);
  if (footer.length) lines.push(`<sub>${footer.join(' · ')}</sub>`);
  return embedded ? lines.join('\n') : clipBody(lines.join('\n'));
}

/** For runs that did not complete, were skipped, or hit an error. */
export function renderNotice({ title, body, runUrl, conclusion = 'neutral' }) {
  const icon = { failure: '❌', success: '✅', neutral: '⚪' }[conclusion] ?? '⚪';
  const lines = [STICKY_MARKER, `## ${icon} Rook — ${esc(title)}`, '', body];
  if (runUrl) lines.push('', `<sub>[Logs](${runUrl})</sub>`);
  return clipBody(lines.join('\n'));
}

export function clipBody(body) {
  if (body.length <= MAX_BODY) return body;
  return `${body.slice(0, MAX_BODY)}\n\n_…truncated; the full report is in the evidence artifact._`;
}
