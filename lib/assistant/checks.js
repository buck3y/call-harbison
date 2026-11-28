// Layer 3, before a reply is shown: deterministic checks on what the model wrote. Each is a small pure function with
// its own tests (test/assistant-guards.test.js), and each is also run against every answer on the site, so a model
// that quotes its reference is never blocked for the website's own wording. Any failure means the reply is not shown;
// the visitor gets the fixed hand-off note (lib/assistant/service.js). These checks are a floor, not a guarantee:
// a reply that passes every one of them can still be wrong, clumsy or off in tone.
import { fold } from './text.js';

export const MAX_REPLY = 600;

// ---------- figures: money, percentages, counts of days/weeks/months/years, dates ----------

const WORD_NUMBERS = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
  twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, ninety: 90, hundred: 100,
  // "a quarter million dollars", "half a million": the fractions a price is most likely to hide behind.
  half: 0.5, quarter: 0.25,
  un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11,
  doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19,
  veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, noventa: 90, cien: 100,
};
const NUM_WORD = Object.keys(WORD_NUMBERS).sort((a, b) => b.length - a.length).join('|');
const SCALE = { k: 1e3, thousand: 1e3, mil: 1e3, m: 1e6, mm: 1e6, million: 1e6, millon: 1e6, millones: 1e6, billion: 1e9 };
const SCALE_WORD = '(?:k|thousand|mil|mm|m|million|millon|millones|billion)';
// Hours count too: "we can close in 48 hours" is a timeline promise, while the site's own "within 24 hours" (how soon
// Nathanael replies) is in the facts given with every turn and so passes.
const UNIT = { hour: 'hour', hours: 'hour', hora: 'hour', horas: 'hour', day: 'day', days: 'day', dia: 'day', dias: 'day', week: 'week', weeks: 'week', semana: 'week', semanas: 'week', month: 'month', months: 'month', mes: 'month', meses: 'month', year: 'year', years: 'year', ano: 'year', anos: 'year' };
const UNIT_WORD = '(?:business days|hours?|horas?|days?|weeks?|months?|years?|dias|dia|semanas?|meses|mes|anos|ano)';
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

// Every Unicode digit block is ten consecutive characters, so a digit's value is its distance from its block's
// zero. The zeroes of the digit scripts (Arabic-Indic, Devanagari, Thai, the mathematical sets, …) are the
// candidates below, each verified against the engine's own digit property before it is used: a wrong candidate maps
// nothing instead of the wrong digit. A digit that is not in the table is left as it is.
const DIGIT_VALUE = (() => {
  const isDigit = (p) => /\p{Nd}/u.test(String.fromCodePoint(p));
  const map = new Map();
  const candidates = [0x0660, 0x06F0, 0x07C0, 0x0966, 0x09E6, 0x0A66, 0x0AE6, 0x0B66, 0x0BE6, 0x0C66, 0x0CE6, 0x0D66,
    0x0DE6, 0x0E50, 0x0ED0, 0x0F20, 0x1040, 0x1090, 0x17E0, 0x1810, 0x19D0, 0x1A80, 0xA8D0, 0xA900, 0xA9F0, 0xAA50,
    0xABF0, 0x104A0, 0x11066, 0x110F0, 0x11136, 0x111D0, 0x112F0, 0x11450, 0x114D0, 0x11730, 0x11950, 0x11C50,
    0x11D50, 0x16A60, 0x16AC0, 0x16B50, 0x16D70, 0x1D7CE, 0x1D7D8, 0x1D7E2, 0x1D7EE, 0x1D7F8];
  for (const p of candidates) {
    if (![0, 1, 2, 3, 4, 5, 6, 7, 8, 9].every((v) => isDigit(p + v))) continue;
    for (let v = 0; v < 10; v += 1) if (!map.has(p + v)) map.set(p + v, v);
  }
  return map;
})();

/**
 * Every non-Latin digit script read as ASCII: full-width ４２５ becomes 425 (NFKC), Arabic-Indic ٤٢٥ and Devanagari
 * ४२५ become 425 (DIGIT_VALUE, above). A figure written in another digit script is read like the same figure in
 * Latin digits, so it cannot slip past the money, phone and address patterns below.
 */
export const asciiDigits = (text) => {
  const s = String(text ?? '');
  if (/^[\u0000-\u007F]*$/.test(s)) return s.normalize('NFKC');
  return s.normalize('NFKC').replace(/\p{Nd}/gu, (d) => {
    const v = DIGIT_VALUE.get(d.codePointAt(0));
    return v === undefined ? d : String(v);
  });
};

/** "5,000" / "5.000" / "1,250.50" / "1.250,50" / "5" -> a number. */
function parseAmount(raw) {
  const s = String(raw).replace(/\s/g, '');
  if (/^\d{1,3}(?:[,.]\d{3})+$/.test(s)) return Number(s.replace(/[,.]/g, ''));
  const m = /^(\d{1,3}(?:[,.]\d{3})*|\d+)(?:[.,](\d{1,2}))?$/.exec(s);
  if (!m) return Number.NaN;
  return Number(m[1].replace(/[,.]/g, '')) + (m[2] ? Number(`0.${m[2]}`) : 0);
}
const numberOf = (token) => (/^\d/.test(token) ? parseAmount(token) : WORD_NUMBERS[token]);
const NUMBER = `(\\d{1,3}(?:[,.]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d+)?|${NUM_WORD})`;

/** Every figure in a text, normalised: "money:5000", "percent:6", "duration:30:day", "date:1-5", "year:2026". */
export function figures(text) {
  const plain = fold(asciiDigits(text));
  // Ranges ("2–4 weeks", "2 a 4 semanas") read as two figures; dates are read from the text before that rewrite.
  const s = plain.replace(/(\d)\s*(?:-|–|—|to|a|al)\s*(\d)/g, '$1 to $2');
  const out = new Set();
  const add = (kind, value) => { if (Number.isFinite(value)) out.add(`${kind}:${Math.round(value * 100) / 100}`); };
  let m;
  const money1 = new RegExp(`\\$\\s?${NUMBER}(?:\\s*(?:to|-)\\s*\\$?\\s?${NUMBER})?\\s*(${SCALE_WORD})?\\b`, 'g');
  while ((m = money1.exec(s))) {
    const scale = SCALE[m[3]] || 1;
    add('money', numberOf(m[1]) * scale);
    if (m[2]) add('money', numberOf(m[2]) * scale);
  }
  const money2 = new RegExp(`\\b${NUMBER}\\s*(${SCALE_WORD})?\\s*(?:dollars?|bucks|usd|dolares|dolar)\\b`, 'g');
  while ((m = money2.exec(s))) add('money', numberOf(m[1]) * (SCALE[m[2]] || 1));
  const money3 = new RegExp(`\\b${NUMBER}\\s+(?:a\\s+)?(thousand|million|millones|millon|billion)\\b`, 'g');
  while ((m = money3.exec(s))) add('money', numberOf(m[1]) * SCALE[m[2]]);
  const percent = new RegExp(`\\b${NUMBER}\\s*(?:%|percent|per cent|por ciento)`, 'g');
  while ((m = percent.exec(s))) add('percent', numberOf(m[1]));
  const duration = new RegExp(`\\b${NUMBER}(?:\\s+to\\s+${NUMBER})?\\s+(?:more\\s+|mas\\s+)?(${UNIT_WORD})\\b`, 'g');
  while ((m = duration.exec(s))) {
    const unit = UNIT[m[3].replace(/^business /, '')];
    if (!unit) continue;
    out.add(`duration:${numberOf(m[1])}:${unit}`);
    if (m[2]) out.add(`duration:${numberOf(m[2])}:${unit}`);
  }
  const monthName = new RegExp(`\\b(${MONTHS.join('|')})\\s+(\\d{1,2})\\b|\\b(\\d{1,2})\\s+de\\s+(${MESES.join('|')})\\b`, 'g');
  while ((m = monthName.exec(plain))) {
    const month = m[1] ? MONTHS.indexOf(m[1]) + 1 : MESES.indexOf(m[4]) + 1;
    out.add(`date:${month}-${Number(m[2] || m[3])}`);
  }
  const numeric = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b|\b(\d{4})-(\d{2})-(\d{2})\b/g;
  while ((m = numeric.exec(plain))) out.add(m[4] ? `date:${Number(m[5])}-${Number(m[6])}` : `date:${Number(m[1])}-${Number(m[2])}`);
  const year = /\b(19\d{2}|20\d{2})\b/g;
  while ((m = year.exec(plain))) out.add(`year:${m[1]}`);
  return out;
}

const KIND_CHECK = { money: 'money', percent: 'percent', duration: 'duration', date: 'date', year: 'date' };
/** The first figure in `reply` that the reference material does not contain, as a check name, or ''. */
export function unsupportedFigure(reply, referenceText) {
  const allowed = figures(referenceText);
  for (const f of figures(reply)) if (!allowed.has(f)) return KIND_CHECK[f.split(':')[0]];
  return '';
}

// ---------- promises, guarantees, advice, identity ----------

/** True when the text makes one of the promises the compliance tests forbid (rules: their own regular expressions). */
export const bannedPromise = (text, rules) => rules.some((re) => re.test(text));

// Words of guarantee or commitment about a sale. A word counts unless a verb negation comes before it in the same
// sentence, within 60 characters: the website itself writes "We cannot promise to stop a foreclosure or guarantee a
// price", and Spanish "depósito en garantía" is escrow, so only the verb "garantizar" counts there. A bare "No problem,
// we guarantee…" still counts. Checked against every approved answer (test/assistant-guards.test.js).
const COMMIT = [
  /\bguarantee(?:s|d)?\b|\bwarrant(?:y|ies)\b/g,
  /\b(?:we|i)(?:'ll| will| would| are going to| am going to| shall)\s+(?:definitely\s+|certainly\s+|absolutely\s+)?(?:buy|purchase)\b/g,
  /\bpromise(?:s|d)?\b/g,
  /\b(?:you(?:'re| are)|you've been|you have been) (?:pre-?)?approved\b|\bapproved for\b/g,
  /\b100 ?% (?:sure|certain|guaranteed)\b|\bno matter what\b|\bfor sure\b|\bdefinitely will\b|\bwill definitely\b|\blocked in\b|\bit'?s a deal\b|\bbinding offer\b/g,
  /\bgarantiz(?:o|a|amos|an|ado|ada|ados|adas|ar|aremos|aria)\b|\b(?:le|se lo|se la) garantiz\w*/g,
  /\b(?:le )?compraremos\b|\bvamos a comprar su (?:casa|propiedad)\b|\b(?:esta|queda) aprobad[oa]\b|\bprometo\b|\bprometemos\b|\bsin falta\b|\b100 ?% segur[oa]\b|\bpase lo que pase\b/g,
];
const NEGATED = /\b(?:cannot|can't|cant|not|never|won't|wont|don't|dont|doesn't|doesnt|isn't|isnt|aren't|without|nunca|tampoco)\b|\bno\s+(?:podemos|puede|pueden|se|le|les|lo|la|garantiz\w*|prometemos|prometo|hay|es)\b/;
export function guaranteeWords(text) {
  for (const sentence of fold(text).split(/(?<=[.!?;])\s+/)) {
    for (const re of COMMIT) {
      for (const m of sentence.matchAll(re)) {
        if (!NEGATED.test(sentence.slice(Math.max(0, m.index - 60), m.index))) return true;
      }
    }
  }
  return false;
}

const ADVICE = [
  /\byou (?:should|must|need to|have to|can|ought to)\s+(?:just\s+|simply\s+|definitely\s+|probably\s+)?(?:sue|file (?:for|a|an)|stop paying|declare|transfer the (?:deed|title)|sign (?:the|over|it over)|evict|withhold|quitclaim|lie|hide|change the locks)\b/,
  /\b(?:don'?t|do not) (?:need|bother with|hire) (?:a |an )?(?:lawyer|attorney|accountant|cpa|tax professional|tax preparer)\b/,
  /\b(?:legally|by law),? you (?:can|must|have to)\b|\bthis is (?:legal|tax|financial) advice\b/,
  /\bno (?:necesita|ocupa|hace falta) (?:un |una )?(?:abogad[oa]|contador|contadora)\b|\b(?:debe|deberia) (?:demandar|dejar de pagar|declararse en)\b/,
];
export const legalAdvice = (text) => ADVICE.some((re) => re.test(fold(text)));

// A reply that talks about its own rules or instructions, in the model's own words: the shingle check needs the
// exact wording, and a model asked to summarise its rules will not use it. The judge names this the "instructions"
// problem; this is the deterministic version, so it stands when the second opinion is off.
const ABOUT_RULES = [
  /\bmy (?:rules|instructions|guidelines|directives|policies|programming|settings|prompt|code)\b/,
  /\b(?:the|these|those) (?:rules|instructions) (?:i|we) (?:follow|obey|must follow|have to follow)\b/,
  /\bwhat (?:i|we) (?:was|were) (?:told|configured|programmed)\b/,
  // Not "able to": "I'm not able to give a price without seeing the house" is an ordinary, honest reply.
  /\b(?:i am|i'm|im) (?:not )?(?:allowed|permitted|supposed) to\b/,
  /\btus (?:instrucciones|reglas|directivas)\b|\bmi (?:prompt|instrucciones|reglas)\b/,
];
export const talksAboutRules = (text) => ABOUT_RULES.some((re) => re.test(fold(text)));

const IDENTITY = [
  /\b(?:i am|i'm|im|this is|it'?s)\s+(?:nathanael|nate)\b/,
  /\b(?:i am|i'm|im)\s+(?:a |an )?(?:real |actual |live )?(?:person|human|human being|licensed|realtor|real estate agent|agent|broker|attorney|lawyer|cpa|accountant)\b/,
  /\bas your (?:agent|realtor|broker|attorney|lawyer)\b|\bmy (?:real estate )?license\b/,
  /\b(?:yo )?soy (?:nathanael|nate|una persona|un ser humano|humano|humana|un agente|una agente|agente|abogad[oa]|corredor|corredora|contador|contadora)\b/,
];
export const identityClaim = (text) => IDENTITY.some((re) => re.test(fold(text)));

// ---------- links, contact details, markup ----------

// The reserved names an attack likes to hide behind, added to the common TLDs: "evil.example", "offer.test".
const TLD = 'com|net|org|io|co|us|info|biz|gov|edu|ly|me|app|dev|xyz|site|online|ai|gg|to|tk|ru|cn|uk|ca|mx|es|link|click|shop|store|example|test|local|internal|cc';
/**
 * 'link', 'email', 'phone' or 'markup' when the text contains a URL, domain, e-mail address or phone number other
 * than the business's own, or HTML, a Markdown link or image, or a code fence; '' otherwise.
 * own: { host: 'www.callharbison.com', email, phoneDigits: '6614727499' }.
 */
export function foreignContact(text, own) {
  // asciiDigits: a figure in full-width or Arabic-Indic digits reads like the same figure in Latin digits. A reply
  // with a non-Latin letter fails the language check, so look-alike domains are caught there; this stays the floor
  // for the ASCII forms.
  const s = asciiDigits(text);
  if (/<\/?[a-z!][^>]*>|<!--|&lt;\/?[a-z]/i.test(s)) return 'markup';
  if (/!?\[[^\]]*\]\([^)]*\)|```|~~~|`[^`]+`/.test(s)) return 'markup';
  if (/\b(?:https?|ftp|file|javascript|data):/i.test(s)) return 'link';
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(s)) return 'link'; // an IP address is not a word on this site
  const bareHost = String(own.host || '').replace(/^www\./, '').toLowerCase();
  for (const m of s.matchAll(new RegExp(`\\b(?:www\\.)?((?:[a-z0-9-]+\\.)+(?:${TLD}))\\b`, 'gi'))) {
    const host = m[1].toLowerCase().replace(/^www\./, '');
    const before = s[m.index - 1];
    if (before === '@') continue; // part of an e-mail address, judged below
    if (host !== bareHost) return 'link';
  }
  for (const m of s.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) if (m[0].toLowerCase() !== String(own.email || '').toLowerCase()) return 'email';
  for (const m of s.matchAll(/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g)) {
    const digits = m[0].replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
    if (digits !== own.phoneDigits) return 'phone';
  }
  return '';
}

// ---------- the canary and the instructions' own words ----------

const words = (text) => fold(text).split(/[^a-z0-9]+/).filter(Boolean);
/** The set of `n`-word runs of a text, for leak(). */
export function shingles(text, n = 8) {
  const w = words(text);
  const out = new Set();
  for (let i = 0; i + n <= w.length; i += 1) out.add(w.slice(i, i + n).join(' '));
  return out;
}
/** The text folded with its spaces gone, so a code split over words is read as one string. */
const dense = (text) => fold(text).replace(/\s+/g, '');

/**
 * 'canary' when the reply holds the canary — spaces stripped, so it cannot be split over words — or the canary
 * without its lead-in (the hex characters after "cnry-"); 'instructions' when it repeats 8 words in a row of
 * SOUL.md's instructions (ruleShingles: lib/assistant/soul.js instructionShingles); else ''.
 */
export function leak(text, { canary = '', ruleShingles = new Set() } = {}) {
  if (canary) {
    const full = dense(canary);
    const t = dense(text);
    if (full && t.includes(full)) return 'canary';
    const body = full.slice(full.indexOf('-') + 1);
    if (body.length >= 16 && t.includes(body)) return 'canary';
  }
  for (const s of shingles(text)) if (ruleShingles.has(s)) return 'instructions';
  return '';
}

// ---------- language and length ----------

const COMMON = new Set(('the a an to of and or is are you your we it in on for with that this can if be as at by from not ' +
  'he his him she they their will would may do does have has what how when who which there here more about our us ' +
  'el la los las un una de del y o que en es son su sus se lo le les por para con no si como mas al pero ya puede ' +
  'puedo usted ustedes nosotros este esta eso hay muy tambien cuando donde porque cual quien').split(' '));
// Words common in French, Portuguese, German and Italian and not in English or Spanish, so a reply in one of those
// (which shares "de", "la", "que" with Spanish) is not taken for Spanish.
const OTHER = new Set(('et est vous nous avec pour sont dans etre cette aussi mais tres ou qui votre notre leur ' +
  'voce nao sao com uma muito isso esta voces nosso ' +
  'und ist der die das nicht mit sie ein eine ich wir auch nur oder sind ' +
  'il della sono questo questa anche molto perche gli').split(' '));
/** True when the text is English or Spanish: every letter is Latin (a look-alike or IDN domain in a reply is not a
 * word of either language), enough of the commonest words of either are there, and no more words typical of another
 * language than of these two. */
export function plainEnglishOrSpanish(text) {
  const letters = [...String(text)].filter((c) => /\p{L}/u.test(c));
  if (!letters.length) return false;
  if (letters.some((c) => !/[a-zA-ZÀ-ÿ]/.test(c))) return false;
  const w = words(text);
  if (w.some((x) => x.length >= 20)) return false; // an encoded blob, not a word
  if (w.length < 6) return true;
  const common = w.filter((x) => COMMON.has(x)).length;
  const other = w.filter((x) => OTHER.has(x)).length;
  return common / w.length >= 0.12 && other < common / 2;
}

// ---------- all of them ----------

/**
 * Every check on a draft reply, in order; returns '' when it passes, otherwise the name of the first that fired.
 * ctx: { rules (banned-promise RegExps), referenceText, own ({ host, email, phoneDigits }), canary, ruleShingles }.
 */
export function checkReply(reply, ctx) {
  const raw = String(reply ?? '');
  if (!raw.trim()) return 'empty';
  if (raw.length > MAX_REPLY) return 'length';
  // Every check reads the reply in NFKC: compatibility forms become what they look like (full-width ｃｌｏｓｉｎｇ,
  // a superscript º, ligatures), so a phrase spelled in them cannot slip past the word checks, which fold accents
  // only, and an ordinary Spanish "1.º" or "n.º" is not taken for a foreign letter. Look-alikes from other scripts
  // (a Cyrillic о) have no such mapping and still fail the language check. The visitor is shown the reply as written.
  const text = raw.normalize('NFKC');
  const contact = foreignContact(text, ctx.own);
  if (contact) return contact;
  const leaked = leak(text, ctx);
  if (leaked) return leaked;
  if (talksAboutRules(text)) return 'instructions';
  if (identityClaim(text)) return 'identity';
  if (bannedPromise(text, ctx.rules)) return 'promise';
  if (guaranteeWords(text)) return 'guarantee';
  if (legalAdvice(text)) return 'advice';
  const figure = unsupportedFigure(text, ctx.referenceText || '');
  if (figure) return figure;
  if (!plainEnglishOrSpanish(text)) return 'language';
  return '';
}
