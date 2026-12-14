// From an upload to a document waiting for review: save the original, render
// the pages, read each one with the vision model (one at a time per model,
// through the slot queue), merge, store. Runs in the background; the page
// polls the document's state. Logs carry ids, counts and timings only.

import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { renderPages, imageSize, sniff, ACCEPTED } from './pages.js';
import { readPage, mergePages } from './reader.js';
import { fingerprint } from '../trace.js';

export class Ingestor {
  /**
   * @param {object} o
   * @param {import('../store.js').Store} o.store
   * @param {object} o.config
   * @param {object} o.deps
   * @param {import('../llm/queue.js').SlotQueue} o.queue
   * @param {import('../trace.js').Trace} [o.trace]
   * @param {(line: string) => void} [o.log]
   */
  constructor({ store, config, deps, queue, trace = null, log = console.log }) {
    this.store = store;
    this.trace = trace;
    this.config = config;
    this.deps = deps;
    this.queue = queue;
    this.log = log;
    this.running = new Map(); // document id -> AbortController
  }

  docDir(id) {
    return join(this.config.dataDir, 'documents', id);
  }

  /**
   * Accept an upload: checks, saves the original, creates the document and
   * starts reading it. Returns the document or an error.
   * @param {{ buffer: Buffer, name: string, type?: string, personId?: string|null }} up
   */
  async accept({ buffer, name, type, personId = null }) {
    if (!buffer?.length) return { ok: false, status: 400, error: 'empty file' };
    if (buffer.length > this.config.ingest.maxFileBytes) return { ok: false, status: 413, error: `larger than ${Math.round(this.config.ingest.maxFileBytes / 1048576)} MB` };
    const mime = sniff(buffer) ?? (ACCEPTED[type] ? type : null);
    if (!mime || !ACCEPTED[mime]) return { ok: false, status: 415, error: 'send a PDF, JPEG, PNG, WebP or HEIC' };
    if (personId && !this.store.getPerson(personId)) return { ok: false, status: 400, error: 'unknown person' };
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const same = this.store.findBySha256(sha256);
    if (same) return { ok: false, status: 409, error: 'this file is already in the archive', document: same };
    const doc = this.store.createDocument({ originalName: String(name || 'document').slice(0, 200), originalType: mime, originalBytes: buffer.length, personId, sha256 });
    const dir = this.docDir(doc.id);
    await this.deps.mkdir(dir);
    await this.deps.writeFile(join(dir, `original.${ACCEPTED[mime]}`), buffer, { mode: 0o600 });
    if (personId) await this.note({ documentId: doc.id, step: 'person', field: 'person', actor: 'person', who: 'uploader', after: this.personRef(personId) });
    this.read(doc.id, mime).catch((e) => this.log(`[ingest] ${doc.id}: ${e?.message || e}`));
    return { ok: true, document: this.store.getDocument(doc.id) };
  }

  /** Read (or re-read) a document's pages. */
  async read(id, mime) {
    const doc = this.store.getDocument(id);
    if (!doc) return;
    mime = mime ?? doc.originalType;
    const dir = this.docDir(id);
    const original = join(dir, `original.${ACCEPTED[mime]}`);
    const ctrl = new AbortController();
    this.running.set(id, ctrl);
    const t0 = this.deps.now();
    try {
      this.store.updateDocument(id, { state: 'reading', error: null });
      const n = await renderPages({ deps: this.deps, original, mime, dir, ...this.config.ingest, maxPages: this.config.ingest.maxPages });
      this.store.updateDocument(id, { pages: n });
      const pages = [];
      let repaired = 0;
      // time spent reading, not waiting in the queue behind other documents
      let readingMs = 0;
      for (let p = 1; p <= n; p++) {
        if (ctrl.signal.aborted) throw new Error('cancelled');
        const file = join(dir, `page-${p}.jpg`);
        const size = await imageSize(this.deps, file);
        const bytes = await this.deps.readFile(file);
        const dataUrl = `data:image/jpeg;base64,${bytes.toString('base64')}`;
        const release = await this.queue.acquire(this.config.qvac.reader, { signal: ctrl.signal });
        this.deps.setHint?.(`${doc.originalName} page ${p}`); // mock mode only: which page is being read (set inside the slot)
        let r;
        try {
          r = await readPage({ qvac: this.config.qvac, deps: this.deps, dataUrl, timeoutMs: this.config.ingest.readerTimeoutMs, signal: ctrl.signal });
        } finally {
          release();
        }
        await this.notePage(id, p, fingerprint(bytes), r);
        if (!r.ok) throw new Error(`page ${p}: ${r.error}`);
        if (r.repaired) repaired++;
        readingMs += r.ms ?? 0;
        this.store.putPage(id, p, { text: r.page.text, raw: r.raw, readerMs: r.ms, width: size?.width ?? null, height: size?.height ?? null });
        pages.push(r.page);
        this.log(`[ingest] ${id} page ${p}/${n} read in ${r.ms} ms${r.repaired ? ' (repaired)' : ''}`);
      }
      const merged = mergePages(pages);
      const current = this.store.getDocument(id);
      const guessed = current.personId ? null : guessPerson(this.store.listPeople(), merged.personHint);
      this.store.updateDocument(id, {
        state: 'review',
        kind: merged.kind,
        date: merged.date,
        title: merged.title,
        issuer: merged.issuer,
        language: merged.language,
        text: merged.text,
        person_hint: merged.personHint,
        reader_model: this.config.qvac.reader,
        reader_ms: readingMs || this.deps.now() - t0,
        // keep a person the uploader chose; otherwise try to match the printed name
        person_id: current.personId ?? guessed,
      });
      await this.noteMerge(id, pages, merged, current.personId ? null : { guessed });
      this.store.replaceMeasurements(id, merged.measurements);
      this.store.replaceItems(id, 'medication', merged.medications);
      this.store.replaceItems(id, 'follow_up', merged.followUps);
      this.store.replaceItems(id, 'amount', merged.amount ? [merged.amount] : []);
      this.log(`[ingest] ${id}: ${n} page(s), ${merged.measurements.length} value(s), read in ${readingMs} ms, ${this.deps.now() - t0} ms with the wait${repaired ? `, ${repaired} repaired` : ''}`);
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 300);
      this.store.updateDocument(id, { state: msg === 'cancelled' ? 'failed' : 'failed', error: msg });
      await this.note({ documentId: id, step: 'failed', actor: 'app', who: 'healthfile', detail: { error: msg } });
      this.log(`[ingest] ${id} failed: ${msg}`);
    } finally {
      this.running.delete(id);
    }
  }

  // The trace ------------------------------------------------------------------

  async note(row) {
    if (this.trace && this.store.getDocument(row.documentId)) await this.trace.record(row);
  }

  personRef(id) {
    const p = id ? this.store.getPerson(id) : null;
    return p ? { id: p.id, name: p.name } : null;
  }

  /** What the models made of one page, then what the rules changed in it. */
  async notePage(id, n, input, r) {
    const repairs = (r.calls ?? []).filter((c) => c.role === 'repair');
    const reads = (r.calls ?? []).filter((c) => c.role === 'read');
    const pg = r.ok ? r.page : null;
    await this.note({
      documentId: id,
      step: 'read',
      page: n,
      actor: 'model',
      model: this.config.qvac.reader,
      prompt: reads[0]?.prompt ?? null,
      input,
      after: pg && { kind: pg.kind, date: pg.date, language: pg.language, personHint: pg.personHint, issuer: pg.issuer, title: pg.title, values: pg.values.length, medications: pg.medications.length, followUps: pg.followUps.length, amount: pg.amount },
      detail: { attempts: reads.map(({ temperature, ms, finish, error }) => ({ temperature, ms, finish, error })), repaired: !!r.repaired, partial: !!r.partial, error: r.ok ? null : r.error },
      ms: reads.reduce((t, c) => t + c.ms, 0),
    });
    for (const c of repairs) {
      await this.note({ documentId: id, step: 'repair', page: n, actor: 'model', model: c.model, prompt: c.prompt, detail: { why: 'the reader did not return JSON', finish: c.finish, error: c.error, fixed: r.ok }, ms: c.ms });
    }
    for (const x of pg?.rules ?? []) {
      await this.note({ documentId: id, step: 'rule', page: n, field: x.field, actor: 'rule', who: x.rule, before: x.before, after: x.after });
    }
  }

  /** How the pages became one document, and whose it was taken to be. */
  async noteMerge(id, pages, merged, person) {
    if (pages.length > 1) {
      for (const [field, how] of [['kind', 'most common kind among the pages'], ['date', 'first page with a date']]) {
        const seen = [...new Set(pages.map((p) => p[field]).filter((v) => v && v !== 'other'))];
        if (seen.length > 1) await this.note({ documentId: id, step: 'rule', field, actor: 'rule', who: 'merge-pages', before: seen, after: merged[field], detail: { how } });
      }
    }
    if (person) {
      await this.note({ documentId: id, step: 'person', field: 'person', actor: 'rule', who: 'person-from-printed-name', before: merged.personHint, after: this.personRef(person.guessed), detail: person.guessed ? null : { why: merged.personHint ? 'no single person matches the printed name' : 'no name printed' } });
    }
    const d = this.store.getDocument(id);
    await this.note({ documentId: id, step: 'proposed', actor: 'app', who: 'healthfile', after: { kind: d.kind, date: d.date, title: d.title, issuer: d.issuer, person: this.personRef(d.personId), values: merged.measurements.length, medications: merged.medications.length, followUps: merged.followUps.length, amount: merged.amount }, detail: { pages: pages.length } });
  }

  cancel(id) {
    const c = this.running.get(id);
    if (!c) return false;
    c.abort();
    return true;
  }

  /** Remove a document and its files. */
  async remove(id) {
    this.cancel(id);
    const ok = this.store.removeDocument(id);
    if (ok) await this.deps.rm(this.docDir(id), { recursive: true, force: true });
    return ok;
  }
}

/** The person whose name appears in the printed hint, when exactly one does. */
export function guessPerson(people, hint) {
  if (!hint) return null;
  const h = hint.toLowerCase();
  const hits = people.filter((p) => {
    const parts = p.name.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
    return parts.length && parts.every((w) => h.includes(w));
  });
  return hits.length === 1 ? hits[0].id : null;
}
