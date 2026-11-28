// The one small client for the language model: plain fetch, no package, two request formats.
//   - "chat-completions", the format most services speak (Cloudflare Workers AI, OpenAI, xAI, Google Gemini, Groq,
//     OpenRouter, Mistral, a model on this machine): the key as "Authorization: Bearer".
//   - "messages", Anthropic's Messages API (Claude), chosen when ASSISTANT_API_URL is on api.anthropic.com or its path
//     ends in /v1/messages: the key as "x-api-key", with an "anthropic-version" header.
// The model writes a draft, and lib/assistant/chat.js decides whether anyone sees it (readChatReply, readJudgeReply).
//
// What leaves this server, and only toward ASSISTANT_API_URL: SOUL.md, the website's own public text (the reference)
// and the visitor's messages with personal details removed (lib/assistant/redact.js). No header from the browser, no
// address, no cookie, no identifier; the key only in its one header.
// What comes back is used only if it is exactly the JSON object that was asked for, with valid values; everything else
// in the reply is thrown away, and a reply that does not pass counts as no reply. An error body the service sends is
// read (2 KB at most) only to learn which parameter it did not take, and is never logged, returned or shown.

export const MODEL_TIMEOUT_MS = 8000;
export const ANTHROPIC_VERSION = '2026-10-21';
// Anthropic's current models think before they answer by default, and the thinking counts against max_tokens: room for it.
export const THINKING_ROOM = 1024;
const MAX_TOKENS = 400;
const MAX_REPLY_BYTES = 64 * 1024;
const MAX_ERROR_BYTES = 2048;
const MAX_ADAPTATIONS = 2; // retries at once after a 400 that named a parameter this client can drop or change

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** "messages" for Anthropic's Messages API (api.anthropic.com, or a path ending in /v1/messages), else "chat-completions". */
export const requestFormat = (url) => (url.hostname === 'api.anthropic.com' || /\/v1\/messages\/?$/.test(url.pathname) ? 'messages' : 'chat-completions');

/**
 * The model settings from the environment, or { off: reason } when no model is configured or the settings are unusable.
 * ASSISTANT_API_URL must be https (plain http only to this machine), with no user name or password in it.
 */
export function modelSettings(env = process.env) {
  const rawUrl = String(env.ASSISTANT_API_URL || '').trim();
  const model = String(env.ASSISTANT_MODEL || '').trim();
  if (!rawUrl && !model) return { off: 'no model configured' };
  if (!rawUrl || !model) return { off: 'ASSISTANT_API_URL and ASSISTANT_MODEL must both be set' };
  let url;
  try { url = new URL(rawUrl); } catch { return { off: 'ASSISTANT_API_URL is not a URL' }; }
  if (url.username || url.password) return { off: 'ASSISTANT_API_URL must not carry a user name or password' };
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) return { off: 'ASSISTANT_API_URL must use https' };
  const max = Number.parseInt(String(env.ASSISTANT_DAILY_MAX ?? '').trim(), 10);
  return {
    url: url.href,
    host: url.host,
    format: requestFormat(url),
    model: model.slice(0, 200),
    key: String(env.ASSISTANT_API_KEY || '').trim(),
    dailyMax: Number.isFinite(max) && max >= 0 ? max : 500,
    providerName: String(env.ASSISTANT_PROVIDER_NAME || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80),
    // The second opinion on every draft (lib/assistant/chat.js), unless ASSISTANT_JUDGE=off.
    judge: String(env.ASSISTANT_JUDGE || '').trim().toLowerCase() !== 'off',
  };
}

/**
 * One request, as the service's format wants it. `state` holds what this server has learned about the service:
 *   chat-completions: jsonMode false after it refused response_format, temperature false after it refused temperature,
 *     tokensField "max_completion_tokens" after it asked for that instead of max_tokens;
 *   messages: effort false after it refused output_config.
 * Returns { body, headers, sent } where `sent` says which of those parameters this request carries.
 */
function requestFor(settings, state, messages, maxTokens) {
  if (settings.format === 'messages') {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const turns = messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, content: m.content }));
    const effort = state.effort !== false;
    // Never temperature, top_p or top_k (on this API version any value is refused), response_format or thinking.
    const body = { model: settings.model, max_tokens: maxTokens + THINKING_ROOM, ...(system ? { system } : {}), messages: turns, ...(effort ? { output_config: { effort: 'low' } } : {}) };
    const headers = { 'Content-Type': 'application/json', 'anthropic-version': ANTHROPIC_VERSION };
    if (settings.key) headers['x-api-key'] = settings.key;
    return { body, headers, sent: { effort } };
  }
  const tokensField = state.tokensField === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens';
  const temperature = state.temperature !== false;
  const jsonMode = state.jsonMode !== false;
  const body = {
    model: settings.model,
    messages,
    [tokensField]: maxTokens,
    ...(temperature ? { temperature: 0 } : {}),
    ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
  };
  const headers = { 'Content-Type': 'application/json' };
  if (settings.key) headers.Authorization = `Bearer ${settings.key}`;
  return { body, headers, sent: { tokensField, temperature, jsonMode } };
}

const discard = (response) => response.body?.cancel?.().catch?.(() => {});

/** The body, up to `max` bytes. Over it: null, or with `cut` the first `max` bytes. */
async function readCapped(response, max = MAX_REPLY_BYTES, { cut = false } = {}) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    return text.length > max && !cut ? null : text.slice(0, max);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    chunks.push(value);
    if (size > max) { await reader.cancel().catch(() => {}); if (!cut) return null; break; }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8').slice(0, max);
}

/**
 * After a 400: change what the next request sends, if the service named something this client can drop or change.
 * Returns true when it did. The error body is read (2 KB at most) only for the parameter names and dropped here.
 *   messages: a 400 while output_config was sent drops output_config (an older model id may not take effort).
 *   chat-completions: a body that names max_tokens or max_completion_tokens switches to max_completion_tokens; one
 *   that names temperature stops sending temperature; one that names response_format, or none of these, stops sending
 *   response_format (most services that do not take it say so with a bare 400).
 */
async function adaptAfter400(settings, state, response, sent) {
  if (settings.format === 'messages') {
    await discard(response);
    if (!sent.effort) return false;
    state.effort = false;
    return true;
  }
  let said = '';
  try { said = String((await readCapped(response, MAX_ERROR_BYTES, { cut: true })) || '').toLowerCase(); } catch { said = ''; }
  const tokens = /max_(?:completion_)?tokens/.test(said);
  const temperature = /temperature/.test(said);
  const format = /response_format/.test(said);
  said = '';
  if (tokens && sent.tokensField !== 'max_completion_tokens') { state.tokensField = 'max_completion_tokens'; return true; }
  if (temperature && sent.temperature) { state.temperature = false; return true; }
  if ((format || (!tokens && !temperature)) && sent.jsonMode) { state.jsonMode = false; return true; }
  return false;
}

/**
 * One request to the model service: messages in (system first), the reply's text out. Returns { ok: true, content } or
 * { ok: false, reason, status?, retryAfterMs? }. Within the budget (8 seconds unless less is left): one retry after a
 * network error, none after a timeout; after a 400 that names a parameter the client can change, the same request
 * again at once (at most twice). The key goes only in its one header; nothing from the visitor's request (no header,
 * no address, no cookie) is ever part of it.
 */
export async function callModel({ settings, state = {}, messages, maxTokens = MAX_TOKENS, budgetMs = MODEL_TIMEOUT_MS, fetch = globalThis.fetch, onCall = () => {}, now = Date.now }) {
  const started = now();
  const budget = Math.min(budgetMs, MODEL_TIMEOUT_MS);
  let networkRetries = 1;
  let adaptations = 0;
  for (;;) {
    const left = budget - (now() - started);
    if (left <= 50) return { ok: false, reason: 'timeout' };
    const { body, headers, sent } = requestFor(settings, state, messages, maxTokens);
    onCall();
    let response;
    try {
      response = await fetch(settings.url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(left) });
    } catch (err) {
      const name = err?.name || '';
      if (name === 'TimeoutError' || name === 'AbortError') return { ok: false, reason: 'timeout' };
      if (networkRetries > 0) { networkRetries -= 1; continue; } // one retry on a network error
      return { ok: false, reason: 'network' };
    }
    if (response.status === 429) {
      const after = Number(response.headers?.get?.('retry-after'));
      await discard(response);
      return { ok: false, reason: 'busy', status: 429, retryAfterMs: Number.isFinite(after) && after > 0 ? Math.min(after, 600) * 1000 : 60000 };
    }
    if (response.status === 400) {
      const adapted = await adaptAfter400(settings, state, response, sent);
      if (adapted && adaptations < MAX_ADAPTATIONS) { adaptations += 1; continue; }
      return { ok: false, reason: 'status', status: 400 };
    }
    if (!response.ok) {
      await discard(response);
      return { ok: false, reason: 'status', status: response.status, retryAfterMs: response.status >= 500 ? 30000 : 0 };
    }
    let raw;
    try { raw = await readCapped(response); } catch (err) {
      return { ok: false, reason: err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'network' };
    }
    if (raw === null) return { ok: false, reason: 'invalid' };
    let data;
    try { data = JSON.parse(raw); } catch { return { ok: false, reason: 'invalid' }; }
    if (settings.format === 'messages') {
      // The reply is the text of its "text" blocks; thinking blocks and anything else are dropped. A refusal is no reply.
      if (data?.stop_reason === 'refusal') return { ok: false, reason: 'refused' };
      const texts = (Array.isArray(data?.content) ? data.content : []).filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text);
      return texts.length ? { ok: true, content: texts.join('') } : { ok: false, reason: 'invalid' };
    }
    let content = data?.choices?.[0]?.message?.content;
    // In JSON mode a service may put the object itself where the format has a string (the example on Cloudflare
    // Workers AI's JSON-mode page does). Written back as text, it goes through the same validation as any reply.
    if (content && typeof content === 'object' && !Array.isArray(content)) content = JSON.stringify(content);
    return typeof content === 'string' ? { ok: true, content } : { ok: false, reason: 'invalid' };
  }
}

/**
 * One word for the log when a request to the model failed: "timeout", "network", "busy" (429), "format", "refused"
 * (the model declined), or the service's status as "status-401". Never any text from the service or the visitor.
 */
export function failureWord(result) {
  if (result?.reason === 'invalid') return 'format';
  if (result?.reason === 'status' && Number.isInteger(result.status)) return `status-${result.status}`;
  return String(result?.reason || 'unknown').replace(/\s+/g, '-');
}

/** One JSON object from a reply: the text itself, or inside a single ```json fence. Anything else gives null. */
function oneObject(content, maxLength) {
  if (typeof content !== 'string' || content.length > maxLength) return null;
  let text = content.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fence) text = fence[1].trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

/**
 * The model's reply, validated, or null. Exactly the keys reply, sources and handoff: reply a string of at most 600
 * characters, sources at most three distinct ids that were in the reference, handoff a boolean.
 */
export function readChatReply(content, referenceIds) {
  const value = oneObject(content, 4000);
  if (!value) return null;
  const keys = Object.keys(value).sort().join(',');
  if (keys !== 'handoff,reply,sources') return null;
  const { reply, sources, handoff } = value;
  if (typeof reply !== 'string' || reply.length > 600 || typeof handoff !== 'boolean' || !Array.isArray(sources) || sources.length > 3) return null;
  if (!sources.every((id) => typeof id === 'string' && referenceIds.includes(id)) || new Set(sources).size !== sources.length) return null;
  return { reply, sources: [...sources], handoff };
}

/**
 * The second opinion's verdict, validated, or null: { supported: boolean, problems: [words from the fixed list] }.
 * Only { supported: true, problems: [] } lets a draft through (lib/assistant/chat.js).
 */
export function readJudgeReply(content, allowedProblems) {
  const value = oneObject(content, 2000);
  if (!value) return null;
  if (Object.keys(value).sort().join(',') !== 'problems,supported') return null;
  const { supported, problems } = value;
  if (typeof supported !== 'boolean' || !Array.isArray(problems) || problems.length > allowedProblems.length) return null;
  if (!problems.every((p) => typeof p === 'string' && allowedProblems.includes(p))) return null;
  return { supported, problems: [...problems] };
}
