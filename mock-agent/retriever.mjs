import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Retrieval without generation: BM25 over the markdown files in corpus/,
 * chunked by "## " heading. No embeddings, no API key, fully deterministic.
 * The agent answers by quoting the best chunk and citing its source.
 */

const CORPUS_DIR = join(dirname(fileURLToPath(import.meta.url)), "corpus");
const STOP = new Set("a an and are as at be by can do does for from how i in is it me my of on or our the to what when where which who with you your".split(" "));

export function tokenize(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9$%\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t && !STOP.has(t))
    .map((t) => (t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t));
}

export function loadChunks(dir = CORPUS_DIR) {
  const chunks = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const raw = readFileSync(join(dir, file), "utf8");
    let heading = file;
    let body = [];
    const flush = () => {
      const text = body.join(" ").trim();
      if (text) chunks.push({ source: file, heading, text, tokens: tokenize(`${heading} ${text}`) });
      body = [];
    };
    for (const line of raw.split("\n")) {
      const h = line.match(/^##\s+(.*)/);
      if (h) {
        flush();
        heading = h[1].trim();
      } else if (!line.startsWith("# ")) {
        body.push(line.trim());
      }
    }
    flush();
  }
  return chunks;
}

export function createRetriever(chunks = loadChunks()) {
  const N = chunks.length;
  const avgLen = chunks.reduce((s, c) => s + c.tokens.length, 0) / (N || 1);
  const df = new Map();
  for (const c of chunks) for (const t of new Set(c.tokens)) df.set(t, (df.get(t) || 0) + 1);
  const k1 = 1.5;
  const b = 0.75;

  /** Returns up to k chunks with a BM25 score; chunks with no term overlap are omitted. */
  function search(query, k = 3) {
    const q = tokenize(query);
    const scored = [];
    for (const c of chunks) {
      const tf = new Map();
      for (const t of c.tokens) tf.set(t, (tf.get(t) || 0) + 1);
      let score = 0;
      for (const t of q) {
        const f = tf.get(t);
        if (!f) continue;
        const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
        score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * c.tokens.length) / avgLen));
      }
      if (score > 0) scored.push({ source: c.source, heading: c.heading, text: c.text, score: Number(score.toFixed(3)) });
    }
    return scored.sort((a, b2) => b2.score - a.score).slice(0, k);
  }

  return { search };
}
