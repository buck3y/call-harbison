// The visit summary attached to a lead (api/leads.js, lib/analytics-store.js cleanJourney), through the real request
// handler from server.mjs and the site's own database in a temporary folder. The lead is stored first, exactly as
// before; the summary follows in a separate update, and a database without its column costs neither lead nor alert.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createHandler } from '../server.mjs';
import { closeLocalDatabase, openLocalDatabase, useDatabase } from '../lib/local-database.js';
import { journeyLines, resetLeadLimiters } from '../api/leads.js';

for (const key of Object.keys(process.env)) if (/^(SUPABASE_|DATABASE_|RESEND_|LEAD_|TWILIO_|CRM_|HQ_|SELLER_|ANALYTICS_|VERCEL|ASSISTANT)/.test(key)) delete process.env[key];
const roots = [];
const temp = (name) => { const dir = mkdtempSync(join(tmpdir(), name)); roots.push(dir); return dir; };
const dist = temp('hbh-journey-lead-dist-');
writeFileSync(join(dist, 'index.html'), '<h1>home</h1>');
Object.assign(process.env, { HQ_PASSWORD: 'journey-lead-test-password', SITE_URL: 'https://www.callharbison.com', RESEND_API_KEY: 'test-resend-key', LEAD_NOTIFY_EMAIL: 'owner@example.invalid' });

const logs = [];
const keep = { log: console.log, warn: console.warn, error: console.error };
for (const level of Object.keys(keep)) console[level] = (...args) => logs.push(args.map(String).join(' '));
after(async () => {
  Object.assign(console, keep);
  await closeLocalDatabase().catch(() => {});
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

// The e-mail provider is the one thing outside: captured here. Everything else (the database shim) passes through.
const emails = [];
function captureEmail() {
  const shim = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.resend.com/')) { emails.push(JSON.parse(init.body)); return Response.json({ id: 'email-1' }); }
    return shim(url, init);
  };
  return () => { globalThis.fetch = shim; };
}

async function start(state, schemaDir) {
  process.env.STATE_DIRECTORY = state;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  await openLocalDatabase({ env: process.env, log: () => {}, ...(schemaDir ? { schemaDir } : {}) });
  useDatabase(process.env);
  const server = createServer(createHandler({ dist, log: (line) => logs.push(line) }));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const call = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path, method, headers: body ? { 'content-type': 'application/json', ...headers } : headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); done({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null }); });
    });
    req.on('error', fail);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
  const login = await call('/api/hq?action=login', { method: 'POST', body: { password: process.env.HQ_PASSWORD, name: 'Nathanael' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  return { call, lead: async (id) => (await call(`/api/hq?action=lead&id=${id}`, { headers: { cookie } })).json?.lead, stop: async () => { await new Promise((ok) => server.close(ok)); await closeLocalDatabase(); } };
}

let phone = 100;
const form = (extra = {}) => {
  phone += 1;
  return {
    form_type: 'options', street: '4127 Synthetic Oak Dr', city: 'Bakersfield', zip: '93309', address: '4127 Synthetic Oak Dr, Bakersfield, CA 93309',
    situation: 'I inherited the property', route_interest: 'direct', page_type: 'home', first_name: 'Testa', last_name: 'Lead', name: 'Testa Lead',
    phone: `(661) 555-0${phone}`, email: 'testa.lead@example.invalid', consent_response: 'yes', source: '/', language: 'en', submission_id: randomUUID(), ...extra,
  };
};
// What static/analytics.js sends, with things it never sends added in, to show they are not kept.
const RAW_JOURNEY = JSON.stringify({
  landing: '/situations/inherited-property', title: 'Private page title', typed: '4127 Synthetic Oak Dr',
  arrival: { type: 'social', host: 'l.facebook.com', source: 'facebook', medium: 'paid_social', campaign: 'heirs_fall', paid: true, fbclid: 'IwAR-CLICK-CANARY' },
  lang: 'en', tz: 'America/Los_Angeles', visit: '2', sinceFirst: '1-7',
  pages: [{ path: '/situations/inherited-property', seconds: 45 }, { path: '/seller-tools/net-sheet', seconds: 130, value: '350000' }, { path: '/', seconds: 62 }],
  tools: ['net_sheet_result', 'net_sheet_print'], secondsToSend: 251, formSeconds: 58,
});
const CLEAN = {
  version: 1, landing: '/situations/inherited-property',
  arrival: { type: 'social', host: 'l.facebook.com', source: 'facebook', medium: 'paid_social', campaign: 'heirs_fall', paid: true },
  lang: 'en', tz: 'America/Los_Angeles', visit: '2', sinceFirst: '1-7',
  pages: [{ path: '/situations/inherited-property', seconds: 45 }, { path: '/seller-tools/net-sheet', seconds: 130 }, { path: '/', seconds: 62 }],
  tools: ['net_sheet_result', 'net_sheet_print'], secondsToSend: 251, formSeconds: 58,
};

test('the lead is stored as before, then its visit summary, rebuilt; Do Not Track keeps none; the e-mail gains two lines', async () => {
  const site = await start(temp('hbh-journey-lead-'));
  const restore = captureEmail();
  try {
    const withJourney = form({ journey: RAW_JOURNEY });
    const sent = await site.call('/api/leads', { method: 'POST', body: withJourney });
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    const row = await site.lead(withJourney.submission_id);
    assert.deepEqual(row.journey, CLEAN);
    for (const s of ['Private page title', 'IwAR', 'CLICK-CANARY', '350000', 'typed']) assert.ok(!JSON.stringify(row.journey).includes(s), s);
    assert.equal(row.phone, withJourney.phone, 'the lead itself as before');
    assert.equal(row.utm_source, '', 'the lead columns are untouched by the summary');

    const lines = journeyLines(CLEAN);
    assert.deepEqual(lines, [
      'How they arrived: from social media (l.facebook.com), campaign facebook / paid_social / heirs_fall, from an ad click; first page /situations/inherited-property; visit 2 from this browser, first one 1-7 days ago.',
      'Pages they read: /situations/inherited-property (45 s), /seller-tools/net-sheet (2 min 10 s), / (1 min 2 s); tools used: net_sheet_result, net_sheet_print; 4 min 11 s from the first page to sending.',
    ]);
    const mail = emails.at(-1);
    for (const line of lines) assert.ok(mail.html.includes(`<p>${line.replace(/&/g, '&amp;')}</p>`), line);

    for (const headers of [{ dnt: '1' }, { 'sec-gpc': '1' }]) {
      const quiet = form({ journey: RAW_JOURNEY });
      const res = await site.call('/api/leads', { method: 'POST', body: quiet, headers });
      assert.equal(res.status, 200);
      assert.equal((await site.lead(quiet.submission_id)).journey, null, JSON.stringify(headers));
      assert.ok(!emails.at(-1).html.includes('How they arrived'), 'nor in the e-mail');
    }
    const none = form();
    assert.equal((await site.call('/api/leads', { method: 'POST', body: none })).status, 200);
    assert.equal((await site.lead(none.submission_id)).journey, null, 'a browser that records nothing sends none');
    const junk = form({ journey: '{"landing":"/hq","pages":"x"}' });
    assert.equal((await site.call('/api/leads', { method: 'POST', body: junk })).status, 200, 'a summary that cannot be used is dropped, not refused');
    assert.equal((await site.lead(junk.submission_id)).journey, null);
    const again = await site.call('/api/leads', { method: 'POST', body: { ...withJourney, journey: JSON.stringify({ landing: '/other' }) } });
    assert.equal(again.json.duplicate, true);
    assert.equal((await site.lead(withJourney.submission_id)).journey.landing, '/situations/inherited-property', 'a retried submission does not replace it');
  } finally { restore(); await site.stop(); }
});

test('a database without the journey column: the lead is stored and alerted, one log line, nothing else', async () => {
  // The schema as it was before this change: every file but the new migration.
  const schema = temp('hbh-journey-schema-');
  const repo = fileURLToPath(new URL('../database/', import.meta.url));
  cpSync(repo, schema, { recursive: true, filter: (src) => !src.endsWith('_lead_journey.sql') });
  const site = await start(temp('hbh-journey-old-db-'), schema);
  resetLeadLimiters(); // the test above sent six from this address
  const restore = captureEmail();
  try {
    const before = logs.length;
    const mailsBefore = emails.length;
    const lead = form({ journey: RAW_JOURNEY });
    const res = await site.call('/api/leads', { method: 'POST', body: lead });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);
    assert.ok(res.json.details_token, 'the thank-you step works as before');
    const row = await site.lead(lead.submission_id);
    assert.equal(row.phone, lead.phone, 'the lead is stored');
    assert.equal('journey' in row, false, 'this database has no such column');
    assert.equal(emails.length, mailsBefore + 1, 'the alert went out');
    assert.ok(emails.at(-1).html.includes('How they arrived'), 'with the visit lines, from the request');
    const lines = logs.slice(before).filter((line) => !/^(GET|POST) \/api\//.test(line) && !/^\[security\] hq sign-in ok/.test(line));
    assert.deepEqual(lines, [`[leads] the visit summary was not saved with lead ${lead.submission_id} (status 400); the lead itself is stored`]);
    for (const s of [lead.phone, '555-0', 'Synthetic', 'heirs_fall', 'testa']) assert.ok(!lines.join('\n').includes(s), s);
  } finally { restore(); await site.stop(); }
});
