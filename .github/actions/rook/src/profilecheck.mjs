// Profiles and MCP configuration should reference secrets as ${VAR}. A literal
// credential in a committed profile is already leaked to everyone who can read
// the repository, and would be quoted back in evidence; refuse to run on one.

const PATTERNS = [
  { kind: 'OpenAI-style API key', re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/ },
  { kind: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/ },
  { kind: 'AWS access key ID', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: 'Slack token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { kind: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { kind: 'bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*/ },
  {
    kind: 'hard-coded secret value',
    re: /\b(?:api[_-]?key|access[_-]?key|secret|password|passwd|token)\b["']?\s*[:=]\s*["']?[A-Za-z0-9_+/.-]{16,}/i,
  },
];

/**
 * @param {{file: string, text: string}[]} files
 * @returns {{file: string, line: number, kind: string}[]} findings; values are never returned
 */
export function findLiteralSecrets(files) {
  const findings = [];
  for (const { file, text } of files) {
    text.split(/\r?\n/).forEach((line, index) => {
      if (line.includes('${')) return; // a reference, not a value
      if (/^\s*#/.test(line)) return;
      for (const { kind, re } of PATTERNS) {
        if (re.test(line)) {
          findings.push({ file, line: index + 1, kind });
          break;
        }
      }
    });
  }
  return findings;
}

const ABSOLUTE = /(?:^|[\s"'=:])((?:\/Users\/|\/home\/|\/root\/|[A-Za-z]:\\Users\\)[^\s"']+)/g;

/**
 * Absolute paths in a committed profile that do not exist on this machine:
 * usually a profile written on a laptop (/Users/…) that cannot run in CI.
 * @param {{file: string, text: string}[]} files
 * @param {(p: string) => boolean} exists
 */
export function findMachinePaths(files, exists) {
  const findings = [];
  for (const { file, text } of files) {
    if (!file.split('/').includes('profiles')) continue;
    text.split(/\r?\n/).forEach((line, index) => {
      if (/^\s*#/.test(line)) return;
      for (const match of line.matchAll(ABSOLUTE)) {
        if (!exists(match[1])) findings.push({ file, line: index + 1, path: match[1] });
      }
    });
  }
  return findings;
}
