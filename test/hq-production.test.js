// HQ shows only what was recorded. Nothing the owner did not enter may appear in it: no seeded partner list, no
// sample leads reachable from a running server or the preview, no figure that reads as a result while the database
// is empty, and no test-only switch honoured by a real server. The API parts run through the real request handler
// from server.mjs on the site's own database in a temporary folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as serverModule from '../server.mjs';
import { closeLocalDatabase, openLocalDatabase, prepareSchema, useDatabase } from '../lib/local-database.js';
import { createTestDatabase } from '../dev/test-database.mjs';
import { hqSetupProblem, resetHqLimits } from '../api/hq.js';

const { createHandler } = serverModule;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const source = (file) => readFileSync(join(ROOT, file), 'utf8');
const UNSEED = '20261128120000_unseed_partners.sql';
const SEEDED = ['aroundtheclock', 'besp', 'botti', 'cem', 'kernfiduciary', 'rosewood'];

for (const key of Object.keys(process.env)) if (/^(SUPABASE_|DATABASE_|RESEND_|LEAD_|TWILIO_|CRM_|HQ_|SELLER_|ANALYTICS_|VERCEL|ASSISTANT|MCP_)/.test(key)) delete process.env[key];
const roots = [];
const temp = (name) => { const dir = mkdtempSync(join(tmpdir(), name)); roots.push(dir); return dir; };
const logs = [];
const keep = { log: console.log, warn: console.warn, error: console.error };
for (const level of Object.keys(keep)) console[level] = (...args) => logs.push(args.map(String).join(' '));
after(async () => {
  Object.assign(console, keep);
  await closeLocalDatabase().catch(() => {});
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

// ---------- The partner list ----------

test('a new database has no partner in it: the list starts empty and the owner adds his own', async () => {
  const db = await createTestDatabase();
  assert.equal((await db.query('select count(*)::int as n from public.partners')).rows[0].n, 0);
  assert.deepEqual((await db.query('select * from public.v_partner_results')).rows, []);
  await db.close();
});

test('a database made before: the six seeded rows go only if nobody touched or used them', async () => {
  const db = await createTestDatabase({ excludeMigrations: [UNSEED] });
  const slugs = async () => (await db.query('select slug from public.partners order by slug')).rows.map((r) => r.slug);
  assert.deepEqual(await slugs(), SEEDED, 'the first schema file seeds six named businesses');
  // What the owner did: made one active, wrote a contact on another, renamed a third, and a lead came through a fourth.
  await db.query("update public.partners set status = 'active' where slug = 'rosewood'");
  await db.query("update public.partners set contact_name = 'A. Person' where slug = 'botti'");
  await db.query("update public.partners set name = 'Complete Estate Management of Kern' where slug = 'cem'");
  await db.query("insert into public.leads (name, phone, address, ref_partner) values ('Referred Person', '', '', 'kernfiduciary')");
  // And one of his own.
  await db.query("insert into public.partners (slug, name, category) values ('own-partner', 'His own entry', 'other')");
  const { applied } = await prepareSchema(db);
  assert.deepEqual(applied, [UNSEED]);
  assert.deepEqual(await slugs(), ['botti', 'cem', 'kernfiduciary', 'own-partner', 'rosewood'], 'untouched and unused: aroundtheclock and besp, and only those, are gone');
  // Applied once: a row with a seeded slug that the owner adds later is his, and stays.
  await db.query("insert into public.partners (slug, name, category) values ('besp', 'Bakersfield Estate Sale Professionals', 'estate_sale')");
  assert.deepEqual((await prepareSchema(db)).applied, []);
  assert.ok((await slugs()).includes('besp'));
  await db.close();
});

// ---------- What the panel is told ----------

const dist = temp('hbh-hq-production-dist-');
writeFileSync(join(dist, 'index.html'), '<h1>home</h1>');
Object.assign(process.env, { HQ_PASSWORD: 'hq-production-test-password', SITE_URL: 'https://www.callharbison.com' });

async function start() {
  process.env.STATE_DIRECTORY = temp('hbh-hq-production-state-');
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  resetHqLimits();
  await openLocalDatabase({ env: process.env, log: () => {} });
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
  assert.equal(login.status, 200);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const hq = (action, { method = 'GET', params = '', body } = {}) => call(`/api/hq?action=${action}${params}`, { method, headers: { cookie, 'x-hq': '1' }, body });
  return { login, hq, stop: async () => { await new Promise((ok) => server.close(ok)); await closeLocalDatabase(); } };
}
const newLead = (extra = {}) => ({ name: 'Recorded Person', phone: '(661) 555-0177', channel: 'phone_call', status: 'new', consent_response: true, ...extra });

test('the Overview is told whether any lead exists, so an empty database is not shown as "everyone has had a first call"', async () => {
  const site = await start();
  try {
    const empty = (await site.hq('stats')).json;
    assert.equal(empty.ok, true);
    assert.equal(empty.hasLeads, false, 'a new database');
    assert.equal(empty.stats.uncontacted, 0);

    const made = await site.hq('lead', { method: 'POST', body: newLead() });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const id = made.json.lead.id;
    assert.equal((await site.hq('stats')).json.hasLeads, true, 'one lead');

    // Spam is not a lead, and neither is one in Trash.
    assert.equal((await site.hq('lead', { method: 'PATCH', params: `&id=${id}`, body: { status: 'spam' } })).status, 200);
    assert.equal((await site.hq('stats')).json.hasLeads, false, 'only spam');
    assert.equal((await site.hq('lead', { method: 'PATCH', params: `&id=${id}`, body: { status: 'new' } })).status, 200);
    assert.equal((await site.hq('stats')).json.hasLeads, true);
    assert.equal((await site.hq('lead', { method: 'DELETE', params: `&id=${id}` })).status, 200);
    assert.equal((await site.hq('stats')).json.hasLeads, false, 'only a lead in Trash');
  } finally { await site.stop(); }
});

test('the panel is told which brands this HQ holds: Call Harbison alone until the Standard bridge or a Standard lead exists', async () => {
  const site = await start();
  try {
    // Signing in and `me` say what the settings alone decide, and never wait for the database.
    assert.deepEqual(site.login.json, { ok: true, name: 'Nathanael', sellerOperationsEnabled: false, analytics: { call_harbison: 'local', harbison_standard: null } });
    assert.deepEqual((await site.hq('me')).json, { ok: true, name: 'Nathanael', sellerOperationsEnabled: false, analytics: { call_harbison: 'local', harbison_standard: null } });
    assert.deepEqual((await site.hq('panel')).json, { ok: true, brands: { call_harbison: true, harbison_standard: false } });
    // A Harbison Standard lead (entered by hand, imported, or sent over the bridge) makes it a shared desk.
    assert.equal((await site.hq('lead', { method: 'POST', body: newLead({ brand: 'harbison_standard' }) })).status, 201);
    assert.deepEqual((await site.hq('panel')).json.brands, { call_harbison: true, harbison_standard: true });
    // Like everything else in HQ, only for someone signed in.
    assert.equal((await site.hq('panel', { method: 'POST', body: {} })).status, 404);
  } finally { await site.stop(); }
  // So does the bridge being set up, before its first lead.
  process.env.CRM_INGEST_SECRET = 'test-secret-with-at-least-32-characters';
  const bridged = await start();
  try {
    assert.equal(bridged.login.json.analytics.harbison_standard, 'shared');
    assert.deepEqual((await bridged.hq('panel')).json.brands, { call_harbison: true, harbison_standard: true });
  } finally { delete process.env.CRM_INGEST_SECRET; await bridged.stop(); }
});

test('a partner link points at the public site, also when HQ has an address of its own', async () => {
  const site = await start();
  try {
    // With HQ_HOST set, the page's own address is HQ's, where every public page answers 404: the link a partner is
    // given must be built from the site's address, which the server knows.
    const reply = (await site.hq('partners')).json;
    assert.equal(reply.siteUrl, 'https://www.callharbison.com');
    assert.deepEqual(reply.partners, []);
  } finally { await site.stop(); }
  const app = source('static/hq/app.js');
  assert.match(app, /const baseUrl = r\.siteUrl \|\|/);
  assert.match(app, /\$\{baseUrl\}\/family\?ref=/);
});

// ---------- No sample data, no test switch, on a running server ----------

test('the server and the preview ignore the tests\' short-password switch and any hosted database, and say so', () => {
  assert.equal(typeof serverModule.dropIgnoredSettings, 'function');
  const env = { HQ_PASSWORD: 'demo', HQ_ALLOW_SHORT_PASSWORD: '1', SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'SECRET-KEY-9' };
  assert.equal(hqSetupProblem(env), null, 'the switch works where a test passes its own settings');
  const said = [];
  assert.deepEqual(serverModule.dropIgnoredSettings(env, (line) => said.push(line)), ['HQ_ALLOW_SHORT_PASSWORD', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']);
  assert.deepEqual(env, { HQ_PASSWORD: 'demo' });
  assert.match(hqSetupProblem(env), /HQ_PASSWORD is shorter than 12 characters/);
  assert.equal(said.length, 3);
  assert.match(said[0], /^\[setup\] HQ_ALLOW_SHORT_PASSWORD is a switch for the tests and is ignored/);
  assert.match(said[1], /^\[setup\] SUPABASE_URL is ignored: the leads are kept in this server's own database/);
  assert.ok(!said.join(' ').includes('demo') && !said.join(' ').includes('SECRET-KEY-9') && !said.join(' ').includes('db.invalid'), 'never a value');
  assert.deepEqual(serverModule.dropIgnoredSettings({ HQ_PASSWORD: 'a long enough password' }, (line) => said.push(line)), []);
  assert.equal(said.length, 3, 'nothing to say when none is set');
  // Both entry points call it before the database is chosen, so a SUPABASE_URL in the settings cannot send leads elsewhere.
  for (const file of ['server.mjs', 'dev.mjs']) {
    const text = source(file);
    const at = text.indexOf('dropIgnoredSettings(process.env');
    assert.ok(at > 0, `${file} calls it`);
    assert.ok(at < text.indexOf('databaseMode(process.env)'), `${file}: before the database is chosen`);
    assert.ok(at < text.lastIndexOf('noteHqSetup(process.env'), `${file}: before HQ's own check`);
  }
});

test('the sample leads are test fixtures: no server, preview, build, API, library or script can load them', () => {
  const files = ['server.mjs', 'dev.mjs', 'build.mjs', 'site.config.mjs',
    ...['api', 'lib', 'lib/assistant', 'lib/mcp', 'scripts', 'src', 'deploy'].flatMap((dir) => readdirSync(join(ROOT, dir)).filter((f) => /\.(m?js|sh|service)$/.test(f)).map((f) => `${dir}/${f}`))];
  assert.ok(files.length > 40, 'the list of files is not empty by accident');
  for (const file of files) {
    assert.doesNotMatch(source(file), /mock-supabase|operations-mock|test-database|installOperationsMock|installMockSupabase/, `${file} must not load test fixtures`);
    // lib/demo-leads.js is the one that may name them: it recognises such records so they can be removed from a real database.
    if (file !== 'lib/demo-leads.js') assert.doesNotMatch(source(file), /Sample Seller/, `${file} names no sample lead`);
  }
  // The preview has no sample-data mode any more: `--mock` gets one line saying so and the real database is used.
  const dev = source('dev.mjs');
  assert.match(dev, /process\.argv\.includes\('--mock'\)/);
  assert.match(dev, /The sample-data mode was removed/);
  assert.equal(source('package.json').includes('--mock'), false);
  // A doc may say the mode is gone; it may not tell anyone to run it or to sign in with the fixtures' password.
  for (const doc of ['README.md', 'CLAUDE.md', 'docs/VPS.md', 'docs/SELLER-OPERATIONS.md']) assert.doesNotMatch(source(doc), /run dev -- --mock|dev\.mjs --mock|password [`"']demo[`"']|login is [`"']?demo/i, `${doc} no longer describes a sample-data mode`);
});

test('the HQ page ships no sample content: no made-up record, no named business, no dead section', () => {
  const page = source('static/hq/index.html');
  for (const never of ['synthetic', 'SYNTHETIC', 'sample-1', 'Rosewood', 'rosewood', 'Jane Seller', 'Shared HQ']) assert.equal(page.includes(never), false, `"${never}" is not in the page`);
  // Seller operations is a draft behind a switch that is off: its tab is hidden until the server says it is on.
  assert.match(page, /<button role="tab" aria-selected="false" data-tab="operations" id="tab-operations" type="button" hidden>/);
  const app = source('static/hq/app.js');
  assert.match(app, /\$\('#tab-operations'\)\.hidden = !enabled;/);
  assert.doesNotMatch(app, /Demo St|Sample rows/);
});
