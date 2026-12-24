// GitHub masks secrets in job logs only. Anything this action posts through the
// API (PR comments, check runs, results sent to the Rook app, uploaded evidence)
// is not masked, so every outgoing string passes through a redactor first.

const ALWAYS = ['LT_ACCESS_KEY', 'GITHUB_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'ROOK_GITHUB_TOKEN'];
const MIN_LENGTH = 6; // shorter values ("true", "prod") would shred ordinary text

/** `${VAR}` references in profile or MCP configuration text. */
export function referencedVariables(texts) {
  const names = new Set();
  for (const text of texts) {
    for (const match of text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) names.add(match[1]);
  }
  return [...names];
}

/** Secret values to scrub: always-sensitive variables, extra names, and profile references. */
export function collectSecretValues({ env = process.env, extraNames = [], profileTexts = [] }) {
  const names = new Set([...ALWAYS, ...extraNames, ...referencedVariables(profileTexts)]);
  const values = new Set();
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.trim().length >= MIN_LENGTH) values.add(value.trim());
  }
  return [...values];
}

function variants(value) {
  const out = new Set([value]);
  out.add(encodeURIComponent(value));
  out.add(JSON.stringify(value).slice(1, -1));
  out.add(Buffer.from(value, 'utf8').toString('base64'));
  out.add(Buffer.from(value, 'utf8').toString('base64').replace(/=+$/, ''));
  return [...out].filter((v) => v.length >= MIN_LENGTH);
}

export function makeRedactor(values) {
  // Longest first, so a secret that contains another is replaced whole.
  const needles = [...new Set(values.flatMap(variants))].sort((a, b) => b.length - a.length);
  return function redact(text) {
    if (typeof text !== 'string' || needles.length === 0) return text;
    let out = text;
    for (const needle of needles) out = out.split(needle).join('***');
    return out;
  };
}

/** Redact every string inside a JSON-compatible value. */
export function redactDeep(value, redact) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, redact));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item, redact)]));
  }
  return value;
}
