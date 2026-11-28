// One scripted visit, end to end: static/analytics.js runs in a fake browser whose requests go over HTTP to the real
// request handler from server.mjs, with the site's own database and statistics in a temporary folder. The visitor
// lands from a Facebook ad with campaign labels and a click id, reads two pages, uses the net sheet, starts the form,
// makes an error and sends it. Then the statistics show it per page, in the funnel, by source and landing page and in
// the returning buckets, and the stored lead carries the visit. The trimmed reply is printed for the report.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { createHandler } from '../server.mjs';
import { closeLocalDatabase, openLocalDatabase, useDatabase } from '../lib/local-database.js';
import { getAnalyticsStore } from '../lib/analytics-store.js';

for (const key of Object.keys(process.env)) if (/^(SUPABASE_|DATABASE_|RESEND_|LEAD_|TWILIO_|CRM_|HQ_|SELLER_|ANALYTICS_|VERCEL|ASSISTANT)/.test(key)) delete process.env[key];
const state = mkdtempSync(join(tmpdir(), 'hbh-visit-'));
const dist = mkdtempSync(join(tmpdir(), 'hbh-visit-dist-'));
for (const file of ['index.html', '404.html', 'situations/inherited-property.html', 'seller-tools/net-sheet.html']) {
  mkdirSync(join(dist, file, '..'), { recursive: true });
  writeFileSync(join(dist, file), `<h1>${file}</h1>`);
}
Object.assign(process.env, { HQ_PASSWORD: 'visit-test-password-long', STATE_DIRECTORY: state, SITE_URL: 'https://www.callharbison.com', ANALYTICS_STORE: 'local', ANALYTICS_DIR: join(state, 'analytics'), ANALYTICS_SECRET: 'visit-test-analytics-secret-0123456789' });
const tracker = readFileSync(new URL('../static/analytics.js', import.meta.url), 'utf8');
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const logs = [];
const keep = { log: console.log, warn: console.warn, error: console.error };
const report = [];
after(async () => {
  Object.assign(console, keep);
  try { getAnalyticsStore(process.env).close(); } catch {}
  await closeLocalDatabase().catch(() => {});
  rmSync(state, { recursive: true, force: true });
  rmSync(dist, { recursive: true, force: true });
  console.log(report.join('\n'));
});

test('a scripted visit: campaign landing, two pages, the net sheet, a form with an error, a lead with its journey', async () => {
  for (const level of Object.keys(keep)) console[level] = (...args) => logs.push(args.map(String).join(' '));
  await openLocalDatabase({ env: process.env, log: () => {} });
  useDatabase(process.env);
  const server = createServer(createHandler({ dist, log: (line) => logs.push(line) }));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const http = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((done, fail) => {
    const req = request(`${origin}${path}`, { method, headers: { 'user-agent': IPHONE, ...(body ? { 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin' } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch {} done({ status: res.statusCode, headers: res.headers, json }); });
    });
    req.on('error', fail);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });

  // The browser: one clock, one localStorage, one sessionStorage (one tab), a fresh page context per page.
  const clock = { t: Date.now() };
  class BrowserDate extends Date { constructor(...a) { super(...(a.length ? a : [clock.t])); } static now() { return clock.t; } }
  const storage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
  const localStorage = storage();
  const sessionStorage = storage();
  const sent = [];
  async function openPage(url, referrer = '', { tab = sessionStorage, nav = { language: 'en-US' } } = {}) {
    const { pathname, search } = new URL(url, origin);
    const page = await http(pathname + search);
    const on = (bag) => (type, fn) => { (bag[type] ||= []).push(fn); };
    const win = {};
    const doc = {};
    const window = { dataLayer: [], addEventListener: on(win), scrollY: 0, innerHeight: 800 };
    const document = { documentElement: { dataset: {}, lang: 'en-US', scrollHeight: 3200 }, referrer, title: 'Private page title', hidden: false, querySelector: () => null, addEventListener: on(doc) };
    const inFlight = [];
    const context = {
      window, document, navigator: nav, localStorage, sessionStorage: tab, crypto: { randomUUID }, URL, Date: BrowserDate, Intl,
      location: { hostname: 'www.callharbison.com', pathname, search },
      setInterval: () => 1, clearInterval() {},
      fetch: (to, init) => {
        const body = JSON.parse(init.body);
        sent.push(body);
        const p = http(to, { method: 'POST', body: init.body }).then((r) => ({ ok: r.status < 300, json: async () => r.json }));
        inFlight.push(p.catch(() => {}));
        return p;
      },
    };
    context.addEventListener = window.addEventListener;
    vm.runInNewContext(tracker, context);
    const settle = async () => { for (let i = 0; i < 20; i += 1) { await Promise.all(inFlight); await new Promise((r) => setTimeout(r, 2)); } };
    await settle();
    const fire = (bag, type, event = {}) => (bag[type] || []).forEach((fn) => fn(event));
    return {
      status: page.status, window, settle,
      push: (...items) => window.dataLayer.push(...items),
      scrollTo: (y) => { window.scrollY = y; fire(win, 'scroll'); },
      read: (seconds) => { for (let s = 0; s < seconds; s += 10) { clock.t += Math.min(10, seconds - s) * 1000; fire(win, 'pointerdown'); } },
      leave: async () => { fire(win, 'pagehide'); await settle(); },
    };
  }

  try {
    // 1. Lands from a Facebook ad on an article.
    const landing = await openPage('/situations/inherited-property?utm_source=facebook&utm_medium=paid_social&utm_campaign=heirs_fall&fbclid=IwAR0-CLICK-CANARY&email=jane%40example.com', 'https://l.facebook.com/');
    assert.equal(landing.status, 200);
    landing.read(45);
    landing.scrollTo(1700); // 2500 of 3200 px seen: 75%
    await landing.leave();

    // 2. The net sheet: a result, then printed.
    const tool = await openPage('/seller-tools/net-sheet', `${origin}/situations/inherited-property`);
    tool.push({ event: 'cta_click', cta: 'net_sheet_result', page_path: '/seller-tools/net-sheet' });
    tool.read(130);
    tool.push({ event: 'cta_click', cta: 'net_sheet_print' });
    tool.scrollTo(2400); // the whole page
    await tool.leave();

    // 3. Home: the form, an error, the lead.
    const home = await openPage('/', `${origin}/seller-tools/net-sheet`);
    home.push({ event: 'lead_form_view', form_type: 'options' });
    home.push({ event: 'address_started', zip: '93306' });
    home.push({ event: 'lead_form_start', form_type: 'options' }, { event: 'lead_form_step_complete', step: 1, form_type: 'options' });
    home.read(20);
    home.push({ event: 'lead_form_step_complete', step: 2, form_type: 'options', situation_type: 'I inherited the property' });
    home.read(25);
    home.push({ event: 'lead_form_error', fields: 'phone', form_type: 'options' });
    home.read(15);
    home.push({ event: 'lead_form_submit', form_type: 'options' });
    // What static/script.js posts: the form, attribution(), and the journey.
    const submission = randomUUID();
    const journey = home.window.HBHJourney();
    const lead = await http('/api/leads', { method: 'POST', body: {
      form_type: 'options', street: '77 Synthetic Visit Way', city: 'Bakersfield', zip: '93306', address: '77 Synthetic Visit Way, Bakersfield, CA 93306',
      situation: 'I inherited the property', route_interest: '', page_type: 'home', first_name: 'Vera', last_name: 'Visit', name: 'Vera Visit',
      phone: '(661) 555-0177', email: 'vera.visit@example.invalid', consent_response: 'yes', source: '/', language: 'en', submission_id: submission,
      landing_page: '/situations/inherited-property', utm_source: 'facebook', utm_medium: 'paid_social', utm_campaign: 'heirs_fall', journey,
    } });
    assert.equal(lead.status, 200, JSON.stringify(lead.json));
    home.push({ event: 'lead_form_success' }, { event: 'generate_lead', qualification: 'unqualified' });
    await home.settle();
    await home.leave(); // the jump to /thank-you

    // A second tab that follows an old link to a page that is gone.
    const gone = await http('/old-listing');
    assert.equal(gone.status, 404);

    const store = getAnalyticsStore(process.env);
    store.flush();
    const a = store.query({ days: 1 });
    const pages = Object.fromEntries(a.pages.map((p) => [p.path, p]));
    assert.equal(a.totals.sessions, 1);
    assert.equal(a.totals.pageViews, 3);
    assert.deepEqual(a.campaigns, [{ key: 'facebook / paid_social / heirs_fall', value: 1 }]);
    assert.equal(a.paidSessions, 1);
    assert.equal(pages['/situations/inherited-property'].entrances, 1);
    assert.equal(pages['/situations/inherited-property'].activeSeconds, 45);
    assert.deepEqual(pages['/situations/inherited-property'].scroll, { 25: 1, 50: 1, 75: 1, 100: 0 });
    assert.equal(pages['/seller-tools/net-sheet'].activeSeconds, 130);
    assert.equal(pages['/seller-tools/net-sheet'].scroll[100], 1);
    assert.equal(pages['/'].leads, 1);
    assert.equal(pages['/'].exits, 1);
    for (const p of Object.values(pages)) assert.equal(p.leadSessions, 1, p.path);
    assert.deepEqual(a.funnel.all, { sessions: 1, seen: 1, started: 1, step1: 1, step2: 1, step3: 0, submitted: 1, sent: 1, errors: { address: 0, situation: 0, contact: 1, consent: 0, submit: 0 } });
    assert.equal(a.funnel.byDevice.Mobile.sent, 1);
    assert.equal(a.funnel.bySource.paid.sent, 1);
    assert.deepEqual(a.sourceLanding, [{ type: 'paid', label: 'facebook / paid_social / heirs_fall', landing: '/situations/inherited-property', sessions: 1, leads: 1 }]);
    assert.deepEqual(a.returning.leads.visits['1'], 1);
    assert.deepEqual(pairsOf(a.tools), { net_sheet_print: 1, net_sheet_result: 1 });
    assert.deepEqual(a.zips, [{ key: '93306', value: 1 }]);
    assert.deepEqual(a.choices.situations, [{ key: 'inherited', value: 1 }]);
    assert.deepEqual(a.problems.notFound, [], 'the 404 above ran no script, so it is not counted');

    const login = await http('/api/hq?action=login', { method: 'POST', body: { password: process.env.HQ_PASSWORD, name: 'Nathanael' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const row = (await http(`/api/hq?action=lead&id=${submission}`, { headers: { cookie } })).json.lead;
    assert.equal(row.journey.landing, '/situations/inherited-property');
    assert.deepEqual(row.journey.arrival, { type: 'social', host: 'l.facebook.com', source: 'facebook', medium: 'paid_social', campaign: 'heirs_fall', paid: true });
    assert.deepEqual(row.journey.pages, [{ path: '/situations/inherited-property', seconds: 45 }, { path: '/seller-tools/net-sheet', seconds: 130 }, { path: '/', seconds: 60 }]);
    assert.deepEqual(row.journey.tools, ['net_sheet_result', 'net_sheet_print']);
    assert.equal(row.journey.formSeconds, 60);
    assert.equal(row.journey.visit, '1');

    // Nothing private on the way or on disk.
    const wire = JSON.stringify(sent);
    const filesUnder = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? filesUnder(join(dir, d.name)) : [join(dir, d.name)]));
    const disk = filesUnder(join(state, 'analytics')).map((f) => readFileSync(f, 'utf8')).join('\n');
    assert.ok(disk.includes('heirs_fall'), 'the scan reads the statistics files');
    for (const s of ['CLICK-CANARY', 'IwAR0', 'jane', 'Private page title', 'Synthetic', '555-0177', '127.0.0.1', 'iPhone']) {
      assert.ok(!wire.includes(s), `not sent: ${s}`);
      assert.ok(!disk.includes(s), `not on disk: ${s}`);
    }
    assert.ok(!JSON.stringify(row.journey).includes('CLICK-CANARY'));

    const trim = (list, n = 5) => list.slice(0, n);
    report.push('scripted visit: query({ days: 1 }), trimmed:');
    report.push(JSON.stringify({
      totals: a.totals, events: a.events, campaigns: a.campaigns, paidSessions: a.paidSessions, languages: a.languages, timezones: a.timezones,
      returning: a.returning, pages: trim(a.pages), funnel: { all: a.funnel.all, byDevice: { Mobile: a.funnel.byDevice.Mobile }, bySource: { paid: a.funnel.bySource.paid } },
      sourceLanding: a.sourceLanding, tools: a.tools, clicks: a.clicks, choices: a.choices, zips: a.zips, actions: a.actions,
      speed: { site: { lcp: { ...a.speed.site.lcp, histogram: undefined } } }, problems: a.problems,
    }, null, 1));
    report.push('scripted visit: the stored lead\'s journey column:');
    report.push(JSON.stringify(row.journey, null, 1));

    // Another tab opens an old link: the server answers 404 and the page's script reports the view, so it is
    // counted; a Do Not Track browser on the same link is not.
    const lost = await openPage('/old-listing', '', { tab: storage() });
    assert.equal(lost.status, 404);
    await lost.leave();
    const quiet = await openPage('/old-listing', '', { tab: storage(), nav: { language: 'en-US', doNotTrack: '1' } });
    assert.equal(quiet.status, 404);
    const b = store.query({ days: 1 });
    assert.deepEqual(b.problems.notFound, [{ key: '/old-listing', value: 1 }]);
    assert.equal(b.totals.sessions, 2);
    report.push(`scripted visit: problems after a 404 from a recording browser and one with Do Not Track: ${JSON.stringify(b.problems)}`);
    await new Promise((ok) => server.close(ok));
  } finally { Object.assign(console, keep); }
});

function pairsOf(list) { return Object.fromEntries(list.map(({ key, value }) => [key, value])); }
