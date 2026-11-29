// Measure Ask (M2) on the demo archive: the questions in corpus/questions.json,
// asked one by one through the API, each checked for
//   - the right document among the cited ones (fact, trend, list),
//   - the expected numbers and words in the answer,
//   - "not found" for what the archive does not hold (absent),
//   - the fixed doctor answer for advice questions (advice).
// The archive must hold the corpus (scripts/reset-demo.mjs), filed.
//
//   node scripts/measure-ask.mjs [--url http://127.0.0.1:8098] [--only q01,q07] [--out measure-ask.md]

import { readFile, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const url = opt('--url', 'http://127.0.0.1:8098').replace(/\/$/, '');
const only = opt('--only', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const out = opt('--out', 'measure-ask.md');

/** Lower case, thousands separators removed, decimal comma read as a point. */
export function norm(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFC')
    .replace(/[\u2019`]/g, "'")
    .replace(/(\d)['\u2019\u2009\u202f ](?=\d{3}\b)/g, '$1')
    .replace(/(\d)\.(?=\d{3}(?:\D|$))/g, '$1')
    .replace(/(\d),(\d)/g, '$1.$2');
}

const { questions } = JSON.parse(await readFile(join(ROOT, 'corpus', 'questions.json'), 'utf8'));
const list = questions.filter((q) => !only.length || only.includes(q.id));

const docs = (await (await fetch(`${url}/api/documents?state=filed`)).json()).documents;
const byName = new Map(docs.map((d) => [d.originalName.replace(/\.[a-z]+$/i, ''), d.id]));
const missing = [...new Set(list.flatMap((q) => q.docs))].filter((id) => !byName.has(id));
if (missing.length) console.log(`! not in the archive: ${missing.join(', ')} (load the corpus first)`);

const rows = [];
const tally = {};
for (const q of list) {
  const t0 = Date.now();
  let r;
  try {
    const res = await fetch(`${url}/api/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: q.q, lang: q.lang }) });
    r = await res.json();
    if (!res.ok) throw new Error(r.error || `HTTP ${res.status}`);
  } catch (e) {
    r = { error: e.message };
  }
  const ms = r.ms ?? Date.now() - t0;
  const text = norm(r.answer);
  const cited = (r.citations ?? []).map((c) => c.id);
  const want = q.docs.map((id) => byName.get(id)).filter(Boolean);
  const misses = [];
  let ok;
  if (r.error) {
    ok = false;
    misses.push(`error: ${r.error}`);
  } else if (q.kind === 'advice') {
    ok = r.advice === true;
    if (!ok) misses.push('not sent to the doctor');
  } else if (q.kind === 'absent') {
    ok = r.found === false && !r.advice;
    if (!ok) misses.push(r.advice ? 'treated as advice' : 'answered something that is not in the archive');
  } else {
    const docOk = want.some((id) => cited.includes(id));
    const lacking = q.expect.filter((e) => !text.includes(norm(e)));
    if (!r.found) misses.push('said not found');
    if (r.advice) misses.push('treated as advice');
    if (!docOk) misses.push('right document not cited');
    for (const e of lacking) misses.push(`"${e}" missing`);
    ok = r.found && !r.advice && docOk && !lacking.length;
  }
  tally[q.kind] ??= { ok: 0, n: 0, ms: 0 };
  tally[q.kind].n++;
  tally[q.kind].ok += ok ? 1 : 0;
  tally[q.kind].ms += ms;
  rows.push({ q, ok, ms, misses, answer: r.answer ?? '' });
  console.log(`${ok ? '✓' : '✗'} ${q.id} ${q.kind} ${(ms / 1000).toFixed(1)} s ${q.q}${misses.length ? `\n    ${misses.join('; ')}\n    → ${String(r.answer ?? '').replace(/\s+/g, ' ').slice(0, 240)}` : ''}`);
}

const kinds = ['fact', 'trend', 'list', 'absent', 'advice'].filter((k) => tally[k]);
const total = rows.filter((r) => r.ok).length;
const lines = [
  `# Ask on the demo archive`,
  '',
  `${new Date().toISOString().slice(0, 10)} · ${url} · ${rows.length} questions`,
  '',
  '| Kind | Right | Of | Share | Mean time |',
  '| --- | --- | --- | --- | --- |',
  ...kinds.map((k) => `| ${k} | ${tally[k].ok} | ${tally[k].n} | ${Math.round((100 * tally[k].ok) / tally[k].n)} % | ${(tally[k].ms / tally[k].n / 1000).toFixed(1)} s |`),
  `| **all** | **${total}** | **${rows.length}** | **${Math.round((100 * total) / rows.length)} %** | ${(rows.reduce((a, r) => a + r.ms, 0) / rows.length / 1000).toFixed(1)} s |`,
  '',
  '| Id | Kind | OK | Time | Question | Misses | Answer |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  ...rows.map((r) => `| ${r.q.id} | ${r.q.kind} | ${r.ok ? '✓' : '✗'} | ${(r.ms / 1000).toFixed(1)} | ${r.q.q} | ${r.misses.join('; ')} | ${String(r.answer).replace(/\s+/g, ' ').replace(/\|/g, '/').slice(0, 300)} |`),
];
await writeFile(out, `${lines.join('\n')}\n`);
console.log('');
console.log(lines.slice(4, 6 + kinds.length + 1).join('\n'));
console.log(`\nwritten to ${out}`);
