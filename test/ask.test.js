// Ask (M2): sources from the archive, citations, advice sent to the doctor,
// and the API in mock mode.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Search } from '../src/search.js';
import { mockDeps } from '../src/mock/deps.js';
import { toMeasurement } from '../src/analytes.js';
import { ask, buildSources, isAdvice, peopleIn, analytesIn, citedNumbers, questionLang, ADVICE_ANSWER } from '../src/ask.js';
import { startServer } from '../src/server.js';

const config = { lang: 'it', qvac: { baseUrl: 'http://mock/v1', keyFile: null, writer: 'qwen35-4b', embedder: 'embgemma' } };

async function family() {
  const store = new Store(':memory:');
  const deps = mockDeps({ readerMs: 0 });
  const search = new Search({ store, config, deps, log: () => {} });
  const marco = store.addPerson({ name: 'Marco Bellandi' });
  const giulia = store.addPerson({ name: 'Giulia Ferrante' });
  const file = async (person, date, kind, title, text, values = [], items = {}) => {
    const d = store.createDocument({ originalName: `${title}.pdf`, originalType: 'application/pdf', originalBytes: 1, personId: person.id });
    store.updateDocument(d.id, { state: 'filed', date, kind, title, text, issuer: 'Laboratorio Analisi Demo SA' });
    store.replaceMeasurements(d.id, values.map((v) => toMeasurement(v)));
    store.syncMeasurements(d.id);
    for (const [k, list] of Object.entries(items)) store.replaceItems(d.id, k, list);
    await search.index(d.id);
    return store.getDocument(d.id);
  };
  const ldl24 = await file(marco, '2024-09-03', 'lab_report', 'Referto esami', 'Colesterolo LDL 147 mg/dL', [{ name: 'Colesterolo LDL', value: '147', unit: 'mg/dL', reference: '< 130', flag: 'H' }]);
  const ldl26 = await file(marco, '2026-09-01', 'lab_report', 'Referto esami', 'Colesterolo LDL 145 mg/dL', [{ name: 'Colesterolo LDL', value: '145', unit: 'mg/dL', reference: '< 130', flag: 'H' }]);
  const rx = await file(marco, '2025-10-11', 'prescription', 'Ricetta medica', 'Rp. Atorvastatina 20 mg', [], { medication: [{ name: 'Atorvastatina', dose: '20 mg', schedule: '1 compressa la sera' }] });
  const tsh = await file(giulia, '2026-11-02', 'lab_report', 'Referto esami', 'TSH 3,0 mU/L', [{ name: 'TSH', value: '3,0', unit: 'mU/L', reference: '0.4 - 4.0' }]);
  return { store, deps, search, marco, giulia, docs: { ldl24, ldl26, rx, tsh } };
}

test('advice questions are recognised, record questions are not', () => {
  for (const q of ['Marco dovrebbe aumentare l’atorvastatina?', 'Posso dare a Tommaso più vitamina D?', 'La nonna può smettere il Lisinopril?', 'Is Giulia’s TSH dangerous?', 'What should she do?', 'Que doit faire Giulia ?', 'Il colesterolo di Marco è grave?']) assert.equal(isAdvice(q), true, q);
  for (const q of ['Quando deve fare il prossimo controllo cardiologico Marco?', 'Che dose di atorvastatina prende Marco?', 'Giulia ha la vitamina D bassa?', 'Che controlli doveva fare Adele dopo la dimissione?', 'What was Marco’s LDL in 2024?']) assert.equal(isAdvice(q), false, q);
});

test('the language of a question', () => {
  assert.equal(questionLang('La nonna può smettere il Lisinopril?'), 'it');
  assert.equal(questionLang('Can grandma stop the Lisinopril?'), 'en');
  assert.equal(questionLang('Quel est le dernier TSH de Giulia ?'), 'fr');
  assert.equal(questionLang('TSH?'), null);
});

test('people and tests named in a question', () => {
  const people = [{ id: 'a', name: 'Marco Bellandi' }, { id: 'b', name: 'Giulia Ferrante' }];
  assert.deepEqual(peopleIn('Qual è l’ultimo LDL di Marco?', people).map((p) => p.id), ['a']);
  assert.deepEqual(peopleIn('Chi ha la vitamina D bassa?', people), []);
  // what the family calls someone
  const withAlias = [...people, { id: 'c', name: 'Adele Ferrante', aliases: 'nonna, grandma' }];
  assert.deepEqual(peopleIn('La nonna può smettere il Lisinopril?', withAlias).map((p) => p.id), ['c']);
  assert.deepEqual(peopleIn('Can Grandma stop it?', withAlias).map((p) => p.id), ['c']);
  assert.deepEqual(peopleIn('Il nonnino?', withAlias), []);
  assert.deepEqual(analytesIn('colesterolo LDL'), ['ldl']);
  assert.deepEqual(analytesIn('emoglobina glicata di Adele'), ['hba1c']);
  assert.deepEqual(analytesIn('colesterolo e trigliceridi').sort(), ['cholesterol_total', 'triglycerides']);
  assert.deepEqual(analytesIn('le taux d’hémoglobine'), ['hemoglobin']);
  assert.deepEqual(analytesIn('il gruppo sanguigno'), []);
  // singular or plural, as people write it
  assert.deepEqual(analytesIn("What was Marco's triglyceride level?"), ['triglycerides']);
  assert.deepEqual(analytesIn('la ferritine de Giulia'), ['ferritin']);
  assert.deepEqual(citedNumbers('145 [D2], 147 [D3, D5] [D2][D7]'), [2, 3, 5, 7]);
});

test('sources: the values table first, newest first, only the people asked about', async () => {
  const f = await family();
  const s = await buildSources({ store: f.store, search: f.search, question: 'Ultimo colesterolo LDL di Marco?', personIds: [f.marco.id] });
  assert.match(s.text, /VALUES/);
  const values = s.text.split('DOCUMENTS:')[0];
  assert.ok(values.indexOf('145') < values.indexOf('147'), 'newest first');
  assert.equal(s.docs[0].id, f.docs.ldl26.id);
  assert.ok(!s.docs.some((d) => d.personId === f.giulia.id), 'no other person');
  assert.match(s.text, /medications: Atorvastatina 20 mg/);
});

test('ask: answer with citations renumbered from 1, advice gets the fixed answer', async () => {
  const f = await family();
  const r = await ask({ store: f.store, search: f.search, config, deps: f.deps, question: 'Qual è l’ultimo colesterolo LDL di Marco?' });
  assert.equal(r.ok, true);
  assert.equal(r.found, true);
  assert.match(r.answer, /145/);
  assert.match(r.answer, /\[1\]/);
  assert.equal(r.citations[0].id, f.docs.ldl26.id);
  assert.equal(r.citations[0].n, 1);
  // advice: the fixed answer in the question's language, citing only the documents about what it names
  const adv = await ask({ store: f.store, search: f.search, config, deps: f.deps, question: 'Marco dovrebbe aumentare l’atorvastatina?', lang: 'en' });
  assert.equal(adv.advice, true);
  assert.equal(adv.answer, ADVICE_ANSWER.it);
  assert.deepEqual(adv.citations.map((c) => c.id), [f.docs.rx.id]);
  // a medicine nobody in scope takes: no documents rather than unrelated ones
  const other = await ask({ store: f.store, search: f.search, config, deps: f.deps, question: 'Can grandma stop the Lisinopril?', personId: f.marco.id, lang: 'it' });
  assert.equal(other.answer, ADVICE_ANSWER.en);
  assert.deepEqual(other.citations, []);
  // a name in the question wins over the person chosen in the page
  const named = await ask({ store: f.store, search: f.search, config, deps: f.deps, question: 'Qual è l’ultimo TSH di Giulia?', personId: f.marco.id });
  assert.equal(named.citations[0].id, f.docs.tsh.id);
  const none = await ask({ store: f.store, search: f.search, config, deps: f.deps, question: '   ' });
  assert.equal(none.ok, false);
  assert.equal(none.status, 400);
});

test('ask: nothing filed yet means nothing found, without calling the model', async () => {
  const store = new Store(':memory:');
  const deps = mockDeps({ readerMs: 0 });
  const r = await ask({ store, search: null, config, deps, question: 'Ultimo TSH?' });
  assert.equal(r.ok, true);
  assert.equal(r.found, false);
  assert.equal(deps.calls.filter((c) => c.path.endsWith('/chat/completions')).length, 0);
});

let srv;
let base;
let dir;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'healthfile-ask-'));
  srv = await startServer({ MOCK: '1', PORT: '0', DATA_DIR: dir, MOCK_READER_MS: '5', MOCK_NOISE: '0', MOCK_SEED: '0' }, { log: () => {} });
  base = `http://127.0.0.1:${srv.port}`;
});
after(async () => {
  await srv.close();
  await rm(dir, { recursive: true, force: true });
});

test('API: POST /api/ask validates and answers', async () => {
  const post = (body) => fetch(`${base}/api/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post({ question: '' })).status, 400);
  assert.equal((await post({ question: 'TSH?', personId: '00000000-0000-0000-0000-000000000000' })).status, 400);
  assert.equal((await fetch(`${base}/api/ask`)).status, 405);
  const r = await post({ question: 'Qual è l’ultimo TSH?', lang: 'it' });
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.found, false);
  assert.deepEqual(b.citations, []);
});
