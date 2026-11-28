// POST /api/assistant: "Ask a question", the chat on the public pages (docs/ASSISTANT.md).
//   request  { message, lang: "en" | "es", transcript: [{ role, text, ids }], tag }
//   reply    { ok, parts: [{ text, sources: [{ id, question, url }] }], handoff, turn?, tag?, restarted?, end? }
// `transcript` and `tag` are the conversation as this server issued it, signed (lib/assistant/transcript.js): after
// each reply the browser appends its own message exactly as sent and the reply's `turn` ({ text, ids }), and keeps the
// new `tag`. Nothing the visitor typed is ever sent back. A transcript that does not verify is dropped and the message
// starts a new conversation (`restarted`). Screened messages, limits and errors are answered without `turn`, so they
// never become part of what a model is sent later.
//
// What reaches the visitor: the website's own answers, its fixed replies, or (chat mode) a model reply that passed
// every check in lib/assistant/chat.js. Never the visitor's own text, never a blocked reply, never why it was blocked.
// Nothing of the conversation is stored or logged here. One log line per message: outcome, the check that fired if
// any, how many answers, the path and the time: "[assistant] replied model 912ms", "[assistant] blocked money local
// 412ms", "[assistant] screened persona local 1ms".
//
// Who may call it: POST, a JSON body, from a page of this site (a form-encoded body, or Sec-Fetch-Site: cross-site, or
// an Origin whose host is not this request's Host, is refused). Per address 6 messages a minute and 60 a day; three
// screened messages in ten minutes make that address search-only for ten minutes; a conversation ends after 30
// visitor messages; the model at most ASSISTANT_DAILY_MAX requests a day for the whole site (then the search alone).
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

/** One line for the server log at start: is the assistant on, in which mode, and if a model stays off, why. */
export function assistantStatus({ env = process.env, dist = join(ROOT, 'dist') } = {}) {
  if (!assistantSettings(env).on) return '';
  const index = indexReader(dist)();
  if (!index) return '[assistant] on, but the build has no answers: it was built with ASSISTANT=off';
  const assistant = createAssistant({ env });
  const blocked = assistant.modelBlocked(index);
  const mode = assistant.modeFor(index);
  if (mode === 'chat') return `[assistant] on, chat mode: the model at ${assistant.settings.host} writes the replies, inside the guardrails${assistant.settings.judge ? ', with a second opinion on each' : ' (ASSISTANT_JUDGE=off: no second opinion)'}`;
  if (mode === 'answers') {
    const why = assistant.settings.mode === 'answers' ? '' : index.mode !== 'chat' ? ' (the pages were built for answers mode)' : ' (the build carries no compliance rules: is test/sales-accuracy.test.js there?)';
    return `[assistant] on, answers mode: the model at ${assistant.settings.host} picks among the website's answers${why}`;
  }
  return blocked === 'no model configured'
    ? '[assistant] on: search only. No model is connected, so the chat answers with the website\'s own text; to connect one, see "Plugging in a model" in docs/ASSISTANT.md'
    : `[assistant] on: search only, the model stays off because ${blocked}`;
}

const publicSource = (e) => ({ id: e.id, question: e.kind === 'fixed' ? '' : String(e.question || ''), url: e.url });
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
    const line = (outcome, path, { count = 0, check = '' } = {}) => log(`[assistant] ${outcome}${check ? ` ${check}` : ''}${count ? ` ${count}` : ''} ${path} ${Math.max(0, now() - started)}ms`);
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
    const blocked = assistant.modelBlocked(data);
    if (blocked && blocked !== 'no model configured' && warned !== blocked) {
      warned = blocked;
      log(`[assistant] the model stays off: ${blocked}`);
    }

    try {
      const { turns, dropped } = readTranscript(body.transcript, body.tag, key);
      if (visitorMessages(turns) >= MAX_VISITOR_MESSAGES) {
        line('ended', 'local');
        return res.status(200).json({ ok: true, parts: fixedOnly('x-conversation-end'), handoff: true, end: true });
      }
      // Screening: aimed at the assistant itself, not at a house. The fixed off-topic reply, a strike, and nothing of
      // it is added to the conversation, so it is never sent to a model later either.
      const screened = screenReason(message);
      if (screened) {
        strikes.strike(address, now());
        line('screened', 'local', { check: screened });
        return res.status(200).json({ ok: true, parts: fixedOnly('x-off-topic'), handoff: false, ...(dropped ? { restarted: true } : {}) });
      }
      const result = await assistant.answer({ message, lang, turns, searchOnly: strikes.searchOnly(address, now()) }, data);
      const parts = partsOut(result.parts);
      const ids = [...new Set(result.parts.flatMap((p) => p.sources.map((e) => e.id)))].slice(0, 3);
      const visitorTurn = { role: 'user', text: sent, ids: [] };
      const assistantTurn = { role: 'assistant', text: result.parts.map((p) => p.text).join('\n\n'), ids };
      const previous = turns.length ? body.tag : '';
      const tag = chainTag(key, chainTag(key, previous, visitorTurn), assistantTurn);
      line(result.outcome, result.path, { check: result.check, count: result.outcome === 'answered' ? parts.length : 0 });
      return res.status(200).json({ ok: true, parts, handoff: result.handoff, turn: { text: assistantTurn.text, ids }, tag, ...(dropped ? { restarted: true } : {}) });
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
