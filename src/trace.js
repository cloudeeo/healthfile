// The record of HealthFile's own decisions. Every step that decides something
// about a document (a model reading a page, a rule correcting what it read, a
// person changing a field in review, the embedder indexing it, the writer
// answering a question from it) leaves a row that says what was decided, by
// whom, and under which versions: the app's version and commit, the model's
// name in qvac serve and the file behind that name, and short fingerprints of
// the prompt and of the input. A mistake can then be found by going back
// through what the system did, not only by happening to look.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { listModels } from './llm/client.js';

/** First 16 hex characters of a SHA-256: enough to tell inputs apart, short enough to show. */
export function fingerprint(data) {
  return createHash('sha256').update(data).digest('hex').slice(0, 16);
}

/** The app's version from package.json and the git commit it runs from, when there is one. */
export function appVersion(root) {
  let version = null;
  let commit = null;
  try {
    version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? null;
  } catch {
    /* no package.json: leave it out */
  }
  try {
    const head = readFileSync(join(root, '.git', 'HEAD'), 'utf8').trim();
    const ref = /^ref: (.+)$/.exec(head)?.[1];
    let sha = ref ? null : head;
    if (ref) {
      try {
        sha = readFileSync(join(root, '.git', ref), 'utf8').trim();
      } catch {
        const packed = readFileSync(join(root, '.git', 'packed-refs'), 'utf8');
        sha = packed.split('\n').find((l) => l.endsWith(` ${ref}`))?.split(' ')[0] ?? null;
      }
    }
    commit = /^[0-9a-f]{40}$/.test(sha ?? '') ? sha.slice(0, 7) : null;
  } catch {
    /* not a git checkout */
  }
  return [version, commit].filter(Boolean).join('+') || null;
}

/**
 * What a model name in qvac serve stood for when it was used: the file name
 * from the serve config (never the path) and when the server loaded it. A
 * name can point to another file after a config change (transcribepsy did,
 * from v1 to v2), so the name alone does not say which model decided.
 */
export class Models {
  /**
   * @param {object} o
   * @param {object} o.qvac      config.qvac
   * @param {object} o.deps
   * @param {string|null} o.serveConfig  path of qvac serve's config file, or null
   */
  constructor({ qvac, deps, serveConfig }) {
    this.qvac = qvac;
    this.deps = deps;
    this.serveConfig = serveConfig;
    this.cache = { at: -Infinity, files: new Map(), loaded: new Map() };
  }

  async refresh() {
    if (this.deps.now() - this.cache.at < 30_000) return;
    const files = new Map();
    if (this.serveConfig) {
      try {
        const c = JSON.parse(await this.deps.readFile(this.serveConfig, 'utf8'));
        const models = c?.serve?.models ?? c?.models ?? {};
        for (const [name, m] of Object.entries(models)) {
          const src = typeof m === 'string' ? m : m?.src;
          // a local path or a registry path: the file name says which build it is
          if (typeof src === 'string' && src) files.set(name, basename(src));
        }
      } catch {
        /* no readable config: names only */
      }
    }
    const loaded = new Map();
    const r = await listModels({ qvac: this.qvac, deps: this.deps });
    if (r.ok) for (const m of r.models) if (m.created) loaded.set(m.id, m.created);
    this.cache = { at: this.deps.now(), files, loaded };
  }

  /** @returns {Promise<{ model: string, file: string|null, loaded: string|null }>} */
  async about(name) {
    await this.refresh();
    const created = this.cache.loaded.get(name);
    return { model: name, file: this.cache.files.get(name) ?? null, loaded: created ? new Date(created * 1000).toISOString() : null };
  }
}

/**
 * The trace a component writes to: the store plus the versions to stamp on
 * every row. `record` never throws: a failed write is logged, the work goes on.
 */
export class Trace {
  constructor({ store, models, version, log = console.log }) {
    this.store = store;
    this.models = models;
    this.version = version;
    this.log = log;
  }

  /** Stamp the model's file and load time on a row that names a model. */
  async model(row) {
    if (!row.model || !this.models) return row;
    const a = await this.models.about(row.model).catch(() => null);
    return { ...row, modelFile: a?.file ?? null, modelLoaded: a?.loaded ?? null };
  }

  async record(row) {
    try {
      return this.store.addDecision({ ...(await this.model(row)), appVersion: this.version });
    } catch (e) {
      this.log(`[trace] ${row.documentId ?? '-'} ${row.step}: ${e?.message || e}`);
      return null;
    }
  }

  async recordAsk(row) {
    try {
      return this.store.addAsk({ ...(await this.model(row)), appVersion: this.version });
    } catch (e) {
      this.log(`[trace] ask: ${e?.message || e}`);
      return null;
    }
  }
}
