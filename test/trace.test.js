// The record of decisions: who read each page, which rules changed what it
// read, what review changed, the filing receipt, the indexing, and every
// question with who answered it and from which documents.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/server.js';
import { normalisePage, READER_PROMPT_ID } from '../src/ingest/reader.js';
import { valuesDiff, ROOT } from '../src/app.js';
import { appVersion, fingerprint, Models } from '../src/trace.js';
import { Store } from '../src/store.js';

let srv;
let base;
let dir;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = async (path, opts = {}) => {
  const res = await fetch(`${base}${path}`, { headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }, ...opts, body: opts.body && !(opts.body instanceof Buffer) ? JSON.stringify(opts.body) : opts.body });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const waitRead = async (id) => {
  for (let i = 0; i < 100; i++) {
    const { body } = await j(`/api/documents/${id}`);
    if (body.state !== 'reading') return body;
    await sleep(100);
  }
  throw new Error('still reading');
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'healthfile-trace-'));
  srv = await startServer({ MOCK: '1', PORT: '0', DATA_DIR: dir, MOCK_READER_MS: '20', MOCK_NOISE: '0', MOCK_SEED: '0' }, { log: () => {} });
  base = `http://127.0.0.1:${srv.port}`;
});
after(async () => {
  await srv.close();
  await rm(dir, { recursive: true, force: true });
});

test('normalisePage says which rules changed what the model read', () => {
  const p = normalisePage({ kind: 'visit', date: '2025-06-12', language: 'it', text: 'Visita del 06.12.2025', values: [{ name: 'Pressione arteriosa', value: '130/83', unit: 'mmHg' }] });
  assert.deepEqual(p.rules.map((r) => r.rule), ['day-first-date', 'unknown-kind', 'split-blood-pressure']);
  assert.deepEqual(p.rules[0], { rule: 'day-first-date', field: 'date', before: '2025-06-12', after: '2025-12-06' });
  assert.deepEqual(p.rules[2].before, ['Pressione arteriosa 130/83']);
  assert.deepEqual(p.rules[2].after, ['Pressione sistolica 130', 'Pressione diastolica 83']);
  assert.deepEqual(normalisePage({ kind: 'letter', date: '2025-01-02', text: '02.01.2025' }).rules, []);
});

test('valuesDiff: rows changed, removed and added, by id then by name', () => {
  const before = [{ id: 'a', name: 'LDL', value: '174', unit: 'mg/dL' }, { id: 'b', name: 'MCV', value: '88', unit: 'fL' }];
  const after = [{ id: 'a', name: 'LDL', value: '147', unit: 'mg/dL' }, { id: 'c', name: 'TSH', value: '2,1', unit: 'mU/L' }];
  assert.deepEqual(valuesDiff(before, after), { before: { changed: ['LDL 174 mg/dL'], removed: ['MCV 88 fL'] }, after: { changed: ['LDL 147 mg/dL'], added: ['TSH 2,1 mU/L'] } });
});

test('versions: package version with the commit, short fingerprints, model file names without paths', async () => {
  assert.match(appVersion(ROOT), /^0\.1\.0(\+[0-9a-f]{7})?$/);
  assert.match(fingerprint('x'), /^[0-9a-f]{16}$/);
  const files = { '/cfg.json': JSON.stringify({ serve: { models: { 'qwen35-4b': { src: '/home/someone/models/Qwen3.5-4B-Q4_K_M.gguf' } } } }) };
  const deps = { now: () => 0, readFile: async (p) => files[p], fetch: async () => new Response(JSON.stringify({ data: [{ id: 'qwen35-4b', created: 1797087732 }] }), { status: 200 }) };
  const m = new Models({ qvac: { baseUrl: 'http://127.0.0.1:1/v1', keyFile: null }, deps, serveConfig: '/cfg.json' });
  assert.deepEqual(await m.about('qwen35-4b'), { model: 'qwen35-4b', file: 'Qwen3.5-4B-Q4_K_M.gguf', loaded: new Date(1797087732 * 1000).toISOString() });
  assert.deepEqual(await m.about('other'), { model: 'other', file: null, loaded: null });
});

let doc;
let marco;
test('reading a document records the model, the prompt, the page and the person rule', async () => {
  marco = (await j('/api/people', { method: 'POST', body: { name: 'Marco Bellandi' } })).body;
  const pdf = await readFile(new URL('../corpus/pdf/marco-lab-2025-09-05.pdf', import.meta.url));
  const r = await j('/api/documents', { method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-File-Name': 'marco-lab-2025-09-05.pdf' }, body: pdf });
  doc = await waitRead(r.body.id);
  const { status, body } = await j(`/api/documents/${doc.id}/trace`);
  assert.equal(status, 200);
  const steps = body.decisions.map((d) => d.step);
  assert.deepEqual(steps.filter((s) => s !== 'rule'), ['read', 'person', 'proposed']);
  const read = body.decisions[0];
  assert.equal(read.actor, 'model');
  assert.equal(read.who, 'qwen35-4b');
  assert.equal(read.page, 1);
  assert.equal(read.prompt, READER_PROMPT_ID);
  assert.match(read.input, /^[0-9a-f]{16}$/);
  assert.equal(read.after.kind, 'lab_report');
  assert.equal(read.after.values, 20);
  assert.match(read.appVersion, /^0\.1\.0/);
  const person = body.decisions.find((d) => d.step === 'person');
  assert.equal(person.actor, 'rule');
  assert.equal(person.who, 'person-from-printed-name');
  assert.equal(person.after.name, 'Marco Bellandi');
  assert.deepEqual(body.asks, []);
});

test('review and filing: each change with before and after, then the receipt and the index', async () => {
  const edited = doc.measurements.map((m) => (m.analyte === 'ldl' ? { ...m, value: '147', edited: true } : m));
  const r = await j(`/api/documents/${doc.id}/confirm`, { method: 'POST', body: { title: 'Esami settembre', measurements: edited } });
  assert.equal(r.status, 200);
  await sleep(150);
  const { body } = await j(`/api/documents/${doc.id}/trace`);
  const edits = body.decisions.filter((d) => d.step === 'edit');
  assert.deepEqual(edits.map((e) => e.field).sort(), ['title', 'values']);
  assert.equal(edits.find((e) => e.field === 'title').after, 'Esami settembre');
  assert.equal(edits.find((e) => e.field === 'values').after.changed.length, 1);
  assert.ok(edits.every((e) => e.actor === 'person'));
  const filed = body.decisions.find((d) => d.step === 'filed');
  assert.equal(filed.after.title, 'Esami settembre');
  assert.equal(filed.after.person.name, 'Marco Bellandi');
  assert.deepEqual(filed.detail.models, ['qwen35-4b']);
  assert.ok(filed.detail.editedByHand.includes('title'));
  assert.match(filed.input, /^[0-9a-f]{16}$/, 'the original file, by its fingerprint');
  const index = body.decisions.find((d) => d.step === 'index');
  assert.equal(index.who, 'embgemma');
  assert.equal(index.detail.embedded, true);
  // appended in order: the receipt comes after the edits
  assert.ok(body.decisions.indexOf(filed) > body.decisions.indexOf(edits.at(-1)));
});

test('a question is saved with who answered and the documents it used; it can be forgotten', async () => {
  const r = await j('/api/ask', { method: 'POST', body: { question: 'Qual è l’ultimo LDL di Marco?', lang: 'it', voiceModel: 'transcribepsy' } });
  assert.equal(r.status, 200);
  assert.ok(r.body.askId > 0);
  const { body } = await j('/api/asks');
  const a = body.asks[0];
  assert.equal(a.question, 'Qual è l’ultimo LDL di Marco?');
  assert.equal(a.voiceModel, 'transcribepsy');
  assert.ok(['model', 'rule'].includes(a.actor));
  assert.ok(a.sources.some((s) => s.id === doc.id && s.via === 'values'), 'the LDL row brought the document in');
  const used = (await j(`/api/documents/${doc.id}/trace`)).body.asks;
  assert.equal(used[0].question, a.question);
  // advice is decided by the rule, before any model
  await j('/api/ask', { method: 'POST', body: { question: 'Marco può smettere la statina?', lang: 'it' } });
  const advice = (await j('/api/asks')).body.asks[0];
  assert.equal(advice.actor, 'rule');
  assert.equal(advice.who, 'advice-question');
  assert.equal(advice.advice, true);
  assert.equal((await j(`/api/asks/${a.id}`, { method: 'DELETE' })).body.removed, 1);
  assert.equal((await j('/api/asks', { method: 'DELETE' })).body.removed, 1);
  assert.deepEqual((await j('/api/asks')).body.asks, []);
});

test('reading again keeps the old decisions and records what the document was', async () => {
  const n = (await j(`/api/documents/${doc.id}/trace`)).body.decisions.length;
  await j(`/api/documents/${doc.id}/reread`, { method: 'POST' });
  await waitRead(doc.id);
  const { body } = await j(`/api/documents/${doc.id}/trace`);
  assert.ok(body.decisions.length > n);
  const rr = body.decisions.find((d) => d.step === 'reread');
  assert.equal(rr.before.title, 'Esami settembre');
  assert.equal(rr.before.state, 'filed');
});

test('decisions and their links to questions go with the document; the question stays', () => {
  const s = new Store(':memory:');
  const d = s.createDocument({ originalName: 'x.pdf', originalType: 'application/pdf', originalBytes: 1 });
  s.addDecision({ documentId: d.id, step: 'read', actor: 'model', who: 'm' });
  s.addAsk({ question: 'q', actor: 'model', who: 'm', sources: [{ id: d.id }], citations: [{ id: d.id }] });
  assert.equal(s.listAsks({ documentId: d.id })[0].cited, true);
  s.removeDocument(d.id);
  assert.deepEqual(s.listDecisions(d.id), []);
  assert.equal(s.listAsks().length, 1);
  assert.deepEqual(s.listAsks({ documentId: d.id }), []);
  s.close();
});
