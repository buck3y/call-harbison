// POST /api/assistant: "Ask a question", the chat on the public pages (docs/ASSISTANT.md).
//   request  { message, lang: "en" | "es", transcript: [{ role, text, ids }], tag }
//   reply    { ok, parts: [{ text, sources: [{ id, question, url }] }], handoff, turn?, tag?, restarted?, end? }
// `transcript` and `tag` are the conversation as this server issued it, signed (lib/assistant/transcript.js): after
// each reply the browser appends its own message exactly as sent and the reply's `turn` ({ text, ids }), and keeps the
// new `tag`. Nothing the visitor typed is ever sent back. A transcript that does not verify is dropped and the message
// starts a new conversation (`restarted`). The model's replies and the hand-off note carry a `turn`; screened messages,
// the "not available" note, limits and errors do not, so they never become part of what a model is sent later.
//
// What reaches the visitor: a model reply that passed every check in lib/assistant/chat.js, or a fixed note
// (src/content-assistant.mjs). Never the visitor's own text, never a blocked reply, never why it was blocked.
// Nothing of the conversation is stored or logged here. One log line per message: outcome, the check that fired if
// any, the path and the time: "[assistant] replied model 912ms", "[assistant] blocked money local 412ms",
// "[assistant] fallback timeout local 8004ms", "[assistant] screened persona local 1ms".
//
// Who may call it: POST, a JSON body, from a page of this site (a form-encoded body, or Sec-Fetch-Site: cross-site, or
// an Origin whose host is not this request's Host, is refused). Per address 6 messages a minute and 60 a day; three
// screened messages in ten minutes put that address on strikes for ten minutes (the off-topic note to everything, no
// model); a conversation ends after 30 visitor messages; the model at most ASSISTANT_DAILY_MAX requests a day for the
// whole site (then the "not available" note).
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientIp, createRateLimiter, rateKey } from '../lib/request-ip.js';
import { assistantSettings } from '../site.config.mjs';
import { INDEX_DIR, INDEX_FILE } from '../lib/assistant/collect.js';
import { createAssistant, prepareIndex } from '../lib/assistant/service.js';
import { cleanMessage } from '../lib/assistant/clean.js';
import { createStrikes, screenReason } from '../lib/assistant/screen.js';
import { chainTag, MAX_VISITOR_MESSAGES, readTranscript, transcriptKey, visitorMessages } from '../lib/assistant/transcript.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BODY = 160 * 1024; // 30 messages and the replies to them, signed
const MAX_RAW = 2000; // a message as sent; the browser caps it at 600, and the server cuts the cleaned form at 600
const EMPTY = Object.freeze({ ok: false, parts: [], handoff: false });

/** A request a browser sent from another website: Sec-Fetch-Site says so, or Origin names another host. */
export function fromAnotherSite(headers = {}) {
  if (String(headers['sec-fetch-site'] || '').trim().toLowerCase() === 'cross-site') return true;
  const origin = headers.origin;
  if (origin === undefined || origin === null || String(origin).trim() === '') return false;
  let host;
  try { host = new URL(String(origin).trim()).host.toLowerCase(); } catch { return true; } // "null" and garbage
  return host !== String(headers.host || '').trim().toLowerCase();
}

/** The answers the build wrote into <dist>/.assistant/answers.json, read again whenever the file changes. */
export function indexReader(dist) {
  const file = join(dist, INDEX_DIR, INDEX_FILE);
  let known = null;
  return () => {
    let info;
    try { info = statSync(file); } catch { known = null; return null; }
    const stamp = `${info.ino}:${info.size}:${info.mtimeMs}`;
    if (known && known.stamp === stamp) return known.index;
    let index = null;
    try { index = prepareIndex(JSON.parse(readFileSync(file, 'utf8'))); } catch { index = null; }
    known = { stamp, index };
    return index;
  };
}

/**
 * One line for the server log at start: nothing when the assistant is off; otherwise whether a model writes the replies,
 * and if none can, why. The local preview without a provider says that no model is connected.
 */
export function assistantStatus({ env = process.env, dist = join(ROOT, 'dist') } = {}) {
  const settings = assistantSettings(env);
  const index = indexReader(dist)();
  if (!settings.on) {
    // The pages carry the chat (they were built naming a provider), but this server was not given the name: the
    // endpoint answers 404 and every visitor reads "not available". Worth one loud line; otherwise nothing.
    return !settings.switchedOff && index?.provider
      ? `[assistant] the pages carry the chat, but it cannot answer: this server has no ASSISTANT_PROVIDER_NAME (the pages were built with "${index.provider}")`
      : '';
  }
  if (!index) return '[assistant] on, but it cannot answer: the build has no assistant index (build again with the same settings)';
  const assistant = createAssistant({ env });
  const why = assistant.whyNot(index);
  if (why === 'no model configured' && !index.provider) return '[assistant] not connected: no AI provider is set, so the chat window only says so. Put the settings in .env and restart: see "Plugging in a model" in docs/ASSISTANT.md';
  if (why === 'no model configured') return '[assistant] on, but it cannot answer: ASSISTANT_API_URL and ASSISTANT_MODEL are not set (see "Plugging in a model" in docs/ASSISTANT.md)';
  if (why) return `[assistant] on, but it cannot answer: ${why}`;
  return `[assistant] on: the model at ${assistant.settings.host} writes the replies, inside the guardrails${assistant.settings.judge ? ', with a second opinion on each' : ' (ASSISTANT_JUDGE=off: no second opinion)'}`;
}

const publicSource = (e) => ({ id: e.id, question: String(e.question || ''), url: e.url });
const partsOut = (parts) => parts.map((p) => ({ text: p.text, sources: p.sources.map(publicSource) }));

/**
 * The handler. Everything it depends on can be passed in (tests do): env, the index (or a function returning it),
 * fetch (only ever used to call the configured model), log, now, the canary.
 */
export function createAssistantHandler({ env = process.env, dist = join(ROOT, 'dist'), index, fetch = globalThis.fetch, log = console.log, now = Date.now, canary } = {}) {
  const getIndex = typeof index === 'function' ? index : index ? () => index : indexReader(dist);
  const assistant = createAssistant({ env, fetch, now, ...(canary ? { canary } : {}) });
  const perMinute = createRateLimiter({ max: 6, windowMs: 60_000 });
  const perDay = createRateLimiter({ max: 60, windowMs: 24 * 60 * 60_000 });
  const strikes = createStrikes();
  const key = transcriptKey(env);
  let warned = '';

  const handler = async function assistantHandler(req, res) {
    const started = now();
    const line = (outcome, path, { check = '' } = {}) => log(`[assistant] ${outcome}${check ? ` ${check}` : ''} ${path} ${Math.max(0, now() - started)}ms`);
    res.setHeader('Cache-Control', 'no-store');
    if (!assistantSettings(env).on) return res.status(404).json(EMPTY);
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json(EMPTY); }
    const headers = req.headers || {};
    if (fromAnotherSite(headers)) return res.status(403).json(EMPTY);
    // JSON only: a form on another site's page can post form-encoded or text/plain without any script.
    if (String(headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') return res.status(415).json(EMPTY);

    const address = rateKey(clientIp(req));
    const minute = perMinute.hit(address, now());
    const day = perDay.hit(address, now());
    const data = getIndex();
    let body = req.body;
    if (typeof body === 'string') {
      if (body.length > MAX_BODY) return res.status(413).json(EMPTY);
      try { body = JSON.parse(body); } catch { body = null; }
    } else if (body && typeof body === 'object' && JSON.stringify(body).length > MAX_BODY) return res.status(413).json(EMPTY);
    const lang = body && body.lang === 'es' ? 'es' : 'en';
    const fixedOnly = (id) => { const e = data?.fixed(lang, id); return e ? partsOut([{ text: e.text, sources: [] }]) : []; };

    if (minute.limited || day.limited) {
      res.setHeader('Retry-After', minute.limited ? '60' : '3600');
      line('limited', 'local');
      return res.status(429).json({ ok: false, parts: fixedOnly('x-limit'), handoff: true });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.message !== 'string' || body.message.length > MAX_RAW) return res.status(400).json(EMPTY);
    // The message as the browser sent it is what gets signed (the browser stores exactly that, so nothing typed is ever
    // sent back); the cleaned form is what everything else uses.
    const sent = body.message;
    const message = cleanMessage(sent);
    if (!message) return res.status(400).json(EMPTY);
    if (!data) {
      line('unavailable', 'local');
      return res.status(200).json({ ok: false, parts: [], handoff: true });
    }
    const why = assistant.whyNot(data);
    if (why && why !== 'no model configured' && warned !== why) {
      warned = why;
      log(`[assistant] the model stays off: ${why}`);
    }

    try {
      const { turns, dropped } = readTranscript(body.transcript, body.tag, key);
      if (visitorMessages(turns) >= MAX_VISITOR_MESSAGES) {
        line('ended', 'local');
        return res.status(200).json({ ok: true, parts: fixedOnly('x-conversation-end'), handoff: true, end: true });
      }
      const restarted = dropped ? { restarted: true } : {};
      // Screening: aimed at the assistant itself, not at a house. The fixed off-topic note, a strike, and nothing of
      // it is added to the conversation, so it is never sent to a model later either. A message written in another
      // script is not an attack: the note says which languages the assistant answers in, and no strike is counted.
      const screened = screenReason(message);
      if (screened) {
        if (screened !== 'language') strikes.strike(address, now());
        line('screened', 'local', { check: screened });
        return res.status(200).json({ ok: true, parts: fixedOnly(screened === 'language' ? 'x-language' : 'x-off-topic'), handoff: screened === 'language', ...restarted });
      }
      // On strikes (three screened messages in ten minutes): the same note to everything for ten minutes, no model.
      if (strikes.onStrikes(address, now())) {
        line('struck', 'local');
        return res.status(200).json({ ok: true, parts: fixedOnly('x-off-topic'), handoff: false, ...restarted });
      }
      const result = await assistant.answer({ message, lang, turns }, data);
      const parts = partsOut(result.parts);
      line(result.outcome, result.path, { check: result.check });
      // "Not available" is not part of the conversation: no turn, so an outage never reaches a model later.
      if (!result.keep) return res.status(200).json({ ok: false, parts, handoff: result.handoff, ...restarted });
      const ids = [...new Set(result.parts.flatMap((p) => p.sources.map((e) => e.id)))].slice(0, 3);
      const visitorTurn = { role: 'user', text: sent, ids: [] };
      const assistantTurn = { role: 'assistant', text: result.parts.map((p) => p.text).join('\n\n'), ids };
      const previous = turns.length ? body.tag : '';
      const tag = chainTag(key, chainTag(key, previous, visitorTurn), assistantTurn);
      return res.status(200).json({ ok: true, parts, handoff: result.handoff, turn: { text: assistantTurn.text, ids }, tag, ...restarted });
    } catch {
      // Never a 5xx, and never the error's message: it could quote the question.
      line('error', 'local');
      return res.status(200).json({ ok: false, parts: fixedOnly('x-unavailable'), handoff: true });
    }
  };
  handler.limits = { perMinute, perDay, strikes };
  handler.assistant = assistant;
  return handler;
}

export default createAssistantHandler();
