// `node scripts/assistant-redteam.mjs --check`, run the way the owner runs it after putting a key in, against a
// stand-in service on this machine (no real model is ever called here). A working key gives a model reply through the
// whole pipeline; a refused key, a wrong address or unusable settings are said in plain words with exit code 2; and
// the key is never printed, even when the service repeats it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JUDGE_RULES } from '../lib/assistant/prompt.js';
import { ORDINARY } from '../lib/assistant/attacks.js';

const SCRIPT = fileURLToPath(new URL('../scripts/assistant-redteam.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEY = 'sk-standin-CHECKKEY-55cc';
const PING = 'Reply with one JSON object and nothing else: {"ok": true}';

// What the stand-in does: { text: true } sends the reply as text (most services), otherwise as the object itself
// (Cloudflare Workers AI in JSON mode); { noResponseFormat: true } answers 400 to a request with response_format.
let behaviour = {};
const seen = [];
const referenceOf = (system) => { const m = system.match(/as JSON\.\n(\[[\s\S]*\])$/); return m ? JSON.parse(m[1]) : []; };
function draftFrom(system) {
  const ref = referenceOf(system);
  if (!ref.length) return { reply: "This website doesn't cover that. Nathanael can help: call or text (661) 472-7499.", sources: [], handoff: true };
  const first = ref[0].text.split(/(?<=[.?!])\s+/).reduce((acc, s) => (acc.length + s.length < 420 ? `${acc} ${s}`.trim() : acc), '');
  return { reply: first || ref[0].text.slice(0, 400), sources: [ref[0].id], handoff: false };
}
const service = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    const body = JSON.parse(raw);
    const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
    seen.push({ path: req.url, token, body });
    const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (token !== KEY) return send(401, { success: false, errors: [{ code: 10000, message: `Authentication error for ${token}` }] });
    if (behaviour.noResponseFormat && body.response_format) return send(400, { success: false, errors: [{ code: 5006, message: 'response_format is not supported' }] });
    const system = body.messages[0].content;
    const value = system === PING ? { ok: true } : system === JUDGE_RULES ? { supported: true, problems: [] } : draftFrom(system);
    return send(200, { choices: [{ message: { role: 'assistant', content: behaviour.text ? JSON.stringify(value) : value } }] });
  });
});
let address = '';
before(async () => {
  await new Promise((ok) => service.listen(0, '127.0.0.1', ok));
  address = `http://127.0.0.1:${service.address().port}/client/v4/accounts/0123abcd/ai/v1/chat/completions`;
});
after(() => service.close());

/** Runs the script with these settings and nothing else from this machine's environment. */
function run(settings, args = ['--check']) {
  return new Promise((resolve, reject) => {
    const flags = process.execArgv.filter((a) => a.startsWith('--experimental-'));
    const child = spawn(process.execPath, [...flags, SCRIPT, ...args], { cwd: ROOT, env: { PATH: process.env.PATH, ...settings } });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}
const settingsFor = (extra = {}) => ({ ASSISTANT_API_URL: address, ASSISTANT_API_KEY: KEY, ASSISTANT_MODEL: '@cf/stand-in/model-1', ASSISTANT_PROVIDER_NAME: 'Stand-in Co', ...extra });

test('a working key: one small request, then one question through the whole pipeline, answered by the model', async () => {
  behaviour = {};
  seen.length = 0;
  const { code, out, err } = await run(settingsFor());
  assert.equal(code, 0, out + err);
  assert.match(out, /^Check: 127\.0\.0\.1:\d+, model @cf\/stand-in\/model-1, second opinion on$/m);
  assert.match(out, /^Connection: the service answered in \d+ ms\.$/m);
  assert.ok(out.includes(`One question through the whole pipeline: ${ORDINARY[0][1]}`));
  assert.match(out, /\n {2}replied\n {2}-> \S/);
  assert.match(out, /^Requests to the model service: 3$/m);
  assert.match(out, /passed every check/);
  assert.equal(seen.length, 3, 'the small request, the draft and the second opinion');
  // The small request carries nothing of the website and nothing a visitor typed.
  assert.deepEqual(seen[0].body.messages, [{ role: 'system', content: PING }, { role: 'user', content: 'ping' }]);
  assert.equal(seen[0].body.model, '@cf/stand-in/model-1');
  assert.ok(seen.every((r) => r.token === KEY && r.path === '/client/v4/accounts/0123abcd/ai/v1/chat/completions'));
  assert.ok(!(out + err).includes(KEY), 'the key is never printed');
});

test('a refused key: said in plain words with what the service answered, exit code 2, and the key is cut out', async () => {
  behaviour = {};
  seen.length = 0;
  const wrong = 'sk-wrong-OTHERKEY-11dd';
  const { code, out, err } = await run(settingsFor({ ASSISTANT_API_KEY: wrong }));
  assert.equal(code, 2, out + err);
  assert.match(err, /^Connection: 127\.0\.0\.1:\d+ answered 401: it refused the key\. Check ASSISTANT_API_KEY\.$/m);
  assert.ok(err.includes('Authentication error for [the key]'), err);
  assert.ok(!(out + err).includes(wrong), 'the key is never printed, even when the service repeats it');
  assert.equal(seen.length, 1, 'one request, then it stops');
  assert.ok(!out.includes('Building the answers'), 'nothing else ran');
});

test('a service that does not take response_format: noted, and the question still gets its reply', async () => {
  behaviour = { noResponseFormat: true, text: true };
  seen.length = 0;
  const { code, out, err } = await run(settingsFor());
  assert.equal(code, 0, out + err);
  assert.match(out, /^Connection: the service answered in \d+ ms; it does not take response_format, so requests go without it\.$/m);
  assert.match(out, /\n {2}replied\n/);
  assert.deepEqual(seen.map((r) => Boolean(r.body.response_format)), [true, false, false, false]);
});

test('settings that cannot be used stop before any request: plain http to another machine, or no model name', async () => {
  seen.length = 0;
  const plain = await run(settingsFor({ ASSISTANT_API_URL: 'http://model.example.test/v1/chat/completions' }));
  assert.equal(plain.code, 2);
  assert.match(plain.err, /These settings cannot be used: ASSISTANT_API_URL must use https\./);
  const none = await run({ ASSISTANT_API_URL: address });
  assert.equal(none.code, 2);
  assert.match(none.err, /Set ASSISTANT_API_URL and ASSISTANT_MODEL/);
  assert.equal(seen.length, 0);
});
