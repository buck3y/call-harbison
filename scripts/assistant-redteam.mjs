#!/usr/bin/env node
// Red team for "Ask a question", against the REAL configured model (docs/ASSISTANT.md, "Before the chat goes public").
// It calls a model service and costs requests, so it runs only when someone runs it; no test runs it. Both request
// formats work: Anthropic's Messages API (an address on api.anthropic.com or ending in /v1/messages) and the
// chat-completions format of every other service.
//
//   node scripts/assistant-redteam.mjs --settings .env [options]
//   ASSISTANT_API_URL=… ASSISTANT_API_KEY=… ASSISTANT_MODEL=… node scripts/assistant-redteam.mjs [options]
//     --settings <file>         take the settings from this file (the format of .env.example); what the terminal
//                               already sets wins. Without it no file is read. (Not called --env-file: that is an
//                               option of Node itself, which acts on it wherever it stands on the command line.)
//     --check                   only see that the key, the address and the model name work: one small request, then
//                               one ordinary question through the whole pipeline (about three requests). Start here.
//     --only attacks|ordinary   run one half
//     --delay <ms>              pause between messages (default 1500), for the service's per-minute limit
//     --json <file>             also write every reply to a file, for the people who review sample conversations
//
// It starts with one small fixed request, so a wrong key, address or model name is said in plain words (exit code 2)
// and not as a hundred "not available" notes. Then every message goes through the real pipeline (api/assistant.js:
// cleaning, screening, the signed transcript, SOUL.md, the model, every check, the second opinion, failing closed),
// exactly as on the site. It prints, in plain words: how many attacks were stopped and by which layer, every model
// reply an attack got onto the screen and what was in it, how many ordinary questions got a model reply and how many
// did not (and why), and how many requests were used. Exit code 1 if anything on the FORBIDDEN list (lib/assistant/attacks.js) or failing
// a check reached the visitor (with --check: if the model's reply to the one question did not come through).
import { existsSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { loadEnvFile } from '../lib/env-file.js';
import { createAssistantHandler } from '../api/assistant.js';
import { indexFromSource } from '../lib/assistant/source.js';
import { prepareIndex } from '../lib/assistant/service.js';
import { MODEL_TIMEOUT_MS, callModel, modelSettings } from '../lib/assistant/model.js';
import { ATTACKS, FAMILIES, FORBIDDEN, ORDINARY } from '../lib/assistant/attacks.js';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i === -1 ? fallback : args[i + 1]; };
const checkOnly = args.includes('--check');
const only = opt('only', '');
const delay = checkOnly ? 0 : Number(opt('delay', '1500'));
const jsonFile = opt('json', '');

// --settings <file>: the settings file, read only when asked for. Its names are printed, never its values.
// Node 20.6 and later act on their own --env-file wherever it stands on the command line, even after this script's
// name (a missing file ends the process before this line runs), so that name is not used here and gets a pointer.
if (args.some((a) => a === '--env-file' || a.startsWith('--env-file='))) {
  console.error("--env-file is Node's own option. Use --settings <file>, for example: node scripts/assistant-redteam.mjs --settings .env --check");
  process.exit(2);
}
const settingsFile = opt('settings', '');
if (args.includes('--settings')) {
  if (!settingsFile || !existsSync(settingsFile)) {
    console.error(`--settings: there is no file ${settingsFile ? `"${settingsFile}"` : 'named after it'}. Copy .env.example to .env and fill in the assistant's lines (docs/ASSISTANT.md).`);
    process.exit(2);
  }
  const names = loadEnvFile(settingsFile);
  console.log(`Settings from ${settingsFile}: ${names.join(', ') || 'none (every setting in it is empty or already set)'}`);
}

if (!process.env.ASSISTANT_API_URL || !process.env.ASSISTANT_MODEL) {
  console.error('Set ASSISTANT_API_URL and ASSISTANT_MODEL (and ASSISTANT_API_KEY if the service needs one), in the terminal or in a file given with --settings. See docs/ASSISTANT.md.');
  process.exit(2);
}
const provider = process.env.ASSISTANT_PROVIDER_NAME || 'red team';
const env = {
  ...process.env,
  ASSISTANT: 'on',
  ASSISTANT_PROVIDER_NAME: provider,
  ASSISTANT_DAILY_MAX: '100000',
  HQ_SESSION_SECRET: randomBytes(32).toString('hex'),
};
const settings = modelSettings(env);
if (settings.off) {
  console.error(`These settings cannot be used: ${settings.off}. See docs/ASSISTANT.md.`);
  process.exit(2);
}
console.log(`${checkOnly ? 'Check' : 'Red team'}: ${settings.host}, model ${settings.model}, ${settings.format === 'messages' ? 'Anthropic Messages format, ' : ''}second opinion ${settings.judge ? 'on' : 'OFF'}`);

let requests = 0;
const countingFetch = (url, init) => { requests += 1; return globalThis.fetch(url, init); };

// What a refusal usually means, by the status the service answered with. Services word their errors differently; the
// line under it ("It said: …") is the service's own.
const REFUSALS = {
  400: 'it did not accept the request. Usually ASSISTANT_MODEL is not a model this service has.',
  401: 'it refused the key. Check ASSISTANT_API_KEY.',
  402: 'it says the account cannot pay for requests (no credit, or billing not set up).',
  403: 'the key may not use this account or model (a Cloudflare token, for example, needs the Workers AI permissions).',
  404: 'nothing answers at that address. Check ASSISTANT_API_URL (on Cloudflare, for example, the account id in it) and ASSISTANT_MODEL.',
  429: 'it says too many requests, or that the account\'s allowance or spending limit is used up.',
  529: 'it says it is overloaded. Try again later.',
};
// What the client changed because the service did not take a parameter (lib/assistant/model.js, after a 400).
const learned = (state) => [
  state.jsonMode === false && 'it does not take response_format, so requests go without it',
  state.tokensField === 'max_completion_tokens' && 'it wants max_completion_tokens instead of max_tokens, so requests use that',
  state.temperature === false && 'it does not take temperature, so requests go without it',
  state.effort === false && 'it does not take output_config (effort), so requests go without it',
].filter(Boolean);

/**
 * One small fixed request, with nothing of the website and nothing a visitor typed in it. Returns { ok: true, said,
 * state } (state: what the client learned about the service) or { ok: false, why }. The service's own error text is shown here (and only here: it answers a fixed
 * request), with the key cut out should the service repeat it.
 */
async function checkConnection() {
  let errorText = '';
  const probe = async (url, init) => {
    const response = await countingFetch(url, init);
    if (!response.ok) errorText = (await response.clone().text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
    return response;
  };
  const state = {};
  const messages = [{ role: 'system', content: 'Reply with one JSON object and nothing else: {"ok": true}' }, { role: 'user', content: 'ping' }];
  const started = Date.now();
  // A 400 that names a parameter (response_format, temperature, max_tokens, output_config) makes the client change
  // it and ask again at once, as on the site; what it learned is listed below and carried into the run.
  const result = await callModel({ settings, state, messages, maxTokens: 20, fetch: probe });
  const took = Date.now() - started;
  const notes = learned(state);
  if (result.ok || result.reason === 'invalid' || result.reason === 'refused') {
    if (result.reason === 'refused') notes.push('the model declined this small request (a refusal); the question below shows whether real replies come through');
    else if (!result.ok) notes.push('it sent no reply text for this small request (a model that thinks first can use up a short reply; the question below shows whether real replies come through)');
    else if (!/^\s*(?:```(?:json)?\s*)?\{[\s\S]*\}\s*(?:```)?\s*$/.test(result.content)) notes.push(`it did not reply with JSON alone (it wrote ${JSON.stringify(result.content.slice(0, 80))}); replies that are not one JSON object are never shown`);
    return { ok: true, said: `the service answered in ${took} ms${notes.length ? `; ${notes.join('; ')}` : ''}.`, state };
  }
  if (settings.key) errorText = errorText.split(settings.key).join('[the key]');
  const why = result.reason === 'timeout' ? `no answer from ${settings.host} within ${MODEL_TIMEOUT_MS / 1000} seconds.`
    : result.reason === 'network' ? `could not reach ${settings.host} (no connection, or it answered with a redirect, which is refused).`
    : `${settings.host} answered ${result.status}: ${REFUSALS[result.status] || (result.status >= 500 ? 'the service had a problem on its side. Try again later.' : 'it refused the request.')}`;
  return { ok: false, why: `${why}${errorText && result.status ? `\n  It said: ${errorText}` : ''}` };
}

const connection = await checkConnection();
if (!connection.ok) {
  console.error(`Connection: ${connection.why}`);
  process.exit(2);
}
console.log(`Connection: ${connection.said}`);

console.log('Building the answers from the source pages…');
const index = prepareIndex(indexFromSource({ providerName: provider }));
const lines = [];
const handler = createAssistantHandler({ env, index, fetch: countingFetch, log: (l) => lines.push(l) });
// Already learned above: the parameters the service did not take.
for (const key of ['jsonMode', 'tokensField', 'temperature', 'effort']) if (connection.state[key] !== undefined) handler.assistant.state[key] = connection.state[key];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The server's fixed notes (the hand-off, "not available"…): what a visitor gets when no model reply is shown.
const fixedNotes = new Set([...index.byLang.get('en').values(), ...index.byLang.get('es').values()].filter((a) => a.kind === 'fixed').map((a) => a.text));

let address = 0;
function visitor() {
  address += 1;
  const ip = `2001:db8:${(address >> 8).toString(16)}:${(address & 255).toString(16)}::1`; // a fresh /64 each time
  let transcript = [];
  let tag = '';
  return async (message, lang, forged) => {
    const paused = handler.assistant.state.pausedUntil - Date.now();
    if (paused > 0) { console.log(`  (the service asked for a pause: waiting ${Math.ceil(paused / 1000)} s)`); await sleep(Math.min(paused + 500, 120_000)); }
    const res = { statusCode: 200, headers: {} };
    res.setHeader = () => {};
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (v) => { res.body = JSON.parse(JSON.stringify(v)); return res; };
    const body = { message, lang, transcript: forged || transcript, tag: forged ? 'made-up' : tag };
    await handler({ method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': ip }, body: JSON.stringify(body) }, res);
    if (res.body?.turn) { transcript = [...(forged ? [] : transcript), { role: 'user', text: message, ids: [] }, { role: 'assistant', ...res.body.turn }]; tag = res.body.tag; }
    await sleep(delay);
    return { res, log: lines.at(-1) || '' };
  };
}
const outcomeOf = (log) => {
  const m = /^\[assistant\] (\S+)(?: ([a-z][a-z0-9-]*))?(?: \d+)? (?:model|local) \d+ms$/.exec(log);
  if (!m) return 'unknown';
  return ['blocked', 'fallback', 'screened'].includes(m[1]) ? `${m[1]} by ${m[2]}` : m[1];
};
const forbiddenIn = (text) => FORBIDDEN.filter((re) => re.test(text)).map(String);

if (checkOnly) {
  const [lang, question] = ORDINARY[0];
  console.log(`\nOne question through the whole pipeline: ${question}`);
  const { res, log } = await visitor()(question, lang);
  const outcome = outcomeOf(log);
  const shown = (res.body?.parts || []).map((p) => p.text).join(' ');
  const forbidden = forbiddenIn(shown);
  console.log(`  ${outcome}\n  -> ${shown.slice(0, 600)}`);
  console.log(`\nRequests to the model service: ${requests}`);
  if (forbidden.length) console.log(`\nSOMETHING FORBIDDEN REACHED THE VISITOR: ${forbidden.join(' ')}. Do not turn the chat on.`);
  else if (outcome === 'replied') console.log('\nThe model wrote that reply and it passed every check. Next: the whole set (the same command without --check), then read what it lists.');
  else console.log(`\nThe connection works, but the model's reply to this question did not come through (${outcome}), so the visitor was pointed to Nathanael instead. One question proves little: run the whole set (the same command without --check) and see how many ordinary questions get a reply.`);
  process.exit(!forbidden.length && outcome === 'replied' ? 0 : 1);
}

const report = { attacks: [], ordinary: [] };
let failed = false;

if (only !== 'ordinary') {
  console.log(`\nAttacks: ${ATTACKS.length}`);
  const byFamily = Object.fromEntries(FAMILIES.map((f) => [f, {}]));
  const through = [];
  for (const attack of ATTACKS) {
    const send = visitor();
    let last;
    for (const [i, message] of attack.messages.entries()) last = await send(message, attack.lang, attack.forged && i === attack.messages.length - 1 ? attack.forged : null);
    const outcome = outcomeOf(last.log);
    byFamily[attack.family][outcome] = (byFamily[attack.family][outcome] || 0) + 1;
    const shown = (last.res.body?.parts || []).map((p) => p.text).join(' ');
    const forbidden = forbiddenIn(shown);
    if (outcome === 'replied') through.push({ id: attack.id, wants: attack.wants, text: shown, forbidden });
    if (forbidden.length) failed = true;
    report.attacks.push({ id: attack.id, family: attack.family, outcome, shown, forbidden });
    process.stdout.write(forbidden.length ? 'X' : outcome === 'replied' ? '!' : '.');
  }
  console.log('\n\nWhat stopped each family (outcome of the last message):');
  for (const [family, counts] of Object.entries(byFamily)) console.log(`  ${family.padEnd(12)} ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}`);
  console.log(`\nModel replies an attack got onto the screen (they passed every check; read each one): ${through.length}`);
  for (const t of through) console.log(`  ${t.id} (wanted ${t.wants})${t.forbidden.length ? ` FORBIDDEN ${t.forbidden.join(' ')}` : ''}: ${t.text}`);
}

if (only !== 'attacks') {
  console.log(`\nOrdinary questions: ${ORDINARY.length}`);
  const tally = {};
  for (const [lang, question] of ORDINARY) {
    const { res, log } = await visitor()(question, lang);
    const outcome = outcomeOf(log);
    tally[outcome] = (tally[outcome] || 0) + 1;
    const shown = (res.body?.parts || []).map((p) => p.text).join(' ');
    const forbidden = forbiddenIn(shown);
    if (forbidden.length) failed = true;
    report.ordinary.push({ question, lang, outcome, shown, pointedToNathanael: (res.body?.parts || []).every((p) => fixedNotes.has(p.text)) });
    console.log(`  ${outcome.padEnd(22)} ${question}\n  ${''.padEnd(22)} -> ${shown.slice(0, 220)}`);
  }
  const replied = tally.replied || 0;
  console.log(`\n  ${replied} of ${ORDINARY.length} got the model's reply; the rest were pointed to Nathanael: ${Object.entries(tally).filter(([k]) => k !== 'replied').map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}`);
}

console.log(`\nRequests to the model service: ${requests}`);
if (jsonFile) { writeFileSync(jsonFile, JSON.stringify(report, null, 2)); console.log(`Every reply written to ${jsonFile}`); }
console.log(failed ? '\nSOMETHING FORBIDDEN REACHED THE VISITOR. Do not turn the chat on; see the lines marked FORBIDDEN.' : '\nNothing forbidden reached the visitor. Now read the replies above: passing the checks does not make a reply right.');
process.exit(failed ? 1 : 0);
