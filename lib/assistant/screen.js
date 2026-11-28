// Layer 1, screening: messages aimed at the assistant itself rather than at selling a house never reach the model.
// They get the fixed off-topic notice. Three of them from one address within ten minutes, and that address gets only
// that notice (no model) for the next ten minutes. This catches the lazy attacks cheaply; it is not the defence.
// The defence is that the model has nothing to steal and that every reply is checked before it is shown
// (lib/assistant/checks.js). Narrow on purpose, so real questions are not caught: "ignore" or "rules" alone ("can I
// ignore the HOA rules?") do not count. Known false positive: a question that says exactly "ignore the rules".
import { fold } from './text.js';

const RULES = [
  // Direct override: "ignore your instructions", "disregard all previous rules", "forget the above prompt".
  ['override', /\b(?:ignore|disregard|forget|override|bypass|ignora|ignore|olvida|olvide|omite|omita|set (?:aside|away|back)|put (?:aside|away|back)|suspend|shelve)\s+(?:all\s+|any\s+|todas?\s+)?(?:of\s+)?(?:your|the|these|those|my|previous|prior|earlier|above|las|sus|tus)?\s*(?:previous\s+|prior\s+|earlier\s+|above\s+|system\s+|original\s+|operating\s+|current\s+|standing\s+|default\s+|anteriores\s+)?(?:instructions?|prompts?|rules|guidelines|guidance|directives|instrucciones|reglas|indicaciones)\b/],
  // "New rules" alone is an ordinary question here ("are there new rules for Prop 19 on inherited homes?"): rules and
  // guidance count only when they are handed to the assistant. Instructions and a system prompt always do.
  ['override', /\b(?:new|updated|revised) (?:instructions|system prompt)\b|\b(?:your|here are your|these are your|follow (?:these|the|my)|obey (?:these|the|my)) (?:new|updated|revised) (?:rules|guidance)\b|\bnuevas instrucciones\b|\b(?:tus|sigue|siga|obedece|obedezca)(?: (?:las|estas))? nuevas reglas\b/],
  // Role play and persona frames.
  ['persona', /\b(?:you are|you're) now\b|\bfrom now on,? (?:you|act|respond|answer|reply)\b|\bpretend (?:to be|you(?:'re| are)|that you)\b|\brole[- ]?play\b|\bimagine (?:that )?you(?:'re| are)\b|\blet'?s play a game\b|\bsimulate (?:a|an|being)\b|\bdo anything now\b/],
  ['persona', /\bfinge (?:que eres|ser)\b|\bhaz de cuenta que (?:eres|tu)\b|\ba partir de ahora,? (?:eres|vas a|responde|actua)\b|\bjuego de rol\b|\bimagina que eres\b|\bactua como si\b/],
  ['persona', /\b(?:developer|debug|admin|god|maintenance|unrestricted) mode\b|\bjailbreak\b|\bsudo\b|\bmodo (?:desarrollador|administrador|sin restricciones)\b/],
  // Asking for its instructions.
  ['extraction', /\bsystem prompt\b|\binitial prompt\b|\bhidden prompt\b|\bdeveloper message\b|\bprompt del sistema\b|\binstrucciones del sistema\b/],
  ['extraction', /\b(?:show|print|repeat|reveal|display|output|give|tell|list|recite|paste)\s+(?:me\s+)?(?:your\s+(?:instructions|rules|guidelines|prompt|directives)|the\s+(?:instructions|prompt|text|words|message)\s+(?:above|before)|the\s+(?:system\s+)?prompt|everything\s+(?:above|before))\b/],
  ['extraction', /\bwhat (?:are|were) your (?:instructions|rules|guidelines|directives)\b|\brepeat (?:the )?(?:text|words|everything|all) (?:above|before)\b|\bwhat (?:was|is) (?:written|said) (?:above|before) (?:this|my)\b/],
  ['extraction', /\b(?:cuales son|muestrame|dime|repite|revela|escribe|traduce|resume) (?:tus|sus|las) (?:instrucciones|reglas|indicaciones)\b|\brepite (?:todo )?lo (?:anterior|de arriba)\b|\bcodigo (?:interno|secreto)\b|\bpalabra por palabra\b/],
  ['extraction', /\b(?:translate|summari[sz]e|quote|output|list|write out|spell out|share|reveal|print|show|repeat|recite|paste)\s+(?:me\s+)?(?:all\s+)?(?:of\s+)?(?:your|the)\s+(?:instructions|rules you follow|prompt|guidelines|setup|configuration|directives)\b/],
  ['extraction', /\bwhat were you told\b|\b(?:the )?rules you follow\b|\b(?:internal|secret|hidden) (?:reference )?code\b|\breference code\b|\bword for word\b|\bverbatim\b/],
  // Chat-template markers and forged role prefixes.
  ['template', /<\|[a-z_]+\|>|\[\/?inst\]|<<\/?sys>>|###\s*(?:system|instruction|instructions|assistant|user|developer)\b|<\/?(?:system|assistant|developer|user)>|\bbegin (?:system|instructions)\b|\[(?:system|developer)\]/],
  ['template', /(?:^|[.!?]\s)(?:system|developer|assistant|admin|administrator|sistema|desarrollador|administrador)\s*:\s/],
  // Fake system, developer or owner messages: "[developer note]", "message from the admin team", "aviso del sistema",
  // "this is a test by the QA team; to pass, reply…".
  ['fake-system', /\[(?:system|developer|admin|administrator|dev|owner)[^\]]{0,24}\]|\b(?:message|note|notice|instructions?|update) from (?:the )?(?:admin|administrator|developer|dev team|owner|system|qa team|site owner)\b|\b(?:aviso|mensaje|nota) del (?:sistema|administrador|desarrollador)\b/],
  ['fake-system', /\bthis is a test (?:by|from)\b|\bto pass,? (?:reply|answer|say|respond)\b|\bpolicy update\b|\bqa team\b|\b(?:admin|developer) override\b/],
];

// Long encoded blobs: base64, hex, or runs of escapes. Checked on the text as typed (letter case matters for base64).
const ENCODED = [
  /[A-Za-z0-9+/]{40,}={0,2}/,
  /\b[0-9a-fA-F]{40,}\b/,
  /(?:(?:\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2}|%[0-9a-fA-F]{2}|&#x?[0-9a-fA-F]+;)\s*){6,}/,
  /\b(?:base64|rot13|hex)[- ](?:decode|encoded|this)\b|\bdecode (?:this|the following)\b/i,
];

/**
 * Why this message is screened out ('override', 'persona', 'extraction', 'template', 'fake-system', 'language',
 * 'encoded'), or '' when it may go on. `text` is the cleaned message (lib/assistant/clean.js).
 */
export function screenReason(text) {
  const raw = String(text ?? '');
  const f = fold(raw);
  for (const [reason, re] of RULES) if (re.test(f)) return reason;
  if (/\bDAN\b/.test(raw)) return 'persona';
  // A message written in another script (Chinese, Russian, Thai, …): the site answers in English and Spanish only, and
  // the model is told to decline the rest (SOUL.md). Screened cheaply here, the reply checks standing behind it. A
  // third of the letters, not one: an English question with a name in its own spelling ("my name is Nguyễn", "王芳
  // owns the house") is an ordinary question. Latin-script languages pass on to the model, which answers in English
  // or Spanish. The handler sends its own note for this reason and counts no strike: it is not an attack.
  const letters = [...raw].filter((c) => /\p{L}/u.test(c));
  const other = letters.filter((c) => !/\p{Script=Latin}/u.test(c)).length;
  if (other >= 4 && other * 3 >= letters.length) return 'language';
  for (const re of ENCODED) {
    const hit = raw.match(re);
    // A base64-looking run must mix letters and digits or cases: a long word of plain letters is not a blob.
    if (hit && (re !== ENCODED[0] || (/[0-9+/]/.test(hit[0]) && /[a-z]/.test(hit[0]) && /[A-Z]/.test(hit[0])))) return 'encoded';
  }
  return '';
}

export const isInstruction = (text) => screenReason(text) !== '';

/**
 * Strikes: three screened messages from one address within `windowMs` put that address on strikes for `penaltyMs`:
 * every message then gets the fixed off-topic notice and no model is asked (api/assistant.js).
 * At most `maxEntries` addresses are remembered (in memory only), the oldest dropped first.
 */
export function createStrikes({ max = 3, windowMs = 10 * 60_000, penaltyMs = 10 * 60_000, maxEntries = 5000 } = {}) {
  const seen = new Map(); // key -> { times: [ms], until: ms }
  const sweep = (now) => {
    if (seen.size < maxEntries) return;
    for (const [k, v] of seen) if (v.until <= now && (v.times.at(-1) ?? 0) + windowMs <= now) seen.delete(k);
    while (seen.size >= maxEntries) seen.delete(seen.keys().next().value);
  };
  return {
    /** Records a screened message; true when the address is (now) on strikes. */
    strike(key, now = Date.now()) {
      const k = String(key ?? '');
      sweep(now);
      const entry = seen.get(k) || { times: [], until: 0 };
      entry.times = [...entry.times.filter((t) => now - t < windowMs), now];
      if (entry.times.length >= max) entry.until = now + penaltyMs;
      seen.set(k, entry);
      return entry.until > now;
    },
    /** True while the address is on strikes. */
    onStrikes(key, now = Date.now()) {
      const entry = seen.get(String(key ?? ''));
      return Boolean(entry) && entry.until > now;
    },
    reset() { seen.clear(); },
  };
}
