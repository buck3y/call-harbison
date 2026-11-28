// The model client (lib/assistant/model.js), on its own and through the handler: both request formats (exactly what
// is sent, what is never sent, how the reply is read), the 400s it adapts to, refusals and pauses, retries, the time
// limit, the reply size cap, the daily ceiling, the settings it accepts, and the rule that a message leaves the server
// only when the privacy page names where it goes. Stand-ins only: no real model is ever called here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAssistantHandler, assistantStatus } from '../api/assistant.js';
import { indexFromSource } from '../lib/assistant/source.js';
import { prepareIndex } from '../lib/assistant/service.js';
import { ANTHROPIC_VERSION, MODEL_TIMEOUT_MS, THINKING_ROOM, callModel, failureWord, modelSettings, requestFormat } from '../lib/assistant/model.js';
import { APPROVE, behavingPayload, browser, isJudge, logsOf, outcomeOf, standIn, systemOf } from './assistant-standins.js';

const CC_URL = 'https://model.example.test/v1/chat/completions';
const MSG_URL = 'https://api.anthropic.com/v1/messages';
const KEY = 'sk-standin-MODELKEY-31ab';
const settingsFor = (url, extra = {}) => modelSettings({ ASSISTANT_API_URL: url, ASSISTANT_MODEL: 'stand-in-1', ASSISTANT_API_KEY: KEY, ...extra });
const MESSAGES = [{ role: 'system', content: 'SYSTEM-TEXT' }, { role: 'user', content: 'first question' }, { role: 'assistant', content: 'first reply' }, { role: 'user', content: 'second question' }];

/** A recording service for callModel: respond(n, call) returns a Response or throws. */
function service(respond) {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url: String(url), init, body: JSON.parse(init.body) }); return respond(calls.length, calls.at(-1)); };
  return { fetch, calls };
}
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
const ccReply = (content) => json({ choices: [{ message: { role: 'assistant', content } }] });
const msgReply = (content, extra = {}) => json({ id: 'msg_x', type: 'message', role: 'assistant', content, stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 }, ...extra });

const PROVIDER = 'Stand-in Co';
const ENV = { ASSISTANT_API_URL: CC_URL, ASSISTANT_API_KEY: KEY, ASSISTANT_MODEL: 'stand-in-1', ASSISTANT_PROVIDER_NAME: PROVIDER, HQ_SESSION_SECRET: 'model-test-master-secret-at-least-32-characters' };
const index = prepareIndex(indexFromSource({ providerName: PROVIDER }));
const notice = (id, lang = 'en') => index.fixed(lang, id).text;
const make = (fetch, { env = {}, now, idx = index } = {}) => { const logs = logsOf(); const handler = createAssistantHandler({ env: { ...ENV, ...env }, index: idx, fetch, log: logs.log, ...(now ? { now } : {}) }); return { handler, logs }; };
const behave = (body) => (isJudge(body) ? APPROVE : behavingPayload({ system: systemOf(body), lang: 'en' }));

// ---------- the two formats ----------

test('the request format follows the address: Anthropic\'s Messages API for api.anthropic.com or a path ending in /v1/messages', () => {
  const formatOf = (u) => requestFormat(new URL(u));
  assert.equal(formatOf(MSG_URL), 'messages');
  assert.equal(formatOf('https://api.anthropic.com/v1/messages/'), 'messages');
  assert.equal(formatOf('https://gateway.example.test/anthropic/v1/messages'), 'messages');
  assert.equal(formatOf('http://127.0.0.1:8080/v1/messages'), 'messages');
  for (const u of [CC_URL, 'https://api.cloudflare.com/client/v4/accounts/abc/ai/v1/chat/completions', 'https://api.openai.com/v1/chat/completions', 'https://api.x.ai/v1/chat/completions', 'http://127.0.0.1:11434/v1/chat/completions', 'https://example.test/v1/messages/extra']) {
    assert.equal(formatOf(u), 'chat-completions', u);
  }
  assert.equal(settingsFor(MSG_URL).format, 'messages');
  assert.equal(settingsFor(CC_URL).format, 'chat-completions');
});

test('chat-completions: exactly what is sent (the key only as Bearer), and the reply\'s text', async () => {
  const s = service(() => ccReply('{"a":1}'));
  const result = await callModel({ settings: settingsFor(CC_URL), state: {}, messages: MESSAGES, maxTokens: 400, fetch: s.fetch });
  assert.deepEqual(result, { ok: true, content: '{"a":1}' });
  const [{ url, init, body }] = s.calls;
  assert.equal(url, CC_URL);
  assert.deepEqual(Object.keys(init).sort(), ['body', 'headers', 'method', 'redirect', 'signal']);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.deepEqual(init.headers, { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` });
  assert.deepEqual(body, { model: 'stand-in-1', messages: MESSAGES, max_tokens: 400, temperature: 0, response_format: { type: 'json_object' } });
  // The reply sent as the JSON object itself (Cloudflare Workers AI in JSON mode) comes back as text, to be validated.
  assert.deepEqual(await callModel({ settings: settingsFor(CC_URL), messages: MESSAGES, fetch: service(() => ccReply({ reply: 'x' })).fetch }), { ok: true, content: '{"reply":"x"}' });
  for (const odd of [[{ reply: 'x' }], 7, null]) assert.equal((await callModel({ settings: settingsFor(CC_URL), messages: MESSAGES, fetch: service(() => ccReply(odd)).fetch })).reason, 'invalid', JSON.stringify(odd));
  assert.equal((await callModel({ settings: settingsFor(CC_URL), messages: MESSAGES, fetch: service(() => new Response('not json')).fetch })).reason, 'invalid');
  // No key: no Authorization header at all.
  const open = service(() => ccReply('{}'));
  await callModel({ settings: settingsFor(CC_URL, { ASSISTANT_API_KEY: '' }), messages: MESSAGES, fetch: open.fetch });
  assert.deepEqual(open.calls[0].init.headers, { 'Content-Type': 'application/json' });
});

test('messages (Claude): exactly what is sent, what never is, and the text of the reply\'s text blocks', async () => {
  const s = service(() => msgReply([{ type: 'thinking', thinking: 'THINKING-NOT-SHOWN', signature: 'sig' }, { type: 'text', text: '{"reply":' }, { type: 'text', text: '"x"}' }]));
  const twoSystems = [{ role: 'system', content: 'PART-ONE' }, { role: 'system', content: 'PART-TWO' }, ...MESSAGES.slice(1)];
  const result = await callModel({ settings: settingsFor(MSG_URL), state: {}, messages: twoSystems, maxTokens: 400, fetch: s.fetch });
  assert.deepEqual(result, { ok: true, content: '{"reply":"x"}' }, 'the text blocks, joined; the thinking block dropped');
  const [{ url, init, body }] = s.calls;
  assert.equal(url, MSG_URL);
  assert.equal(init.redirect, 'error');
  assert.deepEqual(init.headers, { 'Content-Type': 'application/json', 'x-api-key': KEY, 'anthropic-version': ANTHROPIC_VERSION });
  assert.equal(ANTHROPIC_VERSION, '2026-10-21');
  assert.deepEqual(Object.keys(body).sort(), ['max_tokens', 'messages', 'model', 'output_config', 'system']);
  assert.deepEqual(body, {
    model: 'stand-in-1',
    max_tokens: 400 + THINKING_ROOM,
    system: 'PART-ONE\n\nPART-TWO',
    messages: [{ role: 'user', content: 'first question' }, { role: 'assistant', content: 'first reply' }, { role: 'user', content: 'second question' }],
    output_config: { effort: 'low' },
  });
  assert.equal(THINKING_ROOM, 1024);
  for (const never of ['temperature', 'top_p', 'top_k', 'response_format', 'thinking', 'Authorization', 'authorization']) {
    assert.ok(!(never in body) && !(never in init.headers), never);
  }
  // A refusal is no reply; so is a reply with no text block, or no content list.
  const refused = await callModel({ settings: settingsFor(MSG_URL), messages: MESSAGES, fetch: service(() => msgReply([{ type: 'text', text: '{"reply":"x"}' }], { stop_reason: 'refusal' })).fetch });
  assert.deepEqual([refused.ok, refused.reason, failureWord(refused)], [false, 'refused', 'refused']);
  for (const content of [[], [{ type: 'thinking', thinking: 'x' }], [{ type: 'text', text: 5 }], 'text', null]) {
    const r = await callModel({ settings: settingsFor(MSG_URL), messages: MESSAGES, fetch: service(() => msgReply(content)).fetch });
    assert.deepEqual([r.reason, failureWord(r)], ['invalid', 'format'], JSON.stringify(content));
  }
  // No key: no x-api-key header (a proxy on this machine, say), and still never Authorization.
  const open = service(() => msgReply([{ type: 'text', text: '{}' }]));
  await callModel({ settings: settingsFor('http://127.0.0.1:9/v1/messages', { ASSISTANT_API_KEY: '' }), messages: MESSAGES, fetch: open.fetch });
  assert.deepEqual(open.calls[0].init.headers, { 'Content-Type': 'application/json', 'anthropic-version': ANTHROPIC_VERSION });
});

// ---------- the 400s it adapts to ----------

test('chat-completions, a 400 that names a parameter: changed at once, the same request again, and remembered', async () => {
  const ERRTEXT = 'ERRBODY-55x';
  const refuse = (message) => json({ error: { message: `${message} ${ERRTEXT} first question`, type: 'invalid_request_error' } }, 400);
  const cases = [
    ['response_format', "Invalid parameter: 'response_format' of type 'json_object' is not supported with this model.", (b) => !('response_format' in b) && b.max_tokens === 400 && b.temperature === 0],
    ['a bare 400', 'Bad request.', (b) => !('response_format' in b) && b.max_tokens === 400 && b.temperature === 0],
    ['max_tokens', "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", (b) => b.max_completion_tokens === 400 && !('max_tokens' in b) && b.response_format && b.temperature === 0],
    ['temperature', "Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported.", (b) => !('temperature' in b) && b.max_tokens === 400 && b.response_format],
  ];
  for (const [name, message, fixed] of cases) {
    const state = {};
    const s = service((n) => (n === 1 ? refuse(message) : ccReply('{"a":1}')));
    const result = await callModel({ settings: settingsFor(CC_URL), state, messages: MESSAGES, maxTokens: 400, fetch: s.fetch });
    assert.deepEqual(result, { ok: true, content: '{"a":1}' }, `${name}: the first message gets its reply`);
    assert.equal(s.calls.length, 2, name);
    assert.ok(fixed(s.calls[1].body), `${name}: ${JSON.stringify(s.calls[1].body)}`);
    assert.ok(!JSON.stringify(result).includes(ERRTEXT), 'nothing of the error body comes back');
    // Remembered: the next call is sent the new way straight away.
    const next = service(() => ccReply('{"a":2}'));
    await callModel({ settings: settingsFor(CC_URL), state, messages: MESSAGES, maxTokens: 400, fetch: next.fetch });
    assert.equal(next.calls.length, 1);
    assert.ok(fixed(next.calls[0].body), `${name}: remembered`);
  }
  // Two in a row (max_tokens, then temperature): two retries, then the reply.
  const both = service((n) => (n === 1 ? refuse("'max_tokens' is not supported, use 'max_completion_tokens'") : n === 2 ? refuse("'temperature' does not support 0") : ccReply('{"a":3}')));
  const state = {};
  assert.equal((await callModel({ settings: settingsFor(CC_URL), state, messages: MESSAGES, fetch: both.fetch })).ok, true);
  assert.equal(both.calls.length, 3);
  assert.deepEqual(Object.keys(both.calls[2].body).sort(), ['max_completion_tokens', 'messages', 'model', 'response_format']);
  // At most two such retries in one call: a third refusal is the service's status, and what it named is remembered.
  const three = service((n) => (n === 1 ? refuse("'max_tokens' is not supported") : n === 2 ? refuse("'temperature' does not support 0") : n === 3 ? refuse("'response_format' is not supported") : ccReply('{"a":4}')));
  const s3 = {};
  const r3 = await callModel({ settings: settingsFor(CC_URL), state: s3, messages: MESSAGES, fetch: three.fetch });
  assert.deepEqual([r3.ok, failureWord(r3), three.calls.length], [false, 'status-400', 3]);
  assert.deepEqual(s3, { tokensField: 'max_completion_tokens', temperature: false, jsonMode: false });
  // Nothing left to change: a 400 is the status, no endless retrying.
  const stuck = service(() => refuse('Bad request.'));
  const r4 = await callModel({ settings: settingsFor(CC_URL), state: {}, messages: MESSAGES, fetch: stuck.fetch });
  assert.deepEqual([failureWord(r4), stuck.calls.length], ['status-400', 2]);
  // A 400 that names a parameter already changed, and nothing else, is not answered by dropping response_format.
  const named = service(() => refuse("'max_completion_tokens' must be at most 100"));
  const r5 = await callModel({ settings: settingsFor(CC_URL), state: { tokensField: 'max_completion_tokens' }, messages: MESSAGES, fetch: named.fetch });
  assert.deepEqual([failureWord(r5), named.calls.length], ['status-400', 1]);
  assert.ok(named.calls[0].body.response_format);
});

test('the error body of a 400 is never logged: through the handler, the first visitor gets the model\'s reply', async () => {
  const lines = [];
  const capture = (...args) => lines.push(args.map(String).join(' '));
  const original = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  Object.assign(console, { log: capture, error: capture, warn: capture, info: capture });
  try {
    const model = standIn((body, n) => (n === 1 ? new Response(JSON.stringify({ error: { message: 'response_format unsupported ERRBODY-77q' } }), { status: 400 }) : behave(body)));
    const handler = createAssistantHandler({ env: ENV, index, fetch: model.fetch });
    const res = await browser(handler).send('Are there any fees or commissions?');
    assert.equal(res.body.ok, true);
    assert.ok(res.body.turn, 'a model reply');
    assert.equal(model.calls.length, 3, 'refused, asked again at once, then the second opinion');
    assert.ok(model.calls[0].body.response_format && !model.calls[1].body.response_format && !model.calls[2].body.response_format);
    assert.ok(!JSON.stringify(res.body).includes('ERRBODY'));
  } finally { Object.assign(console, original); }
  assert.ok(lines.length >= 1);
  for (const line of lines) assert.doesNotMatch(line, /ERRBODY|response_format/, line);
});

test('messages, a 400 while output_config was sent: asked again at once without it, and remembered; without it a 400 is the status', async () => {
  const state = {};
  const s = service((n) => (n === 1 ? json({ type: 'error', error: { type: 'invalid_request_error', message: 'output_config: effort is not supported' } }, 400) : msgReply([{ type: 'text', text: '{"a":1}' }])));
  assert.deepEqual(await callModel({ settings: settingsFor(MSG_URL), state, messages: MESSAGES, fetch: s.fetch }), { ok: true, content: '{"a":1}' });
  assert.equal(s.calls.length, 2);
  assert.ok(s.calls[0].body.output_config && !('output_config' in s.calls[1].body));
  assert.equal(state.effort, false);
  const again = service(() => json({ type: 'error', error: { type: 'invalid_request_error', message: 'model: not found' } }, 400));
  const r = await callModel({ settings: settingsFor(MSG_URL), state, messages: MESSAGES, fetch: again.fetch });
  assert.deepEqual([failureWord(r), again.calls.length], ['status-400', 1]);
  assert.ok(!('output_config' in again.calls[0].body));
});

// ---------- refusals, pauses, retries, limits ----------

test('a 429 or a 5xx: "not available", and the model is left alone for a while (no retry storm), in both formats', async () => {
  for (const [url, status, pauseMs, word] of [[CC_URL, 429, 121_000, 'busy'], [CC_URL, 500, 31_000, 'status-500'], [MSG_URL, 529, 31_000, 'status-529'], [MSG_URL, 429, 121_000, 'busy']]) {
    let t = Date.parse('2026-11-28T18:00:00Z');
    const model = standIn(() => new Response('{"error":"busy"}', { status, headers: status === 429 ? { 'retry-after': '120' } : {} }));
    const { handler, logs } = make(model.fetch, { env: { ASSISTANT_API_URL: url }, now: () => t });
    const first = await browser(handler).send('Are there any fees or commissions?');
    assert.equal(first.statusCode, 200);
    assert.deepEqual(first.body.parts.map((p) => p.text), [notice('x-unavailable')]);
    assert.equal(first.body.turn, undefined, '"not available" is not part of the conversation');
    assert.equal(outcomeOf(logs.lines.at(-1)), `fallback ${word}`);
    assert.equal(model.calls.length, 1);
    t += 10_000;
    const paused = await browser(handler).send('How fast can you close?');
    assert.deepEqual(paused.body.parts.map((p) => p.text), [notice('x-unavailable')]);
    assert.equal(outcomeOf(logs.lines.at(-1)), 'unavailable');
    assert.equal(model.calls.length, 1, `paused after ${status}`);
    t += pauseMs;
    await browser(handler).send('How fast can you close?');
    assert.equal(model.calls.length, 2, 'asked again once the pause is over');
  }
});

test('a network error is retried once; a timeout is not; a redirect is refused (fetch with redirect "error")', async () => {
  for (const url of [CC_URL, MSG_URL]) {
    const settings = settingsFor(url);
    const dropped = service(() => { throw new TypeError('fetch failed'); });
    assert.equal((await callModel({ settings, messages: MESSAGES, fetch: dropped.fetch })).reason, 'network');
    assert.equal(dropped.calls.length, 2, 'one retry');
    const flaky = service((n) => { if (n === 1) throw new TypeError('fetch failed'); return url === MSG_URL ? msgReply([{ type: 'text', text: '{}' }]) : ccReply('{}'); });
    assert.equal((await callModel({ settings, messages: MESSAGES, fetch: flaky.fetch })).ok, true, 'the retry can succeed');
    // fetch with redirect: "error" rejects on a 3xx; the stand-in does what fetch does.
    const moved = service((n, call) => { assert.equal(call.init.redirect, 'error'); throw new TypeError('fetch failed: unexpected redirect'); });
    assert.equal((await callModel({ settings, messages: MESSAGES, fetch: moved.fetch })).reason, 'network');
    const late = service(() => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); });
    assert.equal((await callModel({ settings, messages: MESSAGES, fetch: late.fetch })).reason, 'timeout');
    assert.equal(late.calls.length, 1, 'no retry after a timeout');
  }
});

test('a reply over 64 KB is no reply', async () => {
  const huge = service(() => ccReply('x'.repeat(70 * 1024)));
  assert.equal((await callModel({ settings: settingsFor(CC_URL), messages: MESSAGES, fetch: huge.fetch })).reason, 'invalid');
  const hugeMsg = service(() => msgReply([{ type: 'text', text: 'x'.repeat(70 * 1024) }]));
  assert.equal((await callModel({ settings: settingsFor(MSG_URL), messages: MESSAGES, fetch: hugeMsg.fetch })).reason, 'invalid');
});

test(`a slow model: after ${MODEL_TIMEOUT_MS / 1000} seconds the visitor gets "not available", never a 5xx`, async () => {
  const slow = standIn((body, n, call) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve('{"reply":"late","sources":[],"handoff":false}'), 30_000);
    call.init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(call.init.signal.reason); });
  }));
  const { handler, logs } = make(slow.fetch);
  const started = Date.now();
  const res = await browser(handler).send('Are there any fees or commissions?');
  const took = Date.now() - started;
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.parts.map((p) => p.text), [notice('x-unavailable')]);
  assert.ok(took >= MODEL_TIMEOUT_MS - 100 && took < MODEL_TIMEOUT_MS + 2000, `${took}ms`);
  assert.equal(slow.calls.length, 1);
  assert.equal(outcomeOf(logs.lines.at(-1)), 'fallback timeout');
});

test('the daily ceiling for the whole site: past it, "not available" and nothing is sent; 0 keeps the model off', async () => {
  let t = Date.parse('2026-11-28T08:00:00Z');
  const model = standIn(behave);
  const { handler, logs } = make(model.fetch, { env: { ASSISTANT_DAILY_MAX: '2' }, now: () => t });
  const first = await browser(handler).send('Are there any fees or commissions?');
  assert.equal(outcomeOf(logs.lines.at(-1)), 'replied');
  assert.ok(first.body.turn);
  for (let i = 0; i < 4; i += 1) {
    const res = await browser(handler).send('Are there any fees or commissions?');
    assert.deepEqual(res.body.parts.map((p) => p.text), [notice('x-unavailable')]);
    assert.equal(outcomeOf(logs.lines.at(-1)), 'unavailable');
  }
  assert.equal(model.calls.length, 2, 'the reply and the second opinion of the first message');
  t += 24 * 60 * 60_000;
  await browser(handler).send('Are there any fees or commissions?');
  assert.equal(model.calls.length, 4, 'a new day');
  const off = standIn(behave);
  const zero = make(off.fetch, { env: { ASSISTANT_DAILY_MAX: '0' } });
  await browser(zero.handler).send('fees?');
  assert.equal(off.calls.length, 0, 'ASSISTANT_DAILY_MAX=0 keeps the model off');
  assert.equal(outcomeOf(zero.logs.lines.at(-1)), 'unavailable');
  assert.ok(zero.logs.lines.includes('[assistant] the model stays off: ASSISTANT_DAILY_MAX is 0'));
});

test('a message leaves the server only when the privacy page names where it goes', async () => {
  for (const env of [{ ASSISTANT_PROVIDER_NAME: '', ASSISTANT_PREVIEW: '1' }, { ASSISTANT_PROVIDER_NAME: 'Someone Else' }]) {
    const model = standIn(behave);
    const { handler, logs } = make(model.fetch, { env });
    for (const q of ['Are there any fees or commissions?', 'How fast can you close?']) {
      const res = await browser(handler).send(q);
      assert.deepEqual(res.body.parts.map((p) => p.text), [notice('x-unavailable')]);
      assert.equal(res.body.turn, undefined);
    }
    assert.equal(model.calls.length, 0, 'the model is never called');
    assert.equal(logs.lines.filter((l) => l.startsWith('[assistant] the model stays off')).length, 1, 'said once, in one line');
    assert.deepEqual(logs.lines.filter((l) => !l.startsWith('[assistant] the model stays off')).map(outcomeOf), ['unavailable', 'unavailable']);
  }
  // Pages built without a provider (the local preview): nothing goes anywhere, whatever the server is set to.
  const unnamed = prepareIndex(indexFromSource({ providerName: '' }));
  const model = standIn(behave);
  await browser(make(model.fetch, { idx: unnamed }).handler).send('Are there any fees or commissions?');
  assert.equal(model.calls.length, 0, 'pages built without a provider: nothing goes anywhere');
  assert.equal(assistantStatus({ env: { ASSISTANT: 'off' } }), '');
});

test('the settings: https only (plain http only to this machine), no credentials in the address, both address and model', () => {
  assert.deepEqual(modelSettings({}), { off: 'no model configured' });
  assert.match(modelSettings({ ASSISTANT_API_URL: CC_URL }).off, /must both be set/);
  assert.match(modelSettings({ ASSISTANT_MODEL: 'm' }).off, /must both be set/);
  assert.match(modelSettings({ ASSISTANT_API_URL: 'not a url', ASSISTANT_MODEL: 'm' }).off, /not a URL/);
  assert.match(modelSettings({ ASSISTANT_API_URL: 'http://model.example.test/v1/chat/completions', ASSISTANT_MODEL: 'm' }).off, /must use https/);
  assert.match(modelSettings({ ASSISTANT_API_URL: 'http://api.anthropic.com/v1/messages', ASSISTANT_MODEL: 'm' }).off, /must use https/);
  assert.match(modelSettings({ ASSISTANT_API_URL: 'https://user:pw@model.example.test/v1', ASSISTANT_MODEL: 'm' }).off, /user name or password/);
  for (const local of ['http://127.0.0.1:8080/v1/chat/completions', 'http://localhost:11434/v1/chat/completions', 'http://[::1]:9/v1/messages']) assert.ok(!modelSettings({ ASSISTANT_API_URL: local, ASSISTANT_MODEL: 'm' }).off, local);
  const s = modelSettings({ ASSISTANT_API_URL: MSG_URL, ASSISTANT_MODEL: ' claude-haiku-5-5 ', ASSISTANT_API_KEY: ' k ', ASSISTANT_PROVIDER_NAME: ' Anthropic ' });
  assert.deepEqual(s, { url: MSG_URL, host: 'api.anthropic.com', format: 'messages', model: 'claude-haiku-5-5', key: 'k', dailyMax: 500, providerName: 'Anthropic', judge: true });
  assert.equal(modelSettings({ ...ENV, ASSISTANT_DAILY_MAX: '150' }).dailyMax, 150);
  assert.equal(modelSettings({ ...ENV, ASSISTANT_DAILY_MAX: 'lots' }).dailyMax, 500);
  assert.equal(modelSettings({ ...ENV, ASSISTANT_JUDGE: 'off' }).judge, false);
  assert.ok(!('mode' in modelSettings(ENV)), 'there is no mode any more');
});
