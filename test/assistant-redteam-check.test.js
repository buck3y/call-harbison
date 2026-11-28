// `node scripts/assistant-redteam.mjs --check`, run the way the owner runs it after putting a key in, against a
// stand-in service on this machine that speaks both request formats (no real model is ever called here): the
// chat-completions format at /client/v4/…/chat/completions and Anthropic's Messages format at /v1/messages. A working
// key gives a model reply through the whole pipeline; a refused key, a wrong address or unusable settings are said in
// plain words with exit code 2; a parameter the service does not take is noted; and the key is never printed, even
// when the service repeats it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JUDGE_RULES } from '../lib/assistant/prompt.js';
import { ORDINARY } from '../lib/assistant/attacks.js';

const SCRIPT = fileURLToPath(new URL('../scripts/assistant-redteam.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEY = 'sk-standin-CHECKKEY-55cc';
const PING = 'Reply with one JSON object and nothing else: {"ok": true}';

// What the stand-in does: { text: true } sends a chat-completions reply as text (most services), otherwise as the
// object itself (Cloudflare Workers AI in JSON mode); { noResponseFormat, noTemperature, completionTokens } answer 400
// naming that parameter; { noEffort } answers 400 to a Messages request with output_config.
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
    const messagesFormat = req.url.endsWith('/v1/messages');
    const token = messagesFormat ? String(req.headers['x-api-key'] || '') : String(req.headers.authorization || '').replace(/^Bearer /, '');
    seen.push({ path: req.url, token, body, headers: req.headers });
    const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const refuse = (message) => send(400, messagesFormat ? { type: 'error', error: { type: 'invalid_request_error', message } } : { success: false, errors: [{ code: 5006, message }] });
    if (token !== KEY) return send(401, messagesFormat ? { type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${token}` } } : { success: false, errors: [{ code: 10000, message: `Authentication error for ${token}` }] });
    if (messagesFormat && behaviour.noEffort && body.output_config) return refuse('output_config.effort: Extra inputs are not permitted');
    if (!messagesFormat && behaviour.noResponseFormat && body.response_format) return refuse('response_format is not supported');
    if (!messagesFormat && behaviour.completionTokens && 'max_tokens' in body) return refuse("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.");
    if (!messagesFormat && behaviour.noTemperature && 'temperature' in body) return refuse("Unsupported value: 'temperature' does not support 0 with this model.");
    const system = messagesFormat ? body.system : body.messages[0].content;
    const value = system === PING ? { ok: true } : system === JUDGE_RULES ? { supported: true, problems: [] } : draftFrom(system);
    if (messagesFormat) return send(200, { id: 'msg_standin', type: 'message', role: 'assistant', content: [{ type: 'text', text: JSON.stringify(value) }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    return send(200, { choices: [{ message: { role: 'assistant', content: behaviour.text ? JSON.stringify(value) : value } }] });
  });
});
let address = '';
let claude = '';
before(async () => {
  await new Promise((ok) => service.listen(0, '127.0.0.1', ok));
  address = `http://127.0.0.1:${service.address().port}/client/v4/accounts/0123abcd/ai/v1/chat/completions`;
  claude = `http://127.0.0.1:${service.address().port}/v1/messages`;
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
const claudeSettings = (extra = {}) => settingsFor({ ASSISTANT_API_URL: claude, ASSISTANT_MODEL: 'claude-haiku-5-5', ASSISTANT_PROVIDER_NAME: 'Anthropic', ...extra });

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

test('Claude (Anthropic\'s Messages format): the same check, with the key as x-api-key and SOUL.md as "system"', async () => {
  behaviour = {};
  seen.length = 0;
  const { code, out, err } = await run(claudeSettings());
  assert.equal(code, 0, out + err);
  assert.match(out, /^Check: 127\.0\.0\.1:\d+, model claude-haiku-5-5, Anthropic Messages format, second opinion on$/m);
  assert.match(out, /^Connection: the service answered in \d+ ms\.$/m);
  assert.match(out, /\n {2}replied\n {2}-> \S/);
  assert.match(out, /^Requests to the model service: 3$/m);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[0].body, { model: 'claude-haiku-5-5', max_tokens: 20 + 1024, system: PING, messages: [{ role: 'user', content: 'ping' }], output_config: { effort: 'low' } });
  for (const r of seen) {
    assert.equal(r.path, '/v1/messages');
    assert.equal(r.headers['x-api-key'], KEY);
    assert.equal(r.headers['anthropic-version'], '2026-10-21');
    assert.equal(r.headers.authorization, undefined);
    for (const never of ['temperature', 'top_p', 'top_k', 'response_format', 'thinking']) assert.ok(!(never in r.body), never);
  }
  assert.match(seen[1].body.system, /^# Who you are\n/);
  assert.equal(seen[2].body.system, JUDGE_RULES);
  assert.ok(!(out + err).includes(KEY), 'the key is never printed');
});

test('a refused key: said in plain words with what the service answered, exit code 2, and the key is cut out', async () => {
  for (const [settings, said] of [[settingsFor, 'Authentication error for [the key]'], [claudeSettings, 'invalid x-api-key [the key]']]) {
    behaviour = {};
    seen.length = 0;
    const wrong = 'sk-wrong-OTHERKEY-11dd';
    const { code, out, err } = await run(settings({ ASSISTANT_API_KEY: wrong }));
    assert.equal(code, 2, out + err);
    assert.match(err, /^Connection: 127\.0\.0\.1:\d+ answered 401: it refused the key\. Check ASSISTANT_API_KEY\.$/m);
    assert.ok(err.includes(said), err);
    assert.ok(!(out + err).includes(wrong), 'the key is never printed, even when the service repeats it');
    assert.equal(seen.length, 1, 'one request, then it stops');
    assert.ok(!out.includes('Building the answers'), 'nothing else ran');
  }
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

test('a service that wants max_completion_tokens and no temperature, or a model without effort: each change is said, and the question gets its reply', async () => {
  behaviour = { completionTokens: true, noTemperature: true, text: true };
  seen.length = 0;
  const cc = await run(settingsFor());
  assert.equal(cc.code, 0, cc.out + cc.err);
  assert.match(cc.out, /^Connection: the service answered in \d+ ms; it wants max_completion_tokens instead of max_tokens, so requests use that; it does not take temperature, so requests go without it\.$/m);
  assert.match(cc.out, /\n {2}replied\n/);
  assert.equal(seen.length, 5, 'two refusals answered at once, then the reply, the draft and the second opinion');
  assert.ok(seen.slice(2).every((r) => r.body.max_completion_tokens && !('max_tokens' in r.body) && !('temperature' in r.body) && r.body.response_format));
  behaviour = { noEffort: true };
  seen.length = 0;
  const msg = await run(claudeSettings());
  assert.equal(msg.code, 0, msg.out + msg.err);
  assert.match(msg.out, /^Connection: the service answered in \d+ ms; it does not take output_config \(effort\), so requests go without it\.$/m);
  assert.match(msg.out, /\n {2}replied\n/);
  assert.deepEqual(seen.map((r) => 'output_config' in r.body), [true, false, false, false]);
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

test('--settings: the settings come from the file the owner filled in; its names are printed, never the key; no file is read without it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'redteam-env-'));
  try {
    const file = join(dir, '.env');
    writeFileSync(file, [
      '# as in .env.example',
      'ASSISTANT_PROVIDER_NAME=Stand-in Co',
      `ASSISTANT_API_URL=${address}`,
      `ASSISTANT_API_KEY=${KEY}`,
      'ASSISTANT_MODEL=@cf/stand-in/model-1',
      'HQ_PASSWORD=',
    ].join('\n'));
    behaviour = {};
    seen.length = 0;
    const { code, out, err } = await run({}, ['--settings', file, '--check']);
    assert.equal(code, 0, out + err);
    assert.ok(out.includes(`Settings from ${file}: ASSISTANT_PROVIDER_NAME, ASSISTANT_API_URL, ASSISTANT_API_KEY, ASSISTANT_MODEL`), out);
    assert.match(out, /\n {2}replied\n/);
    assert.ok(seen.length === 3 && seen.every((r) => r.token === KEY), 'the key in the file was used');
    assert.ok(!(out + err).includes(KEY), 'and never printed');
    // What the terminal sets wins over the file.
    seen.length = 0;
    const wrong = await run({ ASSISTANT_API_KEY: 'sk-terminal-WINS-9' }, ['--settings', file, '--check']);
    assert.equal(wrong.code, 2);
    assert.ok(seen.length === 1 && seen[0].token === 'sk-terminal-WINS-9');
    // A file that is not there is said, and nothing runs.
    seen.length = 0;
    const missing = await run({}, ['--settings', join(dir, 'nowhere.env'), '--check']);
    assert.equal(missing.code, 2, missing.out + missing.err);
    assert.match(missing.err, /--settings: there is no file/);
    assert.equal(seen.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Node 20.6 and later look for their own --env-file anywhere on the command line, even after the script's name: a
// missing file ends the process with Node's message (exit code 9) before the script runs, and an existing one is not
// handed to the script's environment. So the script's option has another name, and --env-file gets a pointer to it.
test('--env-file is Node\'s own option: the script reads nothing for it and says to use --settings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'redteam-env-'));
  try {
    const file = join(dir, '.env');
    writeFileSync(file, `ASSISTANT_PROVIDER_NAME=Stand-in Co\nASSISTANT_API_URL=${address}\nASSISTANT_API_KEY=${KEY}\nASSISTANT_MODEL=@cf/stand-in/model-1\n`);
    for (const args of [['--env-file', file, '--check'], [`--env-file=${file}`, '--check']]) {
      seen.length = 0;
      const { code, out, err } = await run({}, args);
      assert.equal(code, 2, out + err);
      assert.match(err, /--env-file is Node's own option\. Use --settings <file>/);
      assert.equal(seen.length, 0, 'nothing was sent');
      assert.ok(!(out + err).includes(KEY));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
