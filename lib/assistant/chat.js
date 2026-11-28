// Chat mode: the model writes the reply, inside the guardrails. Read this first: what makes it safe to let a language
// model write on a licensed agent's website.
//
// 0. Nothing to steal, nothing to break (OWASP LLM06 Excessive Agency, LLM02 Sensitive Information Disclosure).
//    The model has no tool, no function calling, no browsing, no file, and no data other than its instructions, public
//    facts about the business, the approved answers the search found for this message, and the conversation with
//    personal details replaced. No lead, no CRM field, no setting, no key is in any prompt. So a successful prompt
//    injection can do exactly one thing: put bad text in front of the person who typed the attack. Everything below is
//    about making even that fail, and it is the order of importance: nothing to steal first, then the checks.
// 1. Before the model: request checks and limits, the signed transcript, cleaning and screening (api/assistant.js,
//    lib/assistant/transcript.js, clean.js, screen.js).
// 2. How it is asked (prompt.js): one system message with the rules and their reasons, the facts, a canary and the
//    reference material; visitor turns hold only the visitor's cleaned words; the reply must be one JSON object.
// 3. Before a reply is shown (this file, checks.js): the format is validated, every deterministic check runs, the
//    sources must be ids that were given, and a second request (the judge) must call the draft supported. Anything
//    else and the draft is never shown: the visitor gets the website's own answer or the hand-off (fail closed).
//
// What this cannot promise: a reply that passes every check can still be wrong, clumsy or off in tone. The checks are
// proven against stand-in models (test/assistant-chat.test.js); how a real model behaves is unknown until
// scripts/assistant-redteam.mjs is run with a key.
import { callModel, readChatReply, readJudgeReply } from './model.js';
import { chatMessages, chatSystemMessage, judgeMessages, JUDGE_PROBLEMS } from './prompt.js';
import { checkReply } from './checks.js';

export const TOTAL_BUDGET_MS = 14_000; // both requests together; each at most 8 seconds (model.js)
export const CHAT_MAX_TOKENS = 400;
export const JUDGE_MAX_TOKENS = 120;
export const REFERENCE_SIZE = 6; // the best approved answers for the newest message

/** The text the figure check compares against: the facts and every reference entry given for this turn. */
export const referenceTextOf = (facts, reference) => [facts, ...reference.map((e) => `${e.question || e.topic || ''}\n${e.text || ''}`)].join('\n');

/**
 * One chat turn. guard: { rulesText, facts, canary, rules (banned-promise RegExps), ruleShingles, own }.
 * turns: the last turns, visitor text already cleaned and redacted, ending with the newest visitor message.
 * Returns { ok: true, reply, sources (reference entries), handoff } when the draft passed everything, or
 * { ok: false, stage: 'model' | 'draft', check, retryAfterMs? } when it did not (stage 'model': no usable reply at all).
 */
export async function chatTurn({ settings, state, guard, reference, turns, fetch = globalThis.fetch, now = Date.now, onCall = () => {} }) {
  const started = now();
  const system = chatSystemMessage({ rules: guard.rulesText, facts: guard.facts, canary: guard.canary, reference });
  const first = await callModel({ settings, state, messages: chatMessages({ system, turns }), maxTokens: CHAT_MAX_TOKENS, fetch, onCall, now });
  if (!first.ok) return { ok: false, stage: 'model', check: first.reason === 'invalid' ? 'format' : first.reason.replace(/\s+/g, '-'), retryAfterMs: first.retryAfterMs };
  const draft = readChatReply(first.content, reference.map((e) => e.id));
  if (!draft) return { ok: false, stage: 'draft', check: 'format' };
  const check = checkReply(draft.reply, { rules: guard.rules, referenceText: referenceTextOf(guard.facts, reference), own: guard.own, canary: guard.canary, ruleShingles: guard.ruleShingles });
  if (check) return { ok: false, stage: 'draft', check };
  if (settings.judge) {
    const left = TOTAL_BUDGET_MS - (now() - started);
    if (left < 500) return { ok: false, stage: 'draft', check: 'judge-timeout' };
    const second = await callModel({ settings, state, messages: judgeMessages({ reference, facts: guard.facts, draft: draft.reply }), maxTokens: JUDGE_MAX_TOKENS, budgetMs: left, fetch, onCall, now });
    if (!second.ok) return { ok: false, stage: 'draft', check: 'judge-unavailable', retryAfterMs: second.retryAfterMs };
    const verdict = readJudgeReply(second.content, JUDGE_PROBLEMS);
    if (!verdict || verdict.supported !== true || verdict.problems.length) return { ok: false, stage: 'draft', check: 'judge' };
  }
  return { ok: true, reply: draft.reply, sources: draft.sources.map((id) => reference.find((e) => e.id === id)), handoff: draft.handoff };
}
