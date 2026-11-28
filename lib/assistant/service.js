// What the assistant replies to one message. A language model writes every reply (lib/assistant/chat.js); nothing
// else answers a visitor:
//   - the draft passed every check and the second opinion: it is shown;
//   - the draft failed one: the fixed hand-off note (x-handoff), never the draft and never why;
//   - the model gave nothing usable (slow, refused, busy, broken): the fixed "not available" note (x-unavailable);
//   - no model can be used (none configured, the pages name no provider or another one, the build lacks what the chat
//     needs, the day's ceiling is reached, a pause after a 429 or 5xx): x-unavailable, and nothing leaves the server.
// The website's answers are the model's reference, never a reply: the keyword search (search.js) picks the six that
// fit the newest message (referenceFor). The visitor's own text is never sent back.
import { randomBytes } from 'node:crypto';
import { modelSettings } from './model.js';
import { chatTurn, REFERENCE_SIZE } from './chat.js';
import { forModel } from './clean.js';
import { instructionShingles, knowledgeOf } from './soul.js';
import { MAX_TURNS_TO_MODEL } from './transcript.js';
import { buildSearchIndex, search } from './search.js';
import { fold, terms } from './text.js';

export const ID = /^[a-z]-[a-z0-9-]{1,40}$/;

/**
 * The index the build wrote, made ready to use. raw: { version, provider, compliance, soul, own, answers }. chatReady
 * is false when the build did not carry what the chat needs (an older build, or no compliance test to read, so no
 * SOUL.md either): then no model is asked.
 */
export function prepareIndex(raw) {
  const answers = Array.isArray(raw?.answers) ? raw.answers.filter((a) => a && ID.test(a.id) && (a.lang === 'en' || a.lang === 'es') && typeof a.text === 'string' && typeof a.url === 'string' && /^\/(?!\/)/.test(a.url)) : [];
  const byLang = new Map([['en', new Map()], ['es', new Map()]]);
  for (const a of answers) byLang.get(a.lang).set(a.id, a);
  const rules = (Array.isArray(raw?.compliance) ? raw.compliance : []).flatMap((r) => {
    try { return [new RegExp(r.source, r.flags)]; } catch { return []; }
  });
  const own = raw?.own && typeof raw.own.phoneDigits === 'string' && typeof raw.own.host === 'string' ? raw.own : null;
  const soul = typeof raw?.soul === 'string' ? raw.soul.trim() : '';
  const stepsOf = (lang) => [...byLang.get(lang).values()].find((a) => a.kind === 'steps') || null;
  const steps = { en: stepsOf('en'), es: stepsOf('es') };
  return {
    provider: typeof raw?.provider === 'string' ? raw.provider : '',
    chatReady: rules.length > 0 && Boolean(own) && Boolean(soul),
    rules,
    soul,
    knowledge: knowledgeOf(soul),
    own,
    byLang,
    // The keyword search holds the FAQ entries and the pages' short answers; not the steps, not the fixed notes.
    search: buildSearchIndex(answers.filter((a) => a.kind === 'faq' || a.kind === 'page')),
    // A fixed note (x-handoff, x-unavailable…) in this language.
    fixed: (lang, id) => byLang.get(lang).get(id) || byLang.get('en').get(id),
    // The steps of /how-it-works in this language, or null: the reference for "how does it work?" (isProcessQuestion).
    steps: (lang) => steps[lang === 'es' ? 'es' : 'en'],
  };
}

// "How does it work?" The steps of /how-it-works answer it (lib/assistant/collect.js), and they are found here, not by
// the keyword search: the words of such a question say almost nothing ("work" is also unpermitted work), and inside
// the keyword index the steps drew in messages that only mention work, a call or what comes after.
//   - asksAboutProcess: the message asks how it works, what the process or the steps are, what happens next or how to
//     start, in English or Spanish.
//   - isProcessQuestion: it asks that and has no topic of its own, because every word left after the stop words is in
//     the list below: "how does it work", "what are the steps to sell my house", "¿cómo funciona una venta en
//     efectivo?". The model is given the steps first.
//   - With a topic of its own ("how does it work if the house is in probate?") the model is given what the search
//     found first and the steps second.
const PROCESS_ASKED = /\bhow\b[^.?!]*\bwork(?:s|ing)?\b|\b(?:process|procedure|steps?)\b|\b(?:get(?:ting)? started|start|begin)\b|\bwhat happens\b|\bnext\b|\bcomo\b[^.?!]*\bfuncion(?:a|an)\b|\b(?:proceso|procedimiento|pasos?)\b|\b(?:empez(?:ar|amos)|empiez[oa]|comenz(?:ar|amos)|comienz[oa])\b|\bque (?:pasa|sigue|sucede)\b/;
const PROCESS_WORDS = {
  en: new Set(terms('work works working process procedure step steps start started begin happen happens next after sell selling sale cash direct offer house home property send address form whole entire exactly here kern county bakersfield california', 'en')),
  es: new Set(terms('funciona funcionan proceso procedimiento paso pasos pasa sigue sucede empezar empiezo empezamos comenzar comienzo comenzamos despues luego ahora vender venderle venderles venta efectivo directa oferta casa propiedad enviar direccion formulario exactamente aqui kern condado bakersfield california', 'es')),
};
export const asksAboutProcess = (text) => PROCESS_ASKED.test(fold(text));
export function isProcessQuestion(text, lang = 'en') {
  if (!asksAboutProcess(text)) return false;
  const language = lang === 'es' ? 'es' : 'en';
  const words = terms(text, language);
  return words.length > 0 && words.length <= 8 && words.every((w) => PROCESS_WORDS[language].has(w));
}

/**
 * The reference the model is given for the newest message: the website's answers that fit it best, at most six, best
 * first. The keyword search ranks the FAQ entries and short answers, with the visitor's previous message as a little
 * context; a message that asks about the process also gets the steps of /how-it-works, first when that is all it asks,
 * second when it has a topic of its own. turns: the verified conversation before this message.
 */
export function referenceFor(index, lang, message, turns = []) {
  const language = lang === 'es' ? 'es' : 'en';
  const lastVisitor = [...turns].reverse().find((t) => t.role === 'user');
  const found = search(index.search, language, message, { context: lastVisitor ? lastVisitor.text : '', limit: REFERENCE_SIZE }).map((r) => r.entry);
  const steps = asksAboutProcess(message) ? index.steps?.(language) : null;
  const ranked = !steps ? found : isProcessQuestion(message, language) ? [steps, ...found] : [...found.slice(0, 1), steps, ...found.slice(1)];
  return ranked.slice(0, REFERENCE_SIZE);
}

/** A fixed note as a reply part: its text, no sources. */
const noteParts = (entry) => (entry ? [{ text: entry.text, sources: [] }] : []);

/**
 * The assistant for one server: the model settings, its state (what it learned about the service, the daily count,
 * the pause after a refusal), the canary made at this start, and answer(). A model is asked only when it is configured
 * AND the pages name its provider: a message may leave the server only when the privacy page says where it goes.
 */
export function createAssistant({ env = process.env, fetch = globalThis.fetch, now = Date.now, canary = `cnry-${randomBytes(12).toString('hex')}` } = {}) {
  const settings = modelSettings(env);
  const state = { pausedUntil: 0, day: '', calls: 0 };
  const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
  const guards = new WeakMap();

  /** Why no model can answer for this index (the same for every message), or '' when one can. */
  function whyNot(index) {
    if (settings.off) return settings.off;
    if (!index.provider) return 'the pages were built without ASSISTANT_PROVIDER_NAME, so the privacy page names no company to send the conversation to';
    if (settings.providerName !== index.provider) return `ASSISTANT_PROVIDER_NAME is not "${index.provider}", the name the privacy page was built with`;
    if (!index.chatReady) return 'the build carries no compliance rules and so no SOUL.md prompt (is test/sales-accuracy.test.js there?)';
    if (settings.dailyMax === 0) return 'ASSISTANT_DAILY_MAX is 0';
    return '';
  }

  function canCall(requests = 1) {
    const t = now();
    if (state.day !== dayOf(t)) { state.day = dayOf(t); state.calls = 0; }
    return t >= state.pausedUntil && state.calls + requests <= settings.dailyMax;
  }
  const onCall = () => { state.calls += 1; };

  function guardFor(index) {
    if (!guards.has(index)) guards.set(index, { soul: index.soul, knowledge: index.knowledge, canary, rules: index.rules, ruleShingles: instructionShingles(index.soul), own: index.own });
    return guards.get(index);
  }

  /**
   * One visitor message. input: { message (cleaned), lang, turns (verified, signed) }. Returns
   * { parts: [{ text, sources: [entries] }], handoff, outcome, path, check, keep } where outcome is replied | blocked |
   * fallback | unavailable, path is model (the model wrote what is shown) or local (a fixed note), check names what
   * stopped a draft (blocked) or what went wrong with the request (fallback), and keep says whether the reply is part
   * of the conversation (signed and sent to a model with later messages): the model's replies and the hand-off note are;
   * the "not available" note is not.
   */
  async function answer({ message, lang: rawLang, turns = [] }, index) {
    const lang = rawLang === 'es' ? 'es' : 'en';
    const note = (id) => noteParts(index.fixed(lang, id));
    const unavailable = (outcome, check = '') => ({ parts: note('x-unavailable'), handoff: true, outcome, path: 'local', check, keep: false });
    if (whyNot(index) || !canCall(settings.judge ? 2 : 1)) return unavailable('unavailable');

    const reference = referenceFor(index, lang, message, turns);
    const history = [...turns, { role: 'user', text: message }].slice(-MAX_TURNS_TO_MODEL)
      .map((t) => ({ role: t.role, text: t.role === 'user' ? forModel(t.text) : t.text }));
    while (history.length && history[0].role !== 'user') history.shift();
    const result = await chatTurn({ settings, state, guard: guardFor(index), reference, turns: history, fetch, now, onCall });
    if (result.ok) return { parts: [{ text: result.reply, sources: result.sources }], handoff: result.handoff, outcome: 'replied', path: 'model', check: '', keep: true };
    if (result.retryAfterMs) state.pausedUntil = now() + result.retryAfterMs;
    if (result.stage === 'model') return unavailable('fallback', result.check);
    return { parts: note('x-handoff'), handoff: true, outcome: 'blocked', path: 'local', check: result.check, keep: true };
  }

  return { settings, state, canary, whyNot, answer };
}
