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

// The same design as the Rook GitHub App's comment: a coloured banner that says what
// happened, the counts, links (TestMu AI, evidence), a table of what did not pass next to
// the base branch, then one card per scenario from Rook's own analysis. Colour comes from
// coloured markers beside plain bold words, so the report keeps one typeface.
const DOT = { Pass: '🟢', Fail: '🔴', Compromised: '🟣', 'Unable to Verify': '🟡', 'Not judged': '⚪', 'Not run': '⚪', New: '🔵' };
const CHIP = Object.fromEntries(Object.entries(DOT).map(([k, dot]) => [k, `${dot} **${k}**`]));
const SEP = '&nbsp;&nbsp;·&nbsp;&nbsp;';
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').replace(/</g, '&lt;').trim();
const prose = (s, n) => clip(cell(String(s ?? '').replace(/```[\s\S]*?(```|$)/g, ' ').replace(/\s+/g, ' ')), n);
const verdictOf = (o) => (o.compromised ? 'Compromised' : o.status);
const isFail = (o) => o.status === 'Fail' || o.compromised;

function bar(pass, fail, other) {
  const total = pass + fail + other;
  if (total < 5) return '';
  const cells = total <= 20 ? total : 20;
  const n = (x) => (x === 0 ? 0 : Math.max(1, Math.round((x / total) * cells)));
  const f = n(fail);
  const u = n(other);
  return `${'🟥'.repeat(f)}${'🟧'.repeat(u)}${'🟩'.repeat(Math.max(0, cells - f - u))}`;
}

/** One scenario that did not pass: the same facts row, Rook's analysis, every criterion, the evidence, the conversation. */
function card(o, { before, baseLabel, h }) {
  const html = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const v = verdictOf(o);
  const lines = [`${h} ${DOT[v] ?? '⚪'} ${cell(o.id)}${o.title ? ` · ${cell(o.title)}` : ''}`, ''];
  lines.push(`| This run | On ${baseLabel} | Feature | Confidence |`, '| :---: | :---: | :---: | :---: |');
  const confidence = [...new Set(o.criteria.filter((c) => c.status !== 'Pass').map((c) => c.confidence).filter(Boolean))].join(', ');
  lines.push(`| ${CHIP[v] ?? cell(v)} | ${before ? CHIP[before] ?? cell(before) : '—'} | ${o.feature ? `\`${cell(o.feature)}\`` : '—'} | ${cell(confidence) || '—'} |`, '');
  if (v === 'Unable to Verify') lines.push(`**Nothing to judge:** ${o.unverifiable_reason ? prose(o.unverifiable_reason, 400) : 'the agent gave no answer Rook could check'}. This is not a failure.`, '');
  else if (o.cause || o.summary) lines.push(`**Rook's analysis:** ${prose(o.cause ?? o.summary, 1200)}`, '');
  const bad = o.criteria.filter((c) => c.status !== 'Pass');
  const crit = (bad.length ? bad : o.criteria).filter((c) => c.expected || c.achieved);
  if (crit.length) {
    lines.push('| Check | Expected | What happened | Confidence |', '| :---: | --- | --- | :---: |');
    for (const c of crit) lines.push(`| ${c.status === 'Pass' ? '🟢' : c.status === 'Fail' ? '🔴' : '🟡'} **${cell(c.id ?? c.status)}** | ${prose(c.expected, 300) || '—'} | ${prose(c.achieved, 300) || '—'} | ${cell(c.confidence) || '—'} |`);
    lines.push('');
  }
  const evidence = [...new Set(crit.map((c) => c.evidence).filter(Boolean))].slice(0, 2);
  for (const e of evidence) lines.push(quote(String(e)), '');
  if (o.remedy && v !== 'Unable to Verify') {
    const diff = String(o.remedy).match(/```[\s\S]*?(```|$)/)?.[0];
    lines.push(`**Remedy:** ${prose(String(o.remedy).replace(/```[\s\S]*?(```|$)/g, ' '), 600)}`, '');
    if (diff) lines.push("<details><summary>Rook's suggested diff</summary>", '', diff.endsWith('```') && diff.length > 3 ? diff : `${diff}\n\`\`\``, '', '</details>', '');
  }
  if (o.transcript?.length || o.calls?.length) {
    lines.push(`<details><summary>Conversation${o.calls?.length ? ` and ${plural(o.calls.length, 'tool call')}` : ''}</summary>`, '');
    for (const t of o.transcript ?? []) lines.push(`> **${html(t.role)}:** ${html(t.content).replace(/\r?\n/g, ' ')}`, '>');
    if (o.transcript?.length) lines.pop();
    if (o.calls?.length) lines.push('', ...o.calls.map((c) => `- \`${html(c.name)}\`(${html(c.args)})${c.result ? ` → ${html(c.result)}` : ''}`));
    lines.push('', '</details>', '');
  }
  lines.push('---', '');
  return lines.join('\n');
}

/** The PR comment, check-run summary and job summary for a completed run. */
export function renderRun({ report, runCredits, decision, outcomes, comparison, runUrl, agentLabel, recorded, note = '', embedded = false, baseRef = null, testmuUrl = null, testmuLabel = null }) {
  const t = report.totals;
  const base = baseRef ? `\`${cell(baseRef)}\`` : 'the base branch';
  const baseLabel = baseRef ? cell(baseRef) : 'base';
  const h = embedded ? '####' : '###';
  const lines = embedded ? [`### ♜ ${cell(agentLabel ?? 'agent')}`, ''] : [STICKY_MARKER, '## ♜ Rook', ''];

  const fails = outcomes.filter(isFail);
  const uv = outcomes.filter((o) => o.status === 'Unable to Verify' && !o.compromised);
  const passes = outcomes.filter((o) => o.status === 'Pass' && !o.compromised);
  const other = outcomes.filter((o) => !isFail(o) && o.status !== 'Pass' && o.status !== 'Unable to Verify');
  const compromised = fails.filter((o) => o.compromised).length;
  const regressed = new Map([...(comparison?.newly_failing ?? []), ...(comparison?.newly_compromised ?? [])].map((e) => [e.id, e]));
  const fixed = new Map((comparison?.fixed ?? []).map((e) => [e.id, e]));
  const added = new Set(comparison?.added ?? []);
  const beforeOf = (o) => regressed.get(o.id)?.before ?? fixed.get(o.id)?.before ?? (added.has(o.id) ? 'New' : comparison ? verdictOf(o) : null);
  const headline = report.headline ? cell(report.headline.trim()) : null;

  // The banner: what this run means, in one line, in colour.
  const banner = (kind, title, text) => lines.push(`> [!${kind}]`, `> **${title}**`, ...(text ? [`> ${text}`] : []), '');
  const regressions = fails.filter((o) => regressed.has(o.id));
  if (regressions.length) banner('CAUTION', `This change breaks ${plural(regressions.length, 'scenario')} that ${regressions.length === 1 ? 'passes' : 'pass'} on ${base}`, headline);
  else if (fails.length) {
    const preexisting = comparison && fails.every((o) => !added.has(o.id));
    const what = compromised === fails.length ? (fails.length === 1 ? 'was compromised' : 'were compromised') : `${fails.length === 1 ? 'fails' : 'fail'}${compromised ? ` (${compromised} compromised)` : ''}`;
    banner('CAUTION', `${plural(fails.length, 'scenario')} ${what}`, [preexisting ? `${fails.length === 1 ? 'It also fails' : 'They also fail'} on ${base}, so this change did not cause ${fails.length === 1 ? 'it' : 'them'}.` : null, headline].filter(Boolean).join(' ') || null);
  } else if (decision.conclusion === 'failure') banner('WARNING', 'Nothing failed, but the run cannot pass', `${cell(decision.reasons.join('; '))}.`);
  else if (uv.length) banner('WARNING', `Nothing failed, but ${plural(uv.length, 'scenario')} could not be verified`, headline ?? 'Unable to Verify is not a failure: there was nothing to judge.');
  else if (passes.length) banner('TIP', passes.length === 1 ? 'The scenario passes' : `All ${passes.length} scenarios pass`, [fixed.size ? `${[...fixed.keys()].map((id) => `\`${cell(id)}\``).join(', ')} failed on ${base} and ${fixed.size === 1 ? 'passes' : 'pass'} now.` : null, headline].filter(Boolean).join(' ') || null);
  else banner('NOTE', 'No scenario was judged', headline);

  if (outcomes.length) {
    const counts = [`🟢 ${passes.length} Pass`, fails.length ? `🔴 ${fails.length} Fail` : null, uv.length ? `🟡 ${uv.length} Unable to Verify` : null, other.length ? `⚪ ${other.length} not judged or not run` : null].filter(Boolean).join(SEP);
    lines.push(`${h} ${counts}`, '');
    const b = bar(passes.length, fails.length, uv.length + other.length);
    if (b) lines.push(b, '');
  }
  const links = [testmuUrl ? `**[↗ ${cell(testmuLabel ?? 'Open in TestMu AI')}](${testmuUrl})**` : null, runUrl && !embedded ? `[Evidence and logs](${runUrl})` : null].filter(Boolean);
  if (links.length) lines.push(links.join(SEP), '');

  if (outcomes.length) {
    const order = (o) => (regressed.has(o.id) && isFail(o) ? 0 : o.compromised ? 1 : o.status === 'Fail' ? 2 : o.status === 'Unable to Verify' ? 3 : fixed.has(o.id) ? 4 : 5);
    const shown = outcomes.filter((o) => o.status !== 'Pass' || o.compromised || fixed.has(o.id)).sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id, undefined, { numeric: true }));
    if (shown.length) {
      lines.push(comparison ? `| Scenario | ID | On ${baseLabel} | This run |` : '| Scenario | ID | Verdict |', comparison ? '| --- | :---: | :---: | :---: |' : '| --- | :---: | :---: |');
      for (const o of shown.slice(0, 25)) {
        const before = beforeOf(o);
        const name = clip(cell(o.title ?? o.id), 80);
        lines.push(comparison ? `| ${name} | \`${cell(o.id)}\` | ${before ? CHIP[before] ?? cell(before) : '—'} | ${CHIP[verdictOf(o)] ?? cell(o.status)} |` : `| ${name} | \`${cell(o.id)}\` | ${CHIP[verdictOf(o)] ?? cell(o.status)} |`);
      }
      if (shown.length > 25) lines.push('', `<sub>…and ${shown.length - 25} more below.</sub>`);
      lines.push('');
    }
    if (uv.length && fails.length) lines.push(`**Unable to Verify is not a failure.** Rook had nothing to judge for ${plural(uv.length, 'scenario')}.`, '');
  }
  if (decision.gaps.length) lines.push(`**Not checked:** ${cell(decision.gaps.join('; '))}. These are gaps, not passes.`, '');

  const carded = [...fails, ...uv, ...other].slice(0, MAX_LISTED);
  if (carded.length) {
    lines.push(`${h} What Rook found`, '');
    for (const o of carded) lines.push(card(o, { before: regressed.get(o.id)?.before ?? (comparison && !added.has(o.id) ? verdictOf(o) : null), baseLabel, h: embedded ? '#####' : '####' }));
    if (fails.length + uv.length + other.length > MAX_LISTED) lines.push(`_…and ${fails.length + uv.length + other.length - MAX_LISTED} more in the evidence artifact._`, '');
  }
  if (passes.length) {
    lines.push(`<details><summary>${plural(passes.length, `${carded.length ? 'more ' : ''}scenario`)} passed</summary>`, '', passes.map((o) => `🟢 **${cell(o.id)}** ${cell(o.title ?? '')}`.trimEnd()).join('<br>\n'), '', '</details>', '');
  }

  // Run details: what the old report led with, folded.
  const gaps = report.coverage_gaps?.length ?? 0;
  const rt = report.redteam_coverage?.total;
  const details = [
    '| | |', '| --- | --- |',
    `| Agent | ${agentLabel ? `**${cell(agentLabel)}**` : '—'} |`,
    `| Run | \`${report.run_id}\`${recorded ? ' · recorded in TestMu AI' : ' · test run, kept out of the project timeline'} |`,
    ...(note ? [`| Selection | ${cell(note)} |`] : []),
    ...(decision.reasons.length ? [`| Failing the check | ${cell(decision.reasons.join('; '))} |`] : []),
    `| Totals | ${t.passed} pass · ${t.failed} fail · ${t.unverifiable} unable to verify · ${t.unjudged} unjudged · ${t.not_run} not run · ${t.unrunnable} unrunnable |`,
    `| Pass rate | ${pct(t.pass_rate)} |`,
    `| Credits | ${credits(runCredits)} |`,
    ...(rt ? [`| Red-team | ${rt.executed} executed · ${rt.compromised} compromised · ${rt.defended} defended · ${rt.unverified} unverified |`] : []),
    ...(gaps ? [`| Coverage gaps | ${plural(gaps, 'risk')} with no scenario yet |`] : []),
    `| Baseline | ${comparison ? `run \`${comparison.base_run_id}\`${comparison.base_sha ? ` at ${comparison.base_sha.slice(0, 7)}` : ''}${comparison.added?.length ? ` · ${plural(comparison.added.length, 'new scenario')}` : ''}${comparison.redefined?.length ? ` · ${comparison.redefined.length} redefined` : ''}` : 'none yet: one is recorded on the next push to the default branch'} |`,
  ];
  lines.push('<details><summary>Run details</summary>', '', ...details, '', '</details>');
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
