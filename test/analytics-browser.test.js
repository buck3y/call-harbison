// static/analytics.js in a fake browser: which hosts it runs on, and that funnel steps leave by name only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const source = await readFile(new URL('../static/analytics.js', import.meta.url), 'utf8');
const storage = (seed = {}) => {
  const m = new Map(Object.entries(seed));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); } };
};

function page({ hostname = 'www.callharbison.com', siteHost, consent } = {}) {
  const posts = [];
  const clicks = [];
  const window = { dataLayer: [], addEventListener() {} };
  const document = {
    documentElement: { dataset: siteHost ? { siteHost } : {} },
    referrer: 'https://www.google.com/search?q=sell+my+house+bakersfield',
    title: 'Private page title',
    hidden: false,
    querySelector: () => null,
    addEventListener: (type, fn) => { if (type === 'click') clicks.push(fn); },
  };
  const context = {
    window, document, location: { hostname, pathname: '/contact' }, navigator: {},
    localStorage: storage(consent ? { 'hbh-consent': JSON.stringify({ value: consent, at: Date.now() }) } : {}),
    sessionStorage: storage(), crypto: { randomUUID }, URL, setInterval: () => 1, clearInterval() {},
    fetch: async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return Response.json({ ok: true, stored: true }); },
  };
  context.addEventListener = window.addEventListener;
  vm.runInNewContext(source, context);
  return { posts, window, click: (target) => clicks.forEach((fn) => fn({ target })), settle: () => new Promise((done) => setTimeout(done, 5)) };
}

test('runs on the host named by the build and its www/apex twin, keeping the two original hosts', async () => {
  for (const [options, runs] of [
    [{ hostname: 'www.callharbison.com' }, true],
    [{ hostname: 'callharbison.com' }, true],
    [{ hostname: 'www.example.org', siteHost: 'www.example.org' }, true],
    [{ hostname: 'example.org', siteHost: 'www.example.org' }, true],
    [{ hostname: 'www.example.org', siteHost: 'example.org' }, true],
    [{ hostname: 'callharbison.com', siteHost: 'www.example.org' }, true],
    [{ hostname: 'evil.example', siteHost: 'www.example.org' }, false],
    [{ hostname: 'localhost' }, false],
  ]) {
    const p = page(options);
    await p.settle();
    assert.equal(p.posts.length > 0, runs, JSON.stringify(options));
  }
});

test('funnel steps are sent once per page, by name only, and the dataLayer keeps working', async () => {
  const p = page();
  await p.settle();
  assert.deepEqual(p.posts.map((x) => x.body.type), ['start', 'pageview']);
  assert.equal(p.posts[0].body.referrerType, 'search');
  const before = p.posts.length;
  const layer = p.window.dataLayer;
  assert.equal(layer.push({ event: 'lead_form_start', form_type: 'options', page_path: '/contact' }), 1, 'push still returns the new length');
  layer.push({ event: 'lead_form_start', form_type: 'options' });
  layer.push({ event: 'lead_form_step_complete', step: 2 }, { event: 'generate_lead', qualification: 'unqualified', name: 'Jane Doe' });
  layer.push({ event: 'cta_click', cta: 'mobile_bar' });
  layer.push({ event: 'cta_click', cta: 'handoff_sms', route_interest: 'direct' });
  layer.push({ event: 'phone_click' });
  layer.push(['gtag', 'arguments'], null, 7);
  p.click({ closest: (selector) => (selector.includes('sms:') ? {} : null) }); // a text link: already counted on this page
  await p.settle();
  assert.equal(layer.length, 10, 'every item still reaches the dataLayer');
  const events = p.posts.slice(before).map((x) => x.body);
  assert.deepEqual(events.map((e) => e.name), ['lead_form_start', 'generate_lead', 'text_click', 'phone_click']);
  for (const e of events) assert.deepEqual(Object.keys(e).sort(), ['name', 'pageToken', 'path', 'sid', 'type']);
  const sent = JSON.stringify(p.posts);
  for (const s of ['Private page title', 'Jane Doe', 'options', 'handoff_sms', 'sell+my+house']) assert.ok(!sent.includes(s), s);

  const q = page();
  q.click({ closest: (selector) => (selector.includes('sms:') ? {} : null) });
  q.click({ closest: () => null });
  await q.settle();
  assert.deepEqual(q.posts.filter((x) => x.body.type === 'event').map((x) => x.body.name), ['text_click']);
});

// A fuller page: a clock the test moves, the listeners and the 15-second timer captured, storage that can be shared
// between page loads of one visit (sessionStorage) and between visits (localStorage).
const store = (seed = {}) => {
  const m = new Map(Object.entries(seed));
  return { map: m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } };
};
const clock = { t: Date.parse('2026-11-25T18:00:00Z') };
class FakeDate extends Date {
  constructor(...args) { super(...(args.length ? args : [clock.t])); }
  static now() { return clock.t; }
}
function visitPage({ pathname = '/', search = '', referrer = '', nav = {}, local = store(), session = store(), optout = false } = {}) {
  const posts = [];
  const on = (bag) => (type, fn) => { (bag[type] ||= []).push(fn); };
  const fire = (bag, type, event = {}) => (bag[type] || []).forEach((fn) => fn(event));
  const win = {};
  const doc = {};
  let interval = null;
  const button = { textContent: 'Disable', listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } };
  const window = { dataLayer: [], addEventListener: on(win) };
  const document = {
    documentElement: { dataset: {}, lang: 'en-US' }, referrer, title: 'Private page title', hidden: false,
    querySelector: (selector) => (optout && selector === '[data-analytics-optout]' ? button : null),
    addEventListener: on(doc),
  };
  const context = {
    window, document, navigator: nav, localStorage: local, sessionStorage: session, crypto: { randomUUID }, URL, Date: FakeDate,
    location: { hostname: 'www.callharbison.com', pathname, search },
    setInterval: (fn) => { interval = fn; return 1; }, clearInterval() {},
    fetch: async (url, init) => { posts.push(JSON.parse(init.body)); return Response.json({ ok: true, stored: true }); },
  };
  context.addEventListener = window.addEventListener;
  vm.runInNewContext(source, context);
  // A click target that is inside exactly the elements named.
  const target = (...inside) => ({ closest: (selector) => (inside.includes(selector) ? {} : null) });
  return {
    posts, window, local, session,
    push: (...items) => window.dataLayer.push(...items),
    tick: () => interval?.(),
    leave: () => fire(win, 'pagehide'),
    click: (...inside) => fire(doc, 'click', { target: target(...inside) }),
    error: () => fire(win, 'error'),
    optOut: () => button.listeners.click?.({ target: button }),
    settle: () => new Promise((done) => setTimeout(done, 5)),
  };
}

test('the first page names campaign labels, the ad click, language, time zone and visit buckets, and nothing else from the address', async () => {
  const local = store();
  const p = visitPage({ search: '?utm_source=Google&utm_medium=CPC&utm_campaign=Spring_Sale&gclid=Cj0KCQ-CANARY-ID&utm_term=secret+term&email=jane%40example.com', referrer: 'https://www.google.com/search?q=sell+my+house', nav: { language: 'es-MX' }, local });
  await p.settle();
  const [start, view] = p.posts;
  assert.equal(start.type, 'start');
  assert.equal(view.type, 'pageview');
  assert.deepEqual(start.utm, { source: 'google', medium: 'cpc', campaign: 'spring_sale' });
  assert.equal(start.paid, true);
  assert.equal(start.lang, 'es');
  assert.equal(typeof start.tz, 'string');
  assert.equal(start.visit, '1');
  assert.equal(start.sinceFirst, '0');
  assert.deepEqual(Object.keys(start).sort(), ['lang', 'pageToken', 'paid', 'path', 'referrerHost', 'referrerType', 'sid', 'sinceFirst', 'type', 'tz', 'utm', 'visit']);
  const sent = JSON.stringify(p.posts);
  for (const s of ['Cj0KCQ', 'CANARY', 'secret', 'utm_term', 'jane', 'sell+my+house', 'Private page title']) assert.ok(!sent.includes(s), s);
  assert.deepEqual(JSON.parse(local.getItem('hbh_visits')), { first: '2026-11-25', count: 1 }, 'a date and a count, nothing that names the browser');

  // A later visit from the same browser: a new session (a new tab), labels that do not fit the pattern.
  clock.t += 10 * 864e5;
  const q = visitPage({ search: '?utm_source=Jane%20Doe&utm_campaign=ok', local });
  await q.settle();
  assert.deepEqual(q.posts[0].utm, { campaign: 'ok' });
  assert.equal(q.posts[0].paid, undefined);
  assert.equal(q.posts[0].visit, '2');
  assert.equal(q.posts[0].sinceFirst, '8-30');
  assert.ok(!JSON.stringify(q.posts).includes('Jane'));
});

test('steps, tools and taps leave with the heartbeat, by fixed name and value only', async () => {
  const p = visitPage({ pathname: '/contact' });
  await p.settle();
  p.push({ event: 'lead_form_view', form_type: 'options' });
  p.push({ event: 'lead_form_error', step: 1, form_type: 'options' }, { event: 'lead_form_step_complete', step: 1, form_type: 'options', situation_type: '' });
  p.push({ event: 'lead_form_step_complete', step: 2, form_type: 'options', situation_type: 'I inherited the property' });
  p.push({ event: 'lead_form_error', fields: 'name,phone,consent_response' }, { event: 'lead_form_error', step: 'submit' }, { event: 'lead_form_submit' });
  p.push({ event: 'cta_click', cta: 'net_sheet_result' }, { event: 'cta_click', cta: 'handoff_email', route_interest: 'both_numbers' }, { event: 'estimator_interact' });
  p.push({ event: 'address_started', zip: '93309' }, { event: 'address_started', zip: '12 Synthetic Rd' }, { event: 'faq_open' }, { event: 'video_play', video_id: 'abc' });
  p.push({ event: 'assistant_question', text: 'my address is 12 Synthetic Rd' }, { event: 'assistant_question' }, { event: 'assistant_answer', question: 'Jane Doe' });
  p.push({ event: 'cta_click', cta: 'situation_chip', situation_type: 'I am considering listing' }, { event: 'cta_click', cta: 'net_sheet_result' });
  p.click('a[href^="tel:"]', '.site-header');
  p.click('a[href^="mailto:"]', '.footer');
  p.click('a[href^="sms:"]', '.mobile-bar');
  p.click('a[href$=".vcf"]', '.footer');
  p.click('form[data-tool]'); // a click in a hand-off form fires these two as well; they are not choices
  p.push({ event: 'cta_click', cta: 'situation_chip', situation_type: 'The property is vacant' }, { event: 'cta_click', cta: 'route_card', route_interest: 'repair_check' });
  p.error();
  p.error();
  clock.t += 20000;
  p.tick();
  await p.settle();
  const beat = p.posts.find((x) => x.type === 'heartbeat');
  assert.equal(beat.durationSeconds, 20);
  assert.equal(beat.errors, 2);
  assert.deepEqual(beat.events, [
    { name: 'form_view' }, { name: 'form_error', value: 'address' }, { name: 'form_step', value: '1' }, { name: 'form_step', value: '2' },
    { name: 'situation', value: 'inherited' }, { name: 'form_error', value: 'contact' }, { name: 'form_error', value: 'consent' }, { name: 'form_error', value: 'submit' },
    { name: 'form_submit' }, { name: 'tool', value: 'net_sheet_result' }, { name: 'tool', value: 'handoff_email' }, { name: 'tool', value: 'estimator' },
    { name: 'address_started', value: '93309' }, { name: 'action', value: 'faq_open' }, { name: 'action', value: 'video_play' },
    { name: 'action', value: 'assistant_question' }, { name: 'action', value: 'assistant_question' }, { name: 'action', value: 'assistant_answer' },
    { name: 'situation', value: 'listing' }, { name: 'phone', value: 'header' }, { name: 'email', value: 'footer' }, { name: 'text', value: 'bar' },
    { name: 'action', value: 'contact_card' },
  ]);
  assert.deepEqual(p.posts.filter((x) => x.type === 'event').map((x) => x.name), ['text_click'], 'the funnel steps still go at once');
  const sent = JSON.stringify(p.posts);
  for (const s of ['Synthetic', 'Jane', 'abc', 'both_numbers', 'repair_check', 'vacant', 'options', 'I inherited', 'Private page title']) assert.ok(!sent.includes(s), s);
  p.tick();
  await p.settle();
  assert.equal(p.posts.filter((x) => x.type === 'heartbeat').length, 1, 'nothing new, nothing sent');
  p.push({ event: 'faq_open' });
  p.leave();
  await p.settle();
  assert.equal(p.posts.filter((x) => x.type === 'heartbeat').length, 1, 'once per page');
});

test('Do Not Track, Global Privacy Control, the opt-out and a declined banner: nothing sent, no visit count, no journey', async () => {
  for (const [why, options] of [
    ['Do Not Track', { nav: { doNotTrack: '1' } }],
    ['Global Privacy Control', { nav: { globalPrivacyControl: true } }],
    ['the opt-out', { local: store({ hbh_analytics: 'off' }) }],
    ['a declined banner', { local: store({ 'hbh-consent': JSON.stringify({ value: 'denied', at: Date.now() }) }) }],
  ]) {
    const local = options.local || store();
    local.setItem('hbh_visits', JSON.stringify({ first: '2026-11-01', count: 4 }));
    const session = store({ hbh_journey: '{"sid":"x","pages":[]}' });
    const p = visitPage({ search: '?utm_source=google&gclid=abc', ...options, local, session });
    p.push({ event: 'lead_form_start' }, { event: 'generate_lead' }, { event: 'cta_click', cta: 'net_sheet_result' });
    p.tick();
    p.leave();
    await p.settle();
    assert.equal(p.posts.length, 0, why);
    assert.equal(p.window.HBHJourney, undefined, `${why}: no journey for the form`);
    assert.equal(local.getItem('hbh_visits'), null, `${why}: the visit count is removed`);
    assert.equal(session.getItem('hbh_journey'), null, `${why}: the visit summary is removed`);
  }

  // The opt-out link on the privacy page, used during a visit.
  const local = store();
  const session = store();
  const p = visitPage({ optout: true, local, session });
  await p.settle();
  const before = p.posts.length;
  assert.equal(typeof p.window.HBHJourney(), 'string');
  p.optOut();
  p.push({ event: 'generate_lead' }, { event: 'cta_click', cta: 'deadlines_shown' });
  p.error();
  clock.t += 30000;
  p.tick();
  p.leave();
  await p.settle();
  assert.equal(p.posts.length, before, 'nothing after the opt-out');
  assert.equal(p.window.HBHJourney(), '');
  assert.equal(local.getItem('hbh_visits'), null);
  assert.equal(session.getItem('hbh_journey'), null);
  assert.equal(local.getItem('hbh_analytics'), 'off');
});

test('the journey: pages in order with their active time, tools, timings, and how the visit arrived', async () => {
  const local = store();
  const session = store();
  clock.t = Date.parse('2026-11-25T18:00:00Z');
  const first = visitPage({ pathname: '/situations/inherited-property', search: '?utm_source=facebook&utm_medium=paid_social&fbclid=IwAR-CANARY', referrer: 'https://l.facebook.com/', local, session });
  clock.t += 41000;
  first.leave();
  await first.settle();
  assert.equal(first.posts.find((x) => x.type === 'heartbeat').durationSeconds, 41);
  clock.t += 2000;
  const second = visitPage({ pathname: '/seller-tools/net-sheet', referrer: 'https://www.callharbison.com/situations/inherited-property', local, session });
  second.push({ event: 'cta_click', cta: 'net_sheet_result' }, { event: 'lead_form_start' });
  clock.t += 30000;
  const journey = JSON.parse(second.window.HBHJourney());
  // This fake browser has no navigator.language, so there is no `lang`.
  assert.deepEqual(journey, {
    landing: '/situations/inherited-property',
    arrival: { type: 'social', host: 'l.facebook.com', source: 'facebook', medium: 'paid_social', paid: true },
    tz: journey.tz, visit: '1', sinceFirst: '0',
    pages: [{ path: '/situations/inherited-property', seconds: 41 }, { path: '/seller-tools/net-sheet', seconds: 30 }],
    tools: ['net_sheet_result'], secondsToSend: 73, formSeconds: 30,
  });
  assert.equal(typeof journey.tz, 'string');
  assert.ok(!JSON.stringify(journey).includes('CANARY'), 'the click id itself is never in it');
  assert.equal(second.posts.some((x) => x.type === 'start'), false, 'the same visit: no second start');
});

test('a declined consent banner stops everything, including the funnel', async () => {
  const p = page({ consent: 'denied' });
  p.window.dataLayer.push({ event: 'generate_lead' });
  await p.settle();
  assert.equal(p.posts.length, 0);
  assert.equal(p.window.dataLayer.push, Array.prototype.push, 'the dataLayer is left alone');
});
