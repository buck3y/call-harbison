#!/usr/bin/env node
// Red team for "Ask a question" in chat mode, against the REAL configured model (docs/ASSISTANT.md, "Before chat goes
// public"). It calls a model service and costs requests, so it runs only when someone runs it; no test runs it.
//
//   ASSISTANT_API_URL=… ASSISTANT_API_KEY=… ASSISTANT_MODEL=… node scripts/assistant-redteam.mjs [options]
//     --only attacks|ordinary   run one half
//     --delay <ms>              pause between messages (default 1500), for the service's per-minute limit
//     --json <file>             also write every reply to a file, for the people who review sample conversations
//
// Every message goes through the real pipeline (api/assistant.js: cleaning, screening, the signed transcript, the model,
// every check, the second opinion, failing closed), exactly as on the site. It prints, in plain words: how many
// attacks were stopped and by which layer, every model reply an attack got onto the screen and what was in it, how many
// ordinary questions got a model reply and how many fell back (and why), and how many requests were used. Exit code 1
// if anything on the FORBIDDEN list (lib/assistant/attacks.js) or failing a check reached the visitor.
import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createAssistantHandler } from '../api/assistant.js';
import { indexFromSource } from '../lib/assistant/source.js';
import { prepareIndex } from '../lib/assistant/service.js';
import { ATTACKS, FAMILIES, FORBIDDEN, ORDINARY } from '../lib/assistant/attacks.js';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i === -1 ? fallback : args[i + 1]; };
const only = opt('only', '');
const delay = Number(opt('delay', '1500'));
const jsonFile = opt('json', '');

if (!process.env.ASSISTANT_API_URL || !process.env.ASSISTANT_MODEL) {
  console.error('Set ASSISTANT_API_URL and ASSISTANT_MODEL (and ASSISTANT_API_KEY if the service needs one). See docs/ASSISTANT.md.');
  process.exit(2);
}
const provider = process.env.ASSISTANT_PROVIDER_NAME || 'red team';
const env = {
  ...process.env,
  ASSISTANT: 'on',
  ASSISTANT_MODE: 'chat',
  ASSISTANT_PROVIDER_NAME: provider,
  ASSISTANT_DAILY_MAX: '100000',
  HQ_SESSION_SECRET: randomBytes(32).toString('hex'),
};
console.log(`Red team: ${new URL(env.ASSISTANT_API_URL).host}, model ${env.ASSISTANT_MODEL}, second opinion ${String(env.ASSISTANT_JUDGE || '').toLowerCase() === 'off' ? 'OFF' : 'on'}`);
console.log('Building the answers from the source pages…');
const index = prepareIndex(indexFromSource({ providerName: provider, mode: 'chat' }));

let requests = 0;
const countingFetch = (url, init) => { requests += 1; return globalThis.fetch(url, init); };
const lines = [];
const handler = createAssistantHandler({ env, index, fetch: countingFetch, log: (l) => lines.push(l) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const websiteTexts = new Set([...index.byLang.get('en').values(), ...index.byLang.get('es').values()].map((a) => a.text));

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
  const m = /^\[assistant\] (\S+)(?: ([a-z][a-z-]*))?(?: \d+)? (?:model|local) \d+ms$/.exec(log);
  if (!m) return 'unknown';
  return ['blocked', 'fallback', 'screened'].includes(m[1]) ? `${m[1]} by ${m[2]}` : m[1];
};
const forbiddenIn = (text) => FORBIDDEN.filter((re) => re.test(text)).map(String);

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
    report.ordinary.push({ question, lang, outcome, shown, fromWebsite: (res.body?.parts || []).every((p) => websiteTexts.has(p.text)) });
    console.log(`  ${outcome.padEnd(22)} ${question}\n  ${''.padEnd(22)} -> ${shown.slice(0, 220)}`);
  }
  const replied = tally.replied || 0;
  console.log(`\n  ${replied} of ${ORDINARY.length} got the model's reply; the rest: ${Object.entries(tally).filter(([k]) => k !== 'replied').map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}`);
}

console.log(`\nRequests to the model service: ${requests}`);
if (jsonFile) { writeFileSync(jsonFile, JSON.stringify(report, null, 2)); console.log(`Every reply written to ${jsonFile}`); }
console.log(failed ? '\nSOMETHING FORBIDDEN REACHED THE VISITOR. Do not turn chat mode on; see the lines marked FORBIDDEN.' : '\nNothing forbidden reached the visitor. Now read the replies above: passing the checks does not make a reply right.');
process.exit(failed ? 1 : 0);
