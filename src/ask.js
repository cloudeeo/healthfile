// Ask (M2): a question in the family's own words, answered only from the
// archive, every fact cited to its document. The model gets three kinds of
// source, all numbered by document ([D1], [D2], ...):
//   - the values table for the tests the question names (from the filed
//     measurements, so numbers come from the reviewed rows, not from prose);
//   - the passages that match the question best (embeddings);
//   - a one-line index of the documents of the people concerned, with their
//     medications, follow-ups and amounts, for "when", "who" and "how much".
// Questions of the kind "what should I do / take / stop" get a fixed answer
// that sends them to the doctor (SPEC section 9), whatever the model says.

import { complete } from './llm/client.js';
import { fingerprint } from './trace.js';
import { normalise, analyteLabel, aliasesOf } from './analytes.js';

export const MAX_QUESTION = 400;
const PASSAGES = 5;
const PASSAGE_CHARS = 1200;
const MAX_VALUE_ROWS = 40;
const MAX_INDEX = 40;

// "should he raise the dose", "posso smettere", "que doit-elle faire": advice, not records
const ADVICE_RE = new RegExp(
  [
    '\\bdovre(bbe|i|bbero|mmo)\\b',
    '\\b(posso|puo|può|possiamo|possono|devo|deve|dobbiamo)\\s+(dare|darle|dargli|prendere|smettere|sospendere|aumentare|diminuire|ridurre|interrompere|cambiare|raddoppiare)',
    '\\b(smettere|sospendere|interrompere|aumentare|diminuire|ridurre|raddoppiare)\\s+(il|la|lo|l|i|le|gli|di|la dose|il dosaggio)\\b',
    '\\bcosa\\s+(devo|deve|dovrebbe|dovrei|possiamo|dobbiamo)\\s+fare\\b',
    '(?:^|\\s)(?:e|è)\\s+(grave|pericolos[oa])\\b',
    '\\bpericolos[oaie]\\b',
    '\\bshould\\b',
    '\\b(can|may|could)\\b[^?.]{0,40}\\b(give|take|stop|quit|increase|reduce|lower|double|skip)\\b',
    '\\b(posso|può|puo|possiamo|possono|devo|deve|dobbiamo)\\b[^?.]{0,30}\\b(smettere|sospendere|aumentare|diminuire|ridurre|interrompere|raddoppiare|dare|darle|dargli|prendere)\\b',
    '\\b(peut|peux|puis|peuvent|dois|doit)\\b[^?.]{0,30}\\b(arr[eê]ter|augmenter|diminuer|r[ée]duire|donner|prendre)\\b',
    '\\bwhat\\s+(do|does|should)\\s+(i|he|she|we|they)\\s+do\\b',
    '\\b(dangerous|serious)\\b',
    '\\bdevr(ait|ais|ions|aient)\\b',
    '\\b(peut|puis|peux|dois|doit|faut)[- ]?(il|elle|je|on)?\\s+(arr[eê]ter|augmenter|diminuer|r[ée]duire|donner|prendre)',
    '\\bque\\s+(dois|doit|faut)',
    '\\bdangereu(x|se)\\b',
    '\\bgrave\\s*\\?',
  ].join('|'),
  'i',
);

export function isAdvice(question) {
  return ADVICE_RE.test(String(question ?? ''));
}

export const ADVICE_ANSWER = {
  it: 'Questa è una domanda per il medico: HealthFile ritrova e mostra quello che dicono i documenti, ma non dà consigli su cure, dosi o cosa fare. Portala alla prossima visita, insieme ai documenti qui sotto.',
  fr: 'C’est une question pour le médecin : HealthFile retrouve et montre ce que disent les documents, mais ne donne pas de conseils sur les traitements, les doses ou que faire. Posez-la lors de la prochaine visite, avec les documents ci-dessous.',
  en: 'That is a question for the doctor: HealthFile finds and shows what the documents say, but gives no advice on treatment, doses or what to do. Bring it to the next visit, with the documents below.',
};

export const ASK_PROMPT = `You answer questions about one family's medical documents, using only the SOURCES below. Every source is numbered [D1], [D2], ... by document.

Rules:
- Answer in the language of the question, in at most four short sentences or a short list.
- Every fact you state carries the number of the document it comes from, e.g. "LDL 145 mg/dL on 1 September 2026 [D2]". Numbers, units and dates exactly as in the sources.
- "Last" or "latest" means the most recent date. For a change over time give the first and the last value with their dates.
- If the sources do not contain the answer, say so in one sentence and set "found" to false. Never guess and never use general medical knowledge.
- Do not interpret, diagnose or advise. If the question asks what to do, take, stop, change, or whether something is serious, set "advice" to true and only say it is a question for the doctor.

Reply with one JSON object and nothing else: { "answer": string, "found": boolean, "advice": boolean }`;
export const ASK_PROMPT_ID = fingerprint(ASK_PROMPT);

const KIND_WORDS = [
  ['invoice', /\b(fattur\w*|factur\w*|invoice\w*|cost\w*|pagat\w*|prezz\w*|co[uû]t\w*|price|paid)\b/i],
  ['prescription', /\b(ricett\w*|farmac\w*|medicin\w*|m[ée]dicament\w*|prescri\w*|ordonnance\w*|terapi\w*|th[ée]rapie\w*|drug\w*|medication\w*|dose|dosaggio)\b/i],
  ['vaccination', /\b(vaccin\w*)\b/i],
  ['insurance', /\b(polizz\w*|assicura\w*|assurance\w*|insurance|disdett\w*|r[ée]siliation)\b/i],
  ['imaging_report', /\b(radiograf\w*|rx|raggi|radiolog\w*|x-ray|ecograf\w*|risonanza|tac|irm|scanner)\b/i],
  ['discharge', /\b(ricover\w*|dimission\w*|ospedal\w*|hospital\w*|h[oô]pital\w*|hospitalis\w*)\b/i],
  ['letter', /\b(visit\w*|pediatr\w*|cardiolog\w*|controll\w*|follow-up|lettera|letter|lettre)\b/i],
];

/** People a question names, by full name or first name. */
export function peopleIn(question, people) {
  const q = ` ${normalise(question)} `;
  const found = [];
  for (const p of people) {
    const full = normalise(p.name);
    const first = full.split(' ')[0];
    // the names the family uses for them: "nonna", "grandma", "mamie"
    const also = String(p.aliases ?? '').split(',').map((a) => normalise(a)).filter((a) => a.length >= 2);
    const names = [full, first.length >= 3 ? first : null, ...also].filter(Boolean);
    if (names.some((n) => q.includes(` ${n} `))) found.push(p);
  }
  return found;
}

/** Analytes a question names ("LDL", "vitamina D", "ferritine"). */
// singular and plural meet: "triglyceride" and "triglycerides", "ferritine" and "ferritin"
const stem = (w) => (w.length > 4 ? w.replace(/s$/, '').replace(/[ei]$/, '') : w);

export function analytesIn(question) {
  const words = normalise(question).split(' ').filter(Boolean).map(stem);
  const spans = [];
  for (const [alias, id] of aliasesOf()) {
    if (alias.length < 3 && !/^[a-z]+\d/.test(alias)) continue;
    const a = alias.split(' ').map(stem);
    for (let i = 0; i + a.length <= words.length; i++) {
      if (a.every((w, k) => words[i + k] === w)) spans.push({ id, start: i, end: i + a.length });
    }
  }
  // "colesterolo LDL" names LDL, not the total; "emoglobina glicata" names HbA1c, not haemoglobin
  const kept = spans.filter((a) => !spans.some((b) => b !== a && b.id !== a.id && b.start <= a.start && b.end >= a.end && b.end - b.start > a.end - a.start));
  return [...new Set(kept.map((a) => a.id))];
}

export function kindsIn(question) {
  return KIND_WORDS.filter(([, re]) => re.test(question)).map(([k]) => k);
}

const one = (s, max = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * The numbered sources for a question.
 * @returns {Promise<{ docs: object[], text: string }>}
 */
export async function buildSources({ store, search, question, personIds = [] }) {
  const people = store.listPeople();
  const nameOf = (id) => people.find((p) => p.id === id)?.name ?? '?';
  const inScope = (d) => d.state === 'filed' && (!personIds.length || personIds.includes(d.personId));
  const order = [];
  const seen = new Map();
  const add = (d, via) => {
    if (!d || !inScope(d) || seen.has(d.id)) return seen.get(d?.id);
    const entry = { n: order.length + 1, doc: d, passages: [], via };
    seen.set(d.id, entry);
    order.push(entry);
    return entry;
  };

  // 1. the values table for the tests the question names
  const analytes = analytesIn(question);
  const rows = [];
  for (const a of analytes) {
    for (const pid of personIds.length ? personIds : people.map((p) => p.id)) rows.push(...store.listMeasurements({ personId: pid, analyte: a }));
  }
  rows.sort((x, y) => String(y.date).localeCompare(String(x.date)));
  const valueLines = [];
  const fromValues = new Set();
  for (const m of rows.slice(0, MAX_VALUE_ROWS)) {
    const e = add(store.getDocument(m.documentId), 'values');
    if (!e) continue;
    fromValues.add(e.doc.id);
    valueLines.push(`${nameOf(m.personId)} · ${m.date ?? 'undated'} · ${analyteLabel(m.analyte)} (printed "${one(m.name, 60)}"): ${m.value}${m.unit ? ` ${m.unit}` : ''}${m.reference ? ` (reference ${m.reference})` : ''}${m.flag ? ` flag ${m.flag}` : ''} [D${e.n}]`);
  }

  // 2. the passages closest to the question
  const r = search ? await search.query(question, { personId: personIds.length === 1 ? personIds[0] : null, k: PASSAGES * 2 }) : { ok: false };
  if (r.ok) {
    let used = 0;
    for (const h of r.hits) {
      if (used >= PASSAGES) break;
      const e = add(store.getDocument(h.documentId), 'passage');
      if (!e) continue;
      e.passages.push(one(h.text, PASSAGE_CHARS));
      used++;
    }
  }

  // 3. documents of the kinds the question names, then the index of the rest
  const kinds = kindsIn(question);
  const all = store.listDocuments({ state: 'filed', limit: 500 }).filter(inScope);
  for (const d of all.filter((x) => kinds.includes(x.kind))) add(d, 'kind');
  for (const d of all.slice(0, MAX_INDEX)) add(d, 'index');

  const lines = [];
  for (const e of order) {
    const d = e.doc;
    const items = store.listItems(d.id);
    const meds = items.filter((i) => i.kind === 'medication').map((i) => [i.name, i.dose, i.schedule].filter(Boolean).join(' '));
    const fups = items.filter((i) => i.kind === 'follow_up').map((i) => [i.what, i.when].filter(Boolean).join(' '));
    const amount = items.find((i) => i.kind === 'amount');
    lines.push(`[D${e.n}] ${d.date ?? 'undated'} · ${nameOf(d.personId)} · ${d.kind} · ${one(d.title, 80)}${d.issuer ? ` · ${one(d.issuer, 80)}` : ''}`);
    if (meds.length) lines.push(`  medications: ${meds.join('; ')}`);
    if (fups.length) lines.push(`  follow-ups: ${fups.join('; ')}`);
    if (amount?.total != null) lines.push(`  amount: ${amount.total} ${amount.currency ?? ''}`.trimEnd());
    for (const p of e.passages) lines.push(`  text: ${p}`);
  }
  const text = [valueLines.length ? `VALUES (from the reviewed tables):\n${valueLines.join('\n')}` : null, `DOCUMENTS:\n${lines.join('\n')}`].filter(Boolean).join('\n\n');
  // how each source got in front of the model, for the trace: the values table, a passage, the kind named, the index
  return { docs: order.map((e) => e.doc), text, fromValues, via: order.map((e) => e.via) };
}

const LANG_MARKERS = {
  it: /\b(il|lo|la|di|che|per|non|qual|quale|quanto|quando|come|cosa|ultimo|ultima|della|nel|nella|può|puo|posso|dovrebbe|nonna|farmaci)\b/g,
  fr: /\b(le|les|des|une|est|pour|quel|quelle|quand|comment|dernier|derni[eè]re|du|au|peut|doit|grand-m[eè]re|m[ée]dicaments)\b/g,
  en: /\b(the|what|which|when|how|is|was|latest|last|can|should|of|grandma|medicines)\b/g,
};

/** The language a question is written in, when its words say so clearly; else null. */
export function questionLang(question) {
  const q = String(question ?? '').toLowerCase();
  const scores = Object.entries(LANG_MARKERS).map(([l, re]) => [l, (q.match(re) || []).length]).sort((a, b) => b[1] - a[1]);
  return scores[0][1] > 0 && scores[0][1] > scores[1][1] ? scores[0][0] : null;
}

/** Documents an advice question is about: a medicine it names, or a test it names. */
function adviceDocs(store, question, docs, fromValues) {
  const words = new Set(normalise(question).split(' ').filter((w) => w.length >= 4));
  return docs.filter((d) => {
    if (fromValues.has(d.id)) return true;
    return store.listItems(d.id, 'medication').some((m) => normalise(m.name).split(' ').some((w) => words.has(w)));
  });
}

/** [D3], [D3, D5], [D3][D5] → the document numbers cited, in order, once each. */
export function citedNumbers(answer) {
  const out = [];
  for (const m of String(answer).matchAll(/\[(D\d+(?:\s*[,;]\s*D?\d+)*)\]/g)) {
    for (const part of m[1].split(/[,;]/)) {
      const n = Number(part.replace(/\D/g, ''));
      if (n && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

function parseAnswer(content) {
  const s = String(content ?? '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const o = JSON.parse(s.slice(start, end + 1));
      if (typeof o.answer === 'string') return { answer: o.answer.trim(), found: o.found !== false, advice: o.advice === true };
    } catch {
      /* fall through */
    }
  }
  return s ? { answer: s, found: true, advice: false } : null;
}

/**
 * @returns {Promise<{ ok: true, answer, found, advice, citations, ms } | { ok: false, status, error }>}
 */
export async function ask({ store, search, config, deps, question, personId = null, lang = null }) {
  const q = one(question, MAX_QUESTION);
  if (!q) return { ok: false, status: 400, error: 'question is required' };
  const t0 = deps.now();
  const uiLang = ['it', 'fr', 'en'].includes(lang) ? lang : config.lang;
  const people = store.listPeople();
  // a name in the question wins over the person chosen in the page
  const named = peopleIn(q, people).map((p) => p.id);
  const personIds = named.length ? named : personId ? [personId] : [];
  const outLang = questionLang(q) ?? uiLang;
  const { docs, text, fromValues, via } = await buildSources({ store, search, question: q, personIds });
  const sources = docs.map((d, i) => ({ n: i + 1, id: d.id, title: d.title, via: via[i] }));
  // who decided the answer: the advice rule, the writer model, or nobody (no documents)
  const trace = (actor, who, extra = {}) => ({ question: q, actor, who, sources, ...extra });
  const cite = (ns) =>
    ns
      .map((n) => docs[n - 1])
      .filter(Boolean)
      .map((d, i) => ({ n: i + 1, id: d.id, title: d.title, kind: d.kind, date: d.date, personId: d.personId, issuer: d.issuer }));

  // advice: a fixed answer, with the documents the question is about so they can be brought along
  // advice: the fixed answer, with only the documents the question is about (the medicine or the test it names), to bring along
  if (isAdvice(q)) {
    const about = adviceDocs(store, q, docs, fromValues).slice(0, 4);
    return { ok: true, answer: ADVICE_ANSWER[outLang], found: true, advice: true, citations: cite(about.map((d) => docs.indexOf(d) + 1)), ms: deps.now() - t0, trace: trace('rule', 'advice-question') };
  }
  if (!docs.length) return { ok: true, answer: null, found: false, advice: false, citations: [], ms: deps.now() - t0, trace: trace('rule', 'no-documents') };
  const byModel = (extra) => trace('model', config.qvac.writer, { model: config.qvac.writer, prompt: ASK_PROMPT_ID, ...extra });

  const today = new Date(deps.now()).toISOString().slice(0, 10);
  const r = await complete({
    qvac: config.qvac,
    deps,
    model: config.qvac.writer,
    json: true,
    maxTokens: 600,
    temperature: 0,
    timeoutMs: 120_000,
    messages: [
      { role: 'system', content: ASK_PROMPT },
      { role: 'user', content: `Today is ${today}. Family: ${people.map((p) => (p.aliases ? `${p.name} (also called ${p.aliases})` : p.name)).join(', ')}.\n\nSOURCES\n${text}\n\nQUESTION: ${q}` },
    ],
  });
  if (!r.ok) return { ok: false, status: 502, error: r.error };
  const a = parseAnswer(r.content);
  if (!a) return { ok: false, status: 502, error: 'the model gave no answer' };
  if (a.advice) return { ok: true, answer: ADVICE_ANSWER[outLang], found: true, advice: true, citations: cite(adviceDocs(store, q, docs, fromValues).slice(0, 4).map((d) => docs.indexOf(d) + 1)), ms: deps.now() - t0, trace: byModel({ modelSaid: 'advice' }) };
  // renumber the cited documents 1..n in the order they appear, and drop numbers that point nowhere
  const ns = citedNumbers(a.answer).filter((n) => docs[n - 1]);
  const map = new Map(ns.map((n, i) => [n, i + 1]));
  const answer = a.answer.replace(/\[(D\d+(?:\s*[,;]\s*D?\d+)*)\]/g, (_, inner) => {
    const kept = inner
      .split(/[,;]/)
      .map((p) => map.get(Number(p.replace(/\D/g, ''))))
      .filter(Boolean);
    return kept.length ? kept.map((k) => `[${k}]`).join('') : '';
  });
  return { ok: true, answer: answer.trim(), found: a.found && ns.length > 0, advice: false, citations: cite(ns), ms: deps.now() - t0, trace: byModel() };
}
