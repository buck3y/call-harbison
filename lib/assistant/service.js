// What the assistant replies to one message, in one of three modes:
//   chat     the model writes the reply, inside the guardrails of lib/assistant/chat.js; a reply that fails any check
//            is never shown, and the visitor gets what the search alone gives instead (fail closed);
//   answers  the model only picks among the website's own answers (ASSISTANT_MODE=answers);
//   search   no model: the search alone (no model configured, the pages name no provider, or an address on strikes).
// Whatever the mode, the visitor's own text is never sent back, and only the website's own answers, its fixed replies
// or a model reply that passed every check are shown.
import { randomBytes } from 'node:crypto';
import { askModel, modelSettings } from './model.js';
import { chatTurn, REFERENCE_SIZE } from './chat.js';
import { forModel } from './clean.js';
import { shingles } from './checks.js';
import { chatRules, promisePhrases } from './prompt.js';
import { isInstruction } from './screen.js';
import { MAX_TURNS_TO_MODEL } from './transcript.js';
import { buildSearchIndex, likeness, search } from './search.js';
import { fold, terms } from './text.js';

export const CANDIDATES = 12;
export const HISTORY_TURNS = 6;
export const MAX_QUESTION = 1000;
export const ID = /^[a-z]-[a-z0-9-]{1,40}$/;

// What the search alone shows (no model). Nothing unless the best match reaches a quarter of what an answer holding the
// question's four most telling words would score (search.js "strength"). Then:
//   - the best answer leads the runner-up by 15% or more: that answer;
//   - a near tie, both scoring at least 5 (BM25 points for this site's answers):
//       the two answers say the same thing (likeness 0.3 or more, measured from the answers' own words: a FAQ and the
//       short answer of its page, two FAQs asking one question): the best one, once;
//       they say different things: both, best first, so the right one is on screen whichever it is;
//   - anything else (a weak or flat field: the site does not answer this): the question goes to Nathanael.
// Measured on 2026-11-27 (docs/ASSISTANT.md, "How well the search alone does"): pairs of answers that say the same
// thing scored 0.34 to 0.52, pairs that say different things 0.24 or less; most pairs on the site are under 0.1.
// The first rule set (a 6-point match leading by 5% was enough) answered with the wrong one of two different answers,
// and handed off ties between two answers that say the same thing. Across all the sample questions, 12 replies showed
// two answers: the first was right in 8, only the second in 3, neither in 1.
// Tuned on the first two sample sets of test/assistant-search.test.js; the third set was scored only afterwards. Scores
// (first answer counts): first tuning set 45/49 before, 46/49 after; first held-out set 16/24 -> 22/24; third set
// 25/37 -> 25/37 (26/37 since "how long" is read as "how fast", lib/assistant/text.js). The 5-point floor would need
// checking if the site grew to several times its size.
export const CONFIDENT = { strength: 0.25, lead: 1.15, near: 5, same: 0.3 };

/**
 * The index the build wrote, made ready to answer from. raw: { version, provider, mode, compliance, facts, own,
 * answers }. chatReady is false when the build did not carry what chat mode needs (an older build, or no compliance
 * test to read): then chat mode is never used.
 */
export function prepareIndex(raw) {
  const answers = Array.isArray(raw?.answers) ? raw.answers.filter((a) => a && ID.test(a.id) && (a.lang === 'en' || a.lang === 'es') && typeof a.text === 'string' && typeof a.url === 'string' && /^\/(?!\/)/.test(a.url)) : [];
  const byLang = new Map([['en', new Map()], ['es', new Map()]]);
  for (const a of answers) byLang.get(a.lang).set(a.id, a);
  const rules = (Array.isArray(raw?.compliance) ? raw.compliance : []).flatMap((r) => {
    try { return [new RegExp(r.source, r.flags)]; } catch { return []; }
  });
  const own = raw?.own && typeof raw.own.phoneDigits === 'string' && typeof raw.own.host === 'string' ? raw.own : null;
  const facts = typeof raw?.facts === 'string' ? raw.facts : '';
  const built = ['chat', 'answers', 'search'].includes(raw?.mode) ? raw.mode : (raw?.provider ? 'answers' : 'search');
  const stepsOf = (lang) => [...byLang.get(lang).values()].find((a) => a.kind === 'steps') || null;
  const steps = { en: stepsOf('en'), es: stepsOf('es') };
  return {
    provider: typeof raw?.provider === 'string' ? raw.provider : '',
    mode: built,
    chatReady: rules.length > 0 && Boolean(own) && Boolean(facts),
    rules,
    facts,
    own,
    byLang,
    // The keyword search holds the FAQ and page answers and the fixed replies that have a topic; not the steps.
    search: buildSearchIndex(answers.filter((a) => a.kind !== 'steps' && (a.kind !== 'fixed' || a.topic))),
    fixed: (lang, id) => byLang.get(lang).get(id) || byLang.get('en').get(id),
    // The steps of /how-it-works in this language, or null: the answer to "how does it work?" (isProcessQuestion).
    steps: (lang) => steps[lang === 'es' ? 'es' : 'en'],
  };
}

/** Answers mode's context: each earlier visitor message and the answers shown after it, rebuilt from signed turns. */
export function earlierFrom(turns, lang, index) {
  const known = index.byLang.get(lang);
  const out = [];
  for (let i = 0; i + 1 < turns.length; i += 2) {
    out.push({ question: turns[i].text.slice(0, 500), shown: (turns[i + 1].ids || []).map((id) => known.get(id)).filter(Boolean) });
  }
  return out.slice(-HISTORY_TURNS);
}

const GREETING = new Set('hi hello hey hiya howdy yo good morning afternoon evening day there thanks thank you thx ty bye goodbye see ya later ok okay cool great nice hola buenas buenos dias tardes noches gracias muchas saludos adios chao hasta luego vale bien perfecto'.split(' '));
/** "hi", "thanks", "buenas tardes": a message made only of greeting words. */
export function isGreeting(text) {
  const words = fold(text).split(/[^a-z]+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && words.every((w) => GREETING.has(w));
}

// Without a model: a question about what the visitor's own property is worth or would be offered goes to Nathanael,
// however well a general answer matches ("what is my house worth", "cuánto me dan por mi casa").
const PRICE = '(?:worth|value|price|appraise|pay me|pay for|give me|offer me|offer for|get for|sell (?:it )?for|vale|valor|precio|pagan|pagarian|pagaria|dan|darian|daria|ofrecen|ofrecerian)';
const MINE = '(?:my|our|mi|nuestra|nuestro)\\s+(?:[a-z]+\\s+){0,2}(?:house|home|property|place|land|lot|condo|duplex|cabin|casa|propiedad|terreno|lote|traila)';
const PERSONAL = [new RegExp(`\\b${MINE}\\b[^.?!]*\\b${PRICE}\\b`), new RegExp(`\\b${PRICE}\\b[^.?!]*\\b${MINE}\\b`), new RegExp(`\\bcuanto\\b[^.?!]*\\b${MINE}\\b`)];
export const looksPersonal = (text) => PERSONAL.some((re) => re.test(fold(text)));

// "How does it work?" The steps of /how-it-works are the answer (lib/assistant/collect.js), and they are found here,
// not by the keyword search: the words of such a question say almost nothing ("work" is also unpermitted work), and
// inside the keyword index the steps drew in messages that only mention work, a call or what comes after.
//   - asksAboutProcess: the message asks how it works, what the process or the steps are, what happens next or how to
//     start, in English or Spanish.
//   - isProcessQuestion: it asks that and has no topic of its own, because every word left after the stop words is in
//     the list below: "how does it work", "what are the steps to sell my house", "¿cómo funciona una venta en
//     efectivo?". The search alone answers it with the steps, and a model is given the steps first.
//   - With a topic of its own ("how does it work if the house is in probate?") the search answers as for any other
//     question, and a model is also given the steps, second.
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

/** The search alone: the answers to show (one or two; see CONFIDENT), or [] for the hand-off. */
export function localChoice(results, byLang) {
  if (!results.length || results.strength < CONFIDENT.strength) return [];
  const [first, second] = results;
  if (!second || first.score >= CONFIDENT.lead * second.score) return [first.entry];
  if (first.score < CONFIDENT.near || second.score < CONFIDENT.near) return [];
  return likeness(byLang, first.entry, second.entry) >= CONFIDENT.same ? [first.entry] : [first.entry, second.entry];
}

/** A reply's parts: approved answers each with itself as source; fixed replies without one. */
const answerParts = (entries) => entries.map((e) => ({ text: e.text, sources: e.kind === 'fixed' ? [] : [e] }));

/**
 * The assistant for one server: the model settings, its state (daily count, pause after a refusal), the canary made at
 * this start, and answer(). The model is used only when it is configured AND the pages name its provider: a question
 * may leave the server only when the privacy page says where it goes. The mode is never more than the pages were
 * built for: pages worded for "answers" never get chat, and nothing leaves the server for pages worded for "search".
 */
export function createAssistant({ env = process.env, fetch = globalThis.fetch, now = Date.now, canary = `cnry-${randomBytes(12).toString('hex')}` } = {}) {
  const settings = modelSettings(env);
  const state = { jsonMode: true, pausedUntil: 0, day: '', calls: 0 };
  const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
  const guards = new WeakMap();

  /** Why the model is not used for this index, or '' when it is. */
  function modelBlocked(index) {
    if (settings.off) return settings.off;
    if (!index.provider) return 'the pages were built without ASSISTANT_PROVIDER_NAME, so the privacy page says questions are not sent anywhere';
    if (settings.providerName !== index.provider) return `ASSISTANT_PROVIDER_NAME is not "${index.provider}", the name the privacy page was built with`;
    return '';
  }

  /** "chat", "answers" or "search": the runtime setting, never more than the pages were built for. */
  function modeFor(index) {
    if (modelBlocked(index)) return 'search';
    if (settings.mode === 'answers' || index.mode !== 'chat' || !index.chatReady) return 'answers';
    return 'chat';
  }

  function canCall(requests = 1) {
    const t = now();
    if (state.day !== dayOf(t)) { state.day = dayOf(t); state.calls = 0; }
    return t >= state.pausedUntil && state.calls + requests <= settings.dailyMax;
  }
  const onCall = () => { state.calls += 1; };

  function guardFor(index) {
    if (!guards.has(index)) {
      const rulesText = chatRules({ phone: index.own?.phone || '', promises: promisePhrases(index.rules) });
      guards.set(index, { rulesText, facts: index.facts, canary, rules: index.rules, ruleShingles: shingles(rulesText), own: index.own });
    }
    return guards.get(index);
  }

  /** What the search alone gives: the greeting, the off-topic reply, the hand-off, or the website's own answers. */
  function local(message, lang, results, index) {
    const fixed = (id) => index.fixed(lang, id);
    if (isGreeting(message)) return { parts: answerParts([fixed('x-greeting')]), outcome: 'greeting' };
    if (isInstruction(message)) return { parts: answerParts([fixed('x-off-topic')]), outcome: 'off_topic' };
    if (looksPersonal(message)) return { parts: answerParts([fixed('x-handoff')]), outcome: 'handoff', handoff: true };
    const steps = isProcessQuestion(message, lang) ? index.steps?.(lang) : null;
    if (steps) return { parts: answerParts([steps]), outcome: 'answered' };
    const best = localChoice(results, index.search);
    if (!best.length) return { parts: answerParts([fixed('x-handoff')]), outcome: 'handoff', handoff: true };
    return { parts: answerParts(best), outcome: 'answered', handoff: best.some((e) => e.handoff === true) };
  }

  /**
   * One visitor message. input: { message (cleaned), lang, turns (verified, signed), searchOnly }. Returns
   * { parts: [{ text, sources: [entries] }], handoff, outcome, path, check } where outcome is replied | answered |
   * handoff | greeting | off_topic | blocked | fallback, path is model | local, and check names what stopped a model
   * reply (only for blocked and fallback).
   */
  async function answer({ message, lang: rawLang, turns = [], searchOnly = false }, index) {
    const lang = rawLang === 'es' ? 'es' : 'en';
    const lastVisitor = [...turns].reverse().find((t) => t.role === 'user');
    const results = search(index.search, lang, message, { context: lastVisitor ? lastVisitor.text : '', limit: CANDIDATES });
    const fixed = (id) => index.fixed(lang, id);
    const done = (out, path, check = '') => ({ handoff: Boolean(out.handoff), check, path, ...out });
    const mode = searchOnly ? 'search' : modeFor(index);
    // What a model is given, best first: what the search found, and for a message that asks about the process the
    // steps of /how-it-works too. First when that is all it asks, second when it has a topic of its own.
    const steps = asksAboutProcess(message) ? index.steps?.(lang) : null;
    const found = results.map((r) => r.entry);
    const ranked = !steps ? found : isProcessQuestion(message, lang) ? [steps, ...found] : [...found.slice(0, 1), steps, ...found.slice(1)];

    if (mode === 'chat' && !isGreeting(message) && canCall(settings.judge ? 2 : 1)) {
      const reference = ranked.slice(0, REFERENCE_SIZE);
      const history = [...turns, { role: 'user', text: message }].slice(-MAX_TURNS_TO_MODEL)
        .map((t) => ({ role: t.role, text: t.role === 'user' ? forModel(t.text) : t.text }));
      while (history.length && history[0].role !== 'user') history.shift();
      const result = await chatTurn({ settings, state, guard: guardFor(index), reference, turns: history, fetch, now, onCall });
      if (result.ok) return done({ parts: [{ text: result.reply, sources: result.sources }], handoff: result.handoff, outcome: 'replied' }, 'model');
      if (result.retryAfterMs) state.pausedUntil = now() + result.retryAfterMs;
      return done({ ...local(message, lang, results, index), outcome: result.stage === 'model' ? 'fallback' : 'blocked' }, 'local', result.check);
    }

    if (mode === 'answers' && canCall()) {
      const candidates = ranked.slice(0, CANDIDATES);
      const result = await askModel({ settings, state, question: message, earlier: earlierFrom(turns, lang, index), candidates, fetch, now, onCall });
      if (result.ok) {
        if (result.kind === 'answered') {
          const picked = result.pick.map((n) => candidates[n - 1]);
          return done({ parts: answerParts(picked), outcome: 'answered', handoff: picked.some((e) => e.handoff === true) }, 'model');
        }
        if (result.kind === 'greeting') return done({ parts: answerParts([fixed('x-greeting')]), outcome: 'greeting' }, 'model');
        if (result.kind === 'off_topic') return done({ parts: answerParts([fixed('x-off-topic')]), outcome: 'off_topic' }, 'model');
        return done({ parts: answerParts([fixed('x-handoff')]), outcome: 'handoff', handoff: true }, 'model');
      }
      if (result.retryAfterMs) state.pausedUntil = now() + result.retryAfterMs;
    }

    return done(local(message, lang, results, index), 'local');
  }

  return { settings, state, canary, modelBlocked, modeFor, answer };
}
