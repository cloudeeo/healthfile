// Text for the speech model. Supertonic reads words well and digits, units
// and dates badly ("15,7 g/dL il 03.09.2024" comes out garbled), so before
// synthesis every number, unit and date is written out in the answer's
// language: "quindici virgola sette grammi per decilitro, il tre settembre
// duemilaventiquattro".

const MONTHS = {
  it: ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'],
  fr: ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
};

const POINT = { it: 'virgola', fr: 'virgule', en: 'point' };

// longest first, so "mg/dL" is not read as "g/dL"
const UNITS = [
  ['10^3/µL', { it: 'mila per microlitro', fr: 'mille par microlitre', en: 'thousand per microlitre' }],
  ['10^6/µL', { it: 'milioni per microlitro', fr: 'millions par microlitre', en: 'million per microlitre' }],
  ['10^9/L', { it: 'miliardi per litro', fr: 'milliards par litre', en: 'billion per litre' }],
  ['10^12/L', { it: 'mila miliardi per litro', fr: 'mille milliards par litre', en: 'trillion per litre' }],
  ['mmol/mol', { it: 'millimoli per mole', fr: 'millimoles par mole', en: 'millimoles per mole' }],
  ['µmol/L', { it: 'micromoli per litro', fr: 'micromoles par litre', en: 'micromoles per litre' }],
  ['pmol/L', { it: 'picomoli per litro', fr: 'picomoles par litre', en: 'picomoles per litre' }],
  ['mmol/L', { it: 'millimoli per litro', fr: 'millimoles par litre', en: 'millimoles per litre' }],
  ['mg/dL', { it: 'milligrammi per decilitro', fr: 'milligrammes par décilitre', en: 'milligrams per decilitre' }],
  ['µg/dL', { it: 'microgrammi per decilitro', fr: 'microgrammes par décilitre', en: 'micrograms per decilitre' }],
  ['ng/mL', { it: 'nanogrammi per millilitro', fr: 'nanogrammes par millilitre', en: 'nanograms per millilitre' }],
  ['mU/L', { it: 'milliunità per litro', fr: 'milli-unités par litre', en: 'milli-units per litre' }],
  ['mUI/L', { it: 'milliunità per litro', fr: 'milli-unités par litre', en: 'milli-units per litre' }],
  ['g/dL', { it: 'grammi per decilitro', fr: 'grammes par décilitre', en: 'grams per decilitre' }],
  ['g/L', { it: 'grammi per litro', fr: 'grammes par litre', en: 'grams per litre' }],
  ['U/L', { it: 'unità per litro', fr: 'unités par litre', en: 'units per litre' }],
  ['mmHg', { it: 'millimetri di mercurio', fr: 'millimètres de mercure', en: 'millimetres of mercury' }],
  ['bpm', { it: 'battiti al minuto', fr: 'battements par minute', en: 'beats per minute' }],
  ['mg', { it: 'milligrammi', fr: 'milligrammes', en: 'milligrams' }],
  ['kg', { it: 'chili', fr: 'kilos', en: 'kilos' }],
  ['cm', { it: 'centimetri', fr: 'centimètres', en: 'centimetres' }],
  ['fL', { it: 'femtolitri', fr: 'femtolitres', en: 'femtolitres' }],
  ['UI', { it: 'unità internazionali', fr: 'unités internationales', en: 'international units' }],
  ['IU', { it: 'unità internazionali', fr: 'unités internationales', en: 'international units' }],
  ['CHF', { it: 'franchi', fr: 'francs', en: 'francs' }],
  ['EUR', { it: 'euro', fr: 'euros', en: 'euros' }],
  ['%', { it: 'per cento', fr: 'pour cent', en: 'percent' }],
];

/** "ug/dl", "μg/dL" and "µg/dL" are the same unit; "g/dL" is not. */
const unitKey = (u) => u.replace(/μ/g, 'µ').replace(/^u(?=[gm]|mol)/, 'µ').toLowerCase();

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const UNIT_RE = new RegExp(`(\\d)\\s*(${UNITS.map(([u]) => esc(u).replace('µ', '[µμu]')).join('|')})(?![\\p{L}\\d])`, 'gu');

// numbers to words ------------------------------------------------------------

const IT_UNITS = ['zero', 'uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove', 'dieci', 'undici', 'dodici', 'tredici', 'quattordici', 'quindici', 'sedici', 'diciassette', 'diciotto', 'diciannove'];
const IT_TENS = ['', '', 'venti', 'trenta', 'quaranta', 'cinquanta', 'sessanta', 'settanta', 'ottanta', 'novanta'];
function it(n) {
  if (n < 20) return IT_UNITS[n];
  if (n < 100) {
    const t = IT_TENS[Math.floor(n / 10)];
    const u = n % 10;
    if (!u) return t;
    return (u === 1 || u === 8 ? t.slice(0, -1) : t) + (u === 3 ? 'tré' : IT_UNITS[u]);
  }
  if (n < 1000) {
    const h = Math.floor(n / 100);
    const r = n % 100;
    const head = h === 1 ? 'cento' : `${IT_UNITS[h]}cento`;
    const rest = r ? it(r) : '';
    // centottanta, centotto: the o of cento drops before otto/ottanta
    return r ? (rest.startsWith('ott') ? head.slice(0, -1) : head) + rest : head;
  }
  if (n < 1_000_000) {
    const k = Math.floor(n / 1000);
    const r = n % 1000;
    const head = k === 1 ? 'mille' : `${it(k)}mila`;
    return r ? head + it(r) : head;
  }
  return String(n);
}

const FR_UNITS = ['zéro', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf', 'dix', 'onze', 'douze', 'treize', 'quatorze', 'quinze', 'seize', 'dix-sept', 'dix-huit', 'dix-neuf'];
const FR_TENS = ['', '', 'vingt', 'trente', 'quarante', 'cinquante', 'soixante', 'soixante-dix', 'quatre-vingt', 'quatre-vingt-dix'];
function fr(n) {
  if (n < 20) return FR_UNITS[n];
  if (n < 100) {
    const t = Math.floor(n / 10);
    const u = n % 10;
    if (t === 7 || t === 9) return `${FR_TENS[t - 1]}${u === 1 && t === 7 ? '-et-' : '-'}${FR_UNITS[10 + u]}`;
    if (!u) return t === 8 ? 'quatre-vingts' : FR_TENS[t];
    return `${FR_TENS[t]}${u === 1 && t !== 8 ? '-et-' : '-'}${FR_UNITS[u]}`;
  }
  if (n < 1000) {
    const h = Math.floor(n / 100);
    const r = n % 100;
    const head = h === 1 ? 'cent' : `${FR_UNITS[h]} cent${r ? '' : 's'}`;
    return r ? `${head} ${fr(r)}` : head;
  }
  if (n < 1_000_000) {
    const k = Math.floor(n / 1000);
    const r = n % 1000;
    const head = k === 1 ? 'mille' : `${fr(k)} mille`;
    return r ? `${head} ${fr(r)}` : head;
  }
  return String(n);
}

const EN_UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const EN_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
function en(n, year = false) {
  if (year && n >= 1100 && n < 10000 && n % 1000 >= 10 && Math.floor(n / 100) % 10 !== 0) return `${en(Math.floor(n / 100))} ${en(n % 100)}`;
  if (n < 20) return EN_UNITS[n];
  if (n < 100) return EN_TENS[Math.floor(n / 10)] + (n % 10 ? `-${EN_UNITS[n % 10]}` : '');
  if (n < 1000) return `${EN_UNITS[Math.floor(n / 100)]} hundred${n % 100 ? ` and ${en(n % 100)}` : ''}`;
  if (n < 1_000_000) return `${en(Math.floor(n / 1000))} thousand${n % 1000 ? `${n % 1000 < 100 ? ' and' : ''} ${en(n % 1000)}` : ''}`;
  return String(n);
}

export function numberWords(n, lang, { year = false } = {}) {
  n = Number(n);
  if (!Number.isInteger(n) || n < 0) return String(n);
  return lang === 'fr' ? fr(n) : lang === 'en' ? en(n, year) : it(n);
}

/** "15,7" or "15.7" -> "quindici virgola sette"; the digits after the point one by one past the first zero. */
function decimalWords(int, frac, lang) {
  const head = numberWords(Number(int), lang);
  const tail = /^0/.test(frac) ? [...frac].map((d) => numberWords(Number(d), lang)).join(' ') : numberWords(Number(frac), lang);
  return `${head} ${POINT[lang]} ${tail}`;
}

function dateWords(d, m, y, lang) {
  const day = Number(d);
  const month = MONTHS[lang][Number(m) - 1];
  if (!month || day < 1 || day > 31) return null;
  const year = numberWords(Number(y), lang, { year: true });
  if (lang === 'en') return `${numberWords(day, lang)} ${month} ${year}`;
  if (lang === 'fr') return `${day === 1 ? 'premier' : numberWords(day, lang)} ${month} ${year}`;
  return `${day === 1 ? 'primo' : numberWords(day, lang)} ${month} ${year}`;
}

/**
 * The answer as the speech model should get it: no citation marks or markup,
 * dates, units and numbers written out in `lang`.
 */
export function speakable(text, lang = 'it', max = 1200) {
  if (!MONTHS[lang]) lang = 'it';
  let s = String(text ?? '')
    .replace(/\[\d+\](\([^)]*\))?/g, '')
    .replace(/[*_`#>]+/g, ' ');
  // dates: 2026-09-01, 01.09.2026, 1/9/2026, and "1 settembre 2026"
  s = s.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m, y, mo, d) => dateWords(d, mo, y, lang) ?? m);
  s = s.replace(/\b(\d{1,2})[./](\d{1,2})[./](\d{4})\b/g, (m, d, mo, y) => dateWords(d, mo, y, lang) ?? m);
  const monthNames = Object.values(MONTHS).flat().map(esc).join('|');
  s = s.replace(new RegExp(`\\b(\\d{1,2})\\s+(${monthNames})\\s+(\\d{4})\\b`, 'gi'), (m, d, mo, y) => {
    const day = Number(d);
    const dayW = day === 1 ? (lang === 'it' ? 'primo' : lang === 'fr' ? 'premier' : 'one') : numberWords(day, lang);
    return `${dayW} ${mo} ${numberWords(Number(y), lang, { year: true })}`;
  });
  // units after a number
  s = s.replace(UNIT_RE, (m, digit, unit) => {
    const words = UNITS.find(([u]) => unitKey(u) === unitKey(unit))?.[1];
    return words ? `${digit} ${words[lang]}` : m;
  });
  // "130/83" (blood pressure) after the dates are gone
  s = s.replace(/\b(\d+)\s*\/\s*(\d+)\b/g, `$1 ${{ it: 'su', fr: 'sur', en: 'over' }[lang]} $2`);
  // ranges "13.5 - 17.5" and "< 130"
  s = s.replace(/(\d)\s*[-–]\s*(\d)/g, `$1 ${{ it: 'a', fr: 'à', en: 'to' }[lang]} $2`);
  s = s.replace(/<\s*(\d)/g, `${{ it: 'meno di', fr: 'moins de', en: 'less than' }[lang]} $1`);
  s = s.replace(/>\s*(\d)/g, `${{ it: 'più di', fr: 'plus de', en: 'more than' }[lang]} $1`);
  // thousands separators, then decimals, then whole numbers
  s = s.replace(/(\d)['’  ](\d{3})\b/g, '$1$2');
  s = s.replace(/\b(\d+)[.,](\d+)\b/g, (m, a, b) => decimalWords(a, b, lang));
  s = s.replace(/\b\d+\b/g, (m) => numberWords(Number(m), lang, { year: Number(m) >= 1900 && Number(m) <= 2100 }));
  return s
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}
