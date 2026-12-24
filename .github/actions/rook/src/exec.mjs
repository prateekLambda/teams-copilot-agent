import { spawn } from 'node:child_process';

/**
 * Run a command and capture its output. Never throws: a spawn failure comes
 * back as exit code 127 so callers handle every outcome in one place.
 * stderr is mirrored to the job log (GitHub masks registered secrets there).
 */
export function exec(cmd, args, { cwd, env, input, echoStderr = true, replaceEnv = false, onStderrLine } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env: replaceEnv ? env : { ...process.env, ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: 127, stdout, stderr: String(error) });
      return;
    }
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    let pending = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (echoStderr) process.stderr.write(chunk);
      if (onStderrLine) {
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? '';
        for (const line of lines) {
          try {
            onStderrLine(line);
          } catch {
            // a progress callback never breaks the run
          }
        }
      }
    });
    child.on('error', (error) => {
      resolve({ code: 127, stdout, stderr: `${stderr}${error}` });
    });
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.end(input ?? '');
  });
}

/**
 * Commands that accept --json write one document to stdout, but some releases
 * print text instead. Return the parsed document, or null when there is none.
 */
export function parseJsonDocument(stdout) {
  const text = (stdout ?? '').trim();
  if (!text.startsWith('{')) return null;
  try {
    const doc = JSON.parse(text);
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch {
    return null;
  }
}
