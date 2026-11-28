// The detailed statistics in lib/analytics-store.js: each new field from its fixed list (a valid value stored, an
// invalid one dropped and never on disk), the per-page, funnel, source and speed figures, the format-1 files written
// before this version, and the bounds that keep a hostile day small.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  openAnalyticsStore, cleanJourney, cleanReport, noteNotFound, KERN_ZIP, SITUATIONS, ROUTES, TOOLS, JOURNEY_MAX_BYTES,
} from '../lib/analytics-store.js';
import { formSituations, routes as playbookRoutes } from '../src/content-playbook.mjs';
import { handoffTools } from '../src/content-handoff.mjs';
import { inquiryPages } from '../src/content-search.mjs';

const UA = {
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  googlebot: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
};
const LA_10AM = Date.parse('2026-11-25T18:00:00Z');
const DAY_MS = 864e5;

function setup(start = LA_10AM) {
  const dir = mkdtempSync(join(tmpdir(), 'hbh-analytics-detail-'));
  const clock = { t: start };
  const open = () => openAnalyticsStore({ dir, secret: 'test-secret-for-the-visitor-hash-0123456789', now: () => clock.t, flushIntervalMs: 0 });
  const ctx = { dir, clock, open, store: open() };
  ctx.done = () => { try { ctx.store.close(); } catch {} rmSync(dir, { recursive: true, force: true }); };
  return ctx;
}

// One session as static/analytics.js sends it. pages: [{ path, beats: [heartbeat extras], now: [event names] }].
let ipCounter = 0;
function session(store, { sid = randomUUID(), ip = `198.51.100.${(ipCounter += 1) % 250}`, ua = UA.iphone, start = {}, pages }) {
  const client = { ip, userAgent: ua };
  store.record({ sid, type: 'start', path: pages[0].path, referrerType: 'direct', ...start }, client);
  for (const p of pages) {
    const pageToken = randomUUID();
    store.record({ sid, type: 'pageview', path: p.path, pageToken }, client);
    for (const beat of p.beats || []) store.record({ sid, type: 'heartbeat', path: p.path, pageToken, ...beat }, client);
    for (const name of p.now || []) store.record({ sid, type: 'event', name, path: p.path, pageToken }, client);
  }
  return sid;
}
const filesUnder = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? filesUnder(join(dir, d.name)) : [join(dir, d.name)]));
const everything = (dir) => filesUnder(dir).map((f) => readFileSync(f, 'utf8')).join('\n');
const pairs = (list) => Object.fromEntries(list.map(({ key, value }) => [key, value]));
const ev = (name, value) => (value === undefined ? { name } : { name, value });

test('start: campaign labels, the ad-click flag, language, time zone and visit buckets, each from its list', () => {
  const ctx = setup();
  try {
    const { store } = ctx;
    session(store, { start: { referrerType: 'search', referrerHost: 'www.google.com', utm: { source: 'Google', medium: 'CPC', campaign: 'Spring_Sale' }, paid: true, lang: 'EN', tz: 'america/los_angeles', visit: '2', sinceFirst: '1-7' }, pages: [{ path: '/', now: ['generate_lead'] }] });
    session(store, { start: { utm: { source: 'jane@example.com', medium: 'x'.repeat(41), campaign: 'ok', gclid: 'CanaryGclidValue123' }, paid: 'CanaryPaidValue', lang: 'eng', tz: 'Mars/Olympus_Mons', visit: '7', sinceFirst: 'forever' }, pages: [{ path: '/' }] });
    session(store, { start: { tz: 'Asia/Tokyo', visit: '1', sinceFirst: '0', lang: 'es' }, pages: [{ path: '/' }] });
    const a = store.query({ days: 1 });
    assert.deepEqual(a.campaigns, [{ key: '(none) / (none) / ok', value: 1 }, { key: 'google / cpc / spring_sale', value: 1 }]);
    assert.equal(a.paidSessions, 1);
    assert.deepEqual(pairs(a.languages), { en: 1, es: 1 });
    assert.deepEqual(pairs(a.timezones), { 'America/Los_Angeles': 1, 'Asia/Tokyo': 1 });
    assert.deepEqual(a.returning, {
      sessions: 2, new: 1, returning: 1,
      visits: { 1: 1, 2: 1, '3-5': 0, '6+': 0 }, sinceFirst: { 0: 1, '1-7': 1, '8-30': 0, '31+': 0 },
      leads: { sessions: 1, visits: { 1: 0, 2: 1, '3-5': 0, '6+': 0 }, sinceFirst: { 0: 0, '1-7': 1, '8-30': 0, '31+': 0 } },
    });
    assert.deepEqual(a.sourceLanding.map(({ type, label }) => `${type} ${label}`).sort(), ['campaign (none) / (none) / ok', 'direct (none)', 'paid google / cpc / spring_sale']);
    store.flush();
    ctx.clock.t += DAY_MS;
    store.flush();
    const disk = everything(ctx.dir);
    for (const s of ['jane@example.com', 'CanaryGclidValue123', 'CanaryPaidValue', 'Mars', 'eng"', 'forever', 'xxxxxxxxxx']) assert.ok(!disk.includes(s), `${s} is not on disk`);
    assert.deepEqual(store.query({ days: 2 }).campaigns, a.campaigns, 'the finished day keeps them');
  } finally { ctx.done(); }
});

test('per page: views, entrances, exits, bounces, active time, scroll, leads and contact taps', () => {
  const ctx = setup();
  try {
    const { store } = ctx;
    session(store, { pages: [
      { path: '/', beats: [{ durationSeconds: 20, scroll: 25 }, { durationSeconds: 40, scroll: 50 }] },
      { path: '/contact', beats: [{ durationSeconds: 30, scroll: 75 }], now: ['lead_form_start', 'generate_lead'] },
    ] });
    session(store, { pages: [{ path: '/', beats: [{ durationSeconds: 10, scroll: 25, events: [ev('phone', 'header'), ev('text', 'bar'), ev('email', 'footer')] }] }] });
    session(store, { pages: [{ path: '/how-it-works', beats: [{ durationSeconds: 200, scroll: 100 }] }, { path: '/', beats: [{ durationSeconds: 5, scroll: 33 }] }] });
    const a = store.query({ days: 1 });
    const page = Object.fromEntries(a.pages.map((p) => [p.path, p]));
    assert.deepEqual(a.pages.map((p) => p.path), ['/', '/how-it-works', '/contact'], 'most viewed first, then most entrances');
    assert.deepEqual(page['/'], {
      path: '/', views: 3, entrances: 2, exits: 2, bounces: 1, timedViews: 3, activeSeconds: 55, avgActiveSeconds: 18, medianActiveSeconds: 8,
      scroll: { 25: 2, 50: 1, 75: 0, 100: 0 }, leadSessions: 1, leads: 0, calls: 1, texts: 1,
    });
    assert.deepEqual(page['/contact'], {
      path: '/contact', views: 1, entrances: 0, exits: 1, bounces: 0, timedViews: 1, activeSeconds: 30, avgActiveSeconds: 30, medianActiveSeconds: 25, // estimated inside the 20-30 s bucket
      scroll: { 25: 1, 50: 1, 75: 1, 100: 0 }, leadSessions: 1, leads: 1, calls: 0, texts: 0,
    });
    assert.equal(page['/how-it-works'].scroll[100], 1);
    assert.deepEqual(a.clicks, [{ kind: 'email', place: 'footer', value: 1 }, { kind: 'phone', place: 'header', value: 1 }, { kind: 'text', place: 'bar', value: 1 }]);
    assert.equal(a.totals.totalDurationSeconds, 70 + 10 + 205, 'session times are unchanged by the detail');
  } finally { ctx.done(); }
});

test('funnel: steps reached, errors by group, by device and by how the visit arrived', () => {
  const ctx = setup();
  try {
    const { store } = ctx;
    session(store, { ua: UA.iphone, start: { referrerType: 'search', referrerHost: 'www.google.com' }, pages: [{ path: '/', beats: [
      { durationSeconds: 5, events: [ev('form_view'), ev('form_error', 'address'), ev('form_step', '1')] },
      { durationSeconds: 9, events: [ev('form_step', '2'), ev('form_submit'), ev('form_error', 'jane@example.com'), ev('form_step', '9')] },
    ], now: ['lead_form_start', 'generate_lead'] }] });
    session(store, { ua: UA.windows, start: { paid: true }, pages: [{ path: '/contact', beats: [{ durationSeconds: 5, events: [ev('form_view'), ev('form_error', 'situation'), ev('form_error', 'situation')] }], now: ['lead_form_start'] }] });
    session(store, { ua: UA.android, start: { utm: { source: 'mailer' } }, pages: [{ path: '/', beats: [{ durationSeconds: 5, events: [ev('form_view')] }] }] });
    const { funnel, sourceLanding } = store.query({ days: 1 });
    assert.deepEqual(funnel.steps, ['seen', 'started', 'step1', 'step2', 'step3', 'submitted', 'sent']);
    assert.deepEqual(funnel.errorGroups, ['address', 'situation', 'contact', 'consent', 'submit']);
    assert.deepEqual(funnel.all, { sessions: 3, seen: 3, started: 2, step1: 1, step2: 1, step3: 0, submitted: 1, sent: 1, errors: { address: 1, situation: 1, contact: 0, consent: 0, submit: 0 } });
    assert.equal(funnel.byDevice.Mobile.sessions, 2);
    assert.equal(funnel.byDevice.Mobile.sent, 1);
    assert.equal(funnel.byDevice.Desktop.errors.situation, 1, 'sessions, not error events');
    assert.equal(funnel.byDevice.Tablet.sessions, 0);
    assert.deepEqual(Object.keys(funnel.bySource), ['paid', 'campaign', 'direct', 'search', 'social', 'referral']);
    assert.equal(funnel.bySource.search.sent, 1);
    assert.equal(funnel.bySource.paid.started, 1);
    assert.equal(funnel.bySource.campaign.seen, 1);
    assert.deepEqual(sourceLanding, [
      { type: 'campaign', label: 'mailer / (none) / (none)', landing: '/', sessions: 1, leads: 0 },
      { type: 'paid', label: '(none)', landing: '/contact', sessions: 1, leads: 0 },
      { type: 'search', label: 'google.com', landing: '/', sessions: 1, leads: 1 },
    ]);
  } finally { ctx.done(); }
});

test('tools, choices, ZIP codes and other actions: only fixed keys, and a session adds at most 200', () => {
  const ctx = setup();
  try {
    const { store } = ctx;
    const events = [
      ev('tool', 'net_sheet_result'), ev('tool', 'net_sheet_secret'), ev('situation', 'inherited'), ev('situation', 'I inherited the property'),
      ev('route', 'both_numbers'), ev('route', 'evil_route'), ev('action', 'faq_open'), ev('action', 'assistant_question'), ev('action', 'assistant_question'),
      ev('address_started', '93309'), ev('address_started', '90210'), ev('address_started', '93309-1234'), ev('address_started', '12 Synthetic Rd'),
      ev('phone', 'sidebar'), ev('purchase', 'x'), { name: 'tool', value: ['net_sheet_result'] }, 'tool', null,
    ];
    session(store, { pages: [{ path: '/seller-tools/net-sheet', beats: [{ durationSeconds: 3, events }] }] });
    const flood = Array.from({ length: 50 }, () => ev('action', 'assistant_question'));
    session(store, { pages: [{ path: '/', beats: Array.from({ length: 5 }, (_, i) => ({ durationSeconds: i, events: flood })) }] });
    const a = store.query({ days: 1 });
    assert.deepEqual(a.tools, [{ key: 'net_sheet_result', value: 1 }]);
    assert.deepEqual(a.choices, { situations: [{ key: 'inherited', value: 1 }], routes: [{ key: 'both_numbers', value: 1 }] });
    assert.deepEqual(a.zips, [{ key: '93309', value: 1 }]);
    assert.deepEqual(pairs(a.actions), { assistant_question: 202, faq_open: 1 });
    assert.deepEqual(a.clicks, []);
    assert.deepEqual(cleanReport({ events: Array.from({ length: 80 }, () => ev('form_view')) }).events.length, 50, 'at most 50 per post');
    store.flush();
    const disk = everything(ctx.dir);
    for (const s of ['net_sheet_secret', 'I inherited', 'evil_route', '90210', 'Synthetic', 'sidebar', 'purchase']) assert.ok(!disk.includes(s), `${s} is not on disk`);
  } finally { ctx.done(); }
});

test('speed: LCP, INP and CLS in Google\'s bands with a 75th percentile, once per page view', () => {
  const ctx = setup();
  try {
    const { store } = ctx;
    const samples = [{ lcp: 1800, inp: 120, cls: 30 }, { lcp: 2200, inp: 300, cls: 150 }, { lcp: 3000, inp: 800, cls: 400 }, { lcp: 5000 }];
    for (const speed of samples) session(store, { pages: [{ path: '/', beats: [{ durationSeconds: 4, speed }, { durationSeconds: 8, speed: { lcp: 60000, inp: 60000, cls: 60000 } }] }] });
    session(store, { pages: [{ path: '/slow', beats: [{ durationSeconds: 1, speed: { lcp: 999999, inp: 'fast', cls: -3 } }] }] });
    const { speed } = store.query({ days: 1 });
    assert.deepEqual(speed.metrics.lcp, { unit: 'ms', good: 2500, poor: 4000, buckets: [500, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 5000, 6000, 8000, 10000, 20000] });
    assert.equal(speed.metrics.cls.unit, 'CLS × 1000');
    const home = speed.pages.find((p) => p.path === '/');
    assert.deepEqual({ ...home.lcp, histogram: undefined }, { samples: 4, good: 2, needsWork: 1, poor: 1, p75: 3000, histogram: undefined }, 'the second report of a view is ignored');
    assert.deepEqual([home.inp.good, home.inp.needsWork, home.inp.poor], [1, 1, 1]);
    assert.deepEqual([home.cls.good, home.cls.needsWork, home.cls.poor], [1, 1, 1]);
    const slow = speed.pages.find((p) => p.path === '/slow');
    assert.equal(slow.lcp.poor, 1, 'a value beyond the scale counts in its last bucket');
    assert.equal(slow.lcp.histogram.at(-1), 1);
    assert.equal(slow.inp.samples, 0);
    assert.equal(slow.inp.p75, null);
    assert.equal(slow.cls.good, 1, 'a negative shift reads as 0');
    assert.equal(speed.site.lcp.samples, 5);
  } finally { ctx.done(); }
});

test('problems: script errors per page, and pages not found only when the browser reported the view', () => {
  const ctx = setup();
  try {
    const { store } = ctx;
    session(store, { pages: [{ path: '/guides/a', beats: [{ durationSeconds: 1, errors: 3 }, { durationSeconds: 2, errors: 2 }] }] });
    session(store, { pages: [{ path: '/guides/b', beats: [{ durationSeconds: 1, errors: 9000 }] }] });
    assert.equal(noteNotFound('/old-listing?id=12'), true);
    assert.equal(noteNotFound('/api/leads'), false);
    noteNotFound('/expired-page', Date.now() - 11 * 60e3);
    session(store, { pages: [{ path: '/old-listing' }] });
    session(store, { pages: [{ path: '/old-listing' }] });
    session(store, { pages: [{ path: '/expired-page' }] });
    session(store, { pages: [{ path: '/fine' }] });
    assert.equal(store.record({ sid: randomUUID(), type: 'pageview', path: '/old-listing', pageToken: randomUUID() }, { ip: '198.51.100.99', userAgent: UA.googlebot }).stored, false);
    const { problems } = store.query({ days: 1 });
    assert.deepEqual(problems.scriptErrors, [{ key: '/guides/b', value: 50 }, { key: '/guides/a', value: 3 }], 'a running count per page view, at most 50');
    assert.deepEqual(problems.notFound, [{ key: '/old-listing', value: 2 }]);
  } finally { ctx.done(); }
});

test('a finished day keeps every new figure: the reply after compaction equals the reply before', () => {
  const ctx = setup();
  try {
    const { store } = ctx;
    session(store, { ua: UA.windows, start: { referrerType: 'referral', referrerHost: 'partner.example', utm: { source: 'rosewood', medium: 'referral' }, lang: 'en', tz: 'America/Chicago', visit: '3-5', sinceFirst: '8-30' }, pages: [
      { path: '/family', beats: [{ durationSeconds: 61, scroll: 75, speed: { lcp: 2100, cls: 20 }, events: [ev('form_view'), ev('tool', 'checklist'), ev('phone', 'hero')] }] },
      { path: '/contact', beats: [{ durationSeconds: 15, scroll: 100, errors: 1, events: [ev('form_step', '1'), ev('address_started', '93306'), ev('form_submit')] }], now: ['lead_form_start', 'generate_lead'] },
    ] });
    session(store, { ua: UA.android, pages: [{ path: '/', beats: [{ durationSeconds: 2, scroll: 25, events: [ev('action', 'video_play'), ev('situation', 'vacant')] }] }] });
    const before = store.query({ days: 1 });
    ctx.clock.t += DAY_MS;
    store.flush();
    ctx.store.close();
    ctx.store = ctx.open(); // read back from days/2026-11-25.json only
    const after = ctx.store.query({ days: 2 });
    for (const key of ['campaigns', 'paidSessions', 'languages', 'timezones', 'returning', 'pages', 'funnel', 'sourceLanding', 'tools', 'clicks', 'choices', 'zips', 'actions', 'speed', 'problems', 'totals', 'events', 'topPages']) {
      assert.deepEqual(after[key], before[key], key);
    }
    const file = JSON.parse(readFileSync(join(ctx.dir, 'days', '2026-11-25.json'), 'utf8'));
    assert.equal(file.version, 2);
  } finally { ctx.done(); }
});

// Written by the store as it was at commit 218cb2a (format 1), from a scripted day: two sessions on the 25th, one on
// the 26th still open in live.json. The reply is that store's reply for those two days.
const V1_DAY = '{"version":1,"day":"2026-11-25","sessions":2,"visitors":2,"pageViews":3,"durationSeconds":160,"durations":[0,0,0,0,0,0,0,1,1,0,0,0,0,0,0],"hours":[0,0,0,0,0,0,0,0,0,0,2,0,0,0,0,0,0,0,0,0,0,0,0,0],"events":{"formStarts":1,"leads":1,"callClicks":1,"textClicks":0},"referrers":{"search":1,"social":1},"referrerHosts":{"google.com":1,"l.facebook.com":1},"devices":{"Desktop":1,"Mobile":1},"browsers":{"Chrome":1,"Safari":1},"operatingSystems":{"Windows":1,"iOS":1},"pages":{"/":1,"/contact":1,"/situations/inherited-property":1},"entryPages":{"/":1,"/situations/inherited-property":1},"exitPages":{"/contact":1,"/situations/inherited-property":1}}\n';
const V1_LIVE = '{"version":1,"day":"2026-11-26","pages":{"/about":1},"sessions":{"33333333-3333-4333-8333-333333333333":{"visitor":"d4881e6c87b54f0c","start":1795716000000,"referrer":"direct","referrerHost":null,"device":"Mobile","browser":"Safari","os":"iOS","entry":"/about","exit":"/about","pageViews":1,"seconds":{"44444444-aaaa-4aaa-8aaa-aaaaaaaaaaaa":12},"events":["text_click"]}}}\n';
const V1_REPLY = JSON.parse('{"site":"call_harbison","source":"local","timezone":"America/Los_Angeles","range":{"from":"2026-11-25","to":"2026-11-26","days":2},"totals":{"sessions":3,"uniqueVisitors":3,"pageViews":4,"pagesPerSession":1.33,"avgDurationSeconds":57,"medianDurationSeconds":75,"totalDurationSeconds":172},"previous":null,"daily":[{"day":"2026-11-25","sessions":2,"pageViews":3,"visitors":2,"leads":1},{"day":"2026-11-26","sessions":1,"pageViews":1,"visitors":1,"leads":0}],"events":{"formStarts":1,"leads":1,"callClicks":1,"textClicks":1},"hourly":[{"hour":0,"value":0},{"hour":1,"value":0},{"hour":2,"value":0},{"hour":3,"value":0},{"hour":4,"value":0},{"hour":5,"value":0},{"hour":6,"value":0},{"hour":7,"value":0},{"hour":8,"value":0},{"hour":9,"value":0},{"hour":10,"value":3},{"hour":11,"value":0},{"hour":12,"value":0},{"hour":13,"value":0},{"hour":14,"value":0},{"hour":15,"value":0},{"hour":16,"value":0},{"hour":17,"value":0},{"hour":18,"value":0},{"hour":19,"value":0},{"hour":20,"value":0},{"hour":21,"value":0},{"hour":22,"value":0},{"hour":23,"value":0}],"referrers":[{"key":"direct","value":1},{"key":"search","value":1},{"key":"social","value":1}],"referrerHosts":[{"key":"google.com","value":1},{"key":"l.facebook.com","value":1}],"campaigns":[],"countries":[],"regions":[],"cities":[],"devices":[{"key":"Mobile","value":2},{"key":"Desktop","value":1}],"browsers":[{"key":"Safari","value":2},{"key":"Chrome","value":1}],"operatingSystems":[{"key":"iOS","value":2},{"key":"Windows","value":1}],"topPages":[{"key":"/","value":1},{"key":"/about","value":1},{"key":"/contact","value":1},{"key":"/situations/inherited-property","value":1}],"entryPages":[{"key":"/","value":1},{"key":"/about","value":1},{"key":"/situations/inherited-property","value":1}],"exitPages":[{"key":"/about","value":1},{"key":"/contact","value":1},{"key":"/situations/inherited-property","value":1}]}');

test('files in the current format (1) still load and report exactly as before; what they lack is zero', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hbh-analytics-v1-'));
  const clock = { t: Date.parse('2026-11-26T19:00:00Z') };
  let store;
  try {
    mkdirSync(join(dir, 'days'), { recursive: true });
    writeFileSync(join(dir, 'days', '2026-11-25.json'), V1_DAY);
    writeFileSync(join(dir, 'live.json'), V1_LIVE);
    writeFileSync(join(dir, 'meta.json'), '{"version":1,"since":"2026-11-25"}\n');
    store = openAnalyticsStore({ dir, secret: 'fixture-secret-0123456789abcdef0123', now: () => clock.t, flushIntervalMs: 0 });
    const a = store.query({ days: 2 });
    for (const [key, value] of Object.entries(V1_REPLY)) assert.deepEqual(a[key], value, key);
    assert.equal(a.paidSessions, 0);
    assert.equal(a.returning.sessions, 0);
    assert.deepEqual(a.tools, []);
    assert.deepEqual(a.speed.pages, []);
    assert.equal(a.funnel.all.sessions, 1, 'only the session still in live.json is in the funnel');
    assert.equal(a.funnel.all.sent, 0);
    assert.deepEqual(a.pages.find((p) => p.path === '/about'), {
      path: '/about', views: 1, entrances: 1, exits: 1, bounces: 1, timedViews: 0, activeSeconds: 0, avgActiveSeconds: 0, medianActiveSeconds: 0,
      scroll: { 25: 0, 50: 0, 75: 0, 100: 0 }, leadSessions: 0, leads: 0, calls: 0, texts: 0,
    }, 'a format-1 page view has its time in the totals, not per page');
    // The open format-1 session goes on, and the day it belongs to is compacted in format 2.
    store.record({ sid: '33333333-3333-4333-8333-333333333333', type: 'heartbeat', path: '/about', pageToken: '44444444-aaaa-4aaa-8aaa-aaaaaaaaaaaa', durationSeconds: 20 }, { ip: '198.51.100.1', userAgent: UA.iphone });
    clock.t += DAY_MS;
    const b = store.query({ days: 3 });
    assert.deepEqual(b.daily.map((d) => d.sessions), [2, 1, 0]);
    assert.equal(b.totals.totalDurationSeconds, 160 + 20);
    assert.equal(JSON.parse(readFileSync(join(dir, 'days', '2026-11-26.json'), 'utf8')).version, 2);
  } finally { store?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('bounded growth: 5,000 distinct campaign labels, paths and time zones in one day', () => {
  const ctx = setup();
  try {
    const { store } = ctx;
    const zones = Intl.supportedValuesOf('timeZone');
    for (let i = 0; i < 5000; i += 1) {
      const path = `/p-${i}`;
      session(store, { ip: `10.${i >> 8}.${i & 255}.9`, start: { referrerType: 'referral', referrerHost: `site${i}.example`, utm: { source: `s${i}`, medium: `m${i}`, campaign: `c${i}` }, tz: i % 2 ? zones[i % zones.length] : `Zone/Made_Up_${i}`, lang: 'en', visit: '1', sinceFirst: '0' }, pages: [
        { path, beats: [{ durationSeconds: 30, scroll: 50, errors: 1, speed: { lcp: 2000 + i, inp: 100, cls: 10 }, events: [ev('form_view'), ev('tool', 'checklist'), ev('phone', 'body')] }] },
      ] });
    }
    store.flush();
    const live = statSync(join(ctx.dir, 'live.json')).size;
    const a = store.query({ days: 1 });
    assert.equal(a.totals.sessions, 5000);
    assert.ok(a.timezones.length <= 25 && a.timezones.every(({ key }) => zones.includes(key)), 'only real time zones');
    assert.equal(a.topPages.find((p) => p.key === '(other)')?.value, 3000, 'paths beyond the first 2,000 of a day are "(other)"');
    ctx.clock.t += DAY_MS;
    store.flush();
    const dayFile = join(ctx.dir, 'days', '2026-11-25.json');
    const size = statSync(dayFile).size;
    const day = JSON.parse(readFileSync(dayFile, 'utf8'));
    for (const [key, max] of [['campaigns', 101], ['timezones', 101], ['pageStats', 101], ['sourceLanding', 101], ['speed', 51], ['scriptErrors', 51], ['referrerHosts', 100], ['pages', 100]]) {
      assert.ok(Object.keys(day[key]).length <= max, `${key}: ${Object.keys(day[key]).length} kept`);
    }
    assert.equal(day.campaigns['(other)'], 4900, 'the rest is added up, not lost');
    assert.equal(day.pageStats['(other)'].views, 4900);
    // Stated sizes: the live day under 800 bytes a session; a finished day under 64 KB however many labels it saw.
    assert.ok(live < 5000 * 800, `live.json is ${live} bytes`);
    assert.ok(size < 64 * 1024, `the day file is ${size} bytes`);
    console.log(`bounded growth: live.json ${live} bytes for 5000 sessions, days/2026-11-25.json ${size} bytes`);
  } finally { ctx.done(); }
});

test('the fixed lists match the site: Kern County ZIP codes, the form\'s situations, the routes', () => {
  const script = readFileSync(new URL('../static/script.js', import.meta.url), 'utf8');
  const browser = new RegExp(/const KERN_ZIP = \/(.+)\/;/.exec(script)[1]);
  assert.equal(browser.source, KERN_ZIP.source, 'the same list as static/script.js');
  for (let n = 0; n < 100000; n += 1) {
    const zip = String(n).padStart(5, '0');
    if (browser.test(zip) !== KERN_ZIP.test(zip)) assert.fail(zip);
  }
  const tracker = readFileSync(new URL('../static/analytics.js', import.meta.url), 'utf8');
  const map = new Function(`return {${/const SITUATIONS = \{([\s\S]*?)\};/.exec(tracker)[1]}}`)();
  assert.deepEqual(Object.keys(map), formSituations, 'static/analytics.js maps every situation of the form');
  assert.deepEqual([...new Set(Object.values(map))].sort(), [...SITUATIONS].sort());
  for (const route of [...playbookRoutes.map((r) => r.route), ...handoffTools.map((t) => t.route), ...inquiryPages.map((p) => p.route)]) assert.ok(ROUTES.includes(route), route);
  for (const tool of ['net_sheet_result', 'net_sheet_print', 'which_path_result', 'checklist', 'deadlines', 'handoff_text', 'handoff_email', 'estimator']) assert.ok(TOOLS.includes(tool));
});

test('the journey is rebuilt field by field, never kept as received, and capped at 4 KB', () => {
  const raw = JSON.stringify({
    landing: '/situations/inherited-property?email=jane%40example.com#top', title: 'Private page title', name: 'Jane Doe',
    arrival: { type: 'search', host: 'www.Google.com', source: 'Google', medium: 'cpc', campaign: 'Spring Sale!', paid: true, gclid: 'CanaryGclid', phone: '6615550100' },
    lang: 'en', tz: 'America/Los_Angeles', visit: '2', sinceFirst: '1-7',
    pages: [{ path: '/', seconds: 41, title: 'Home' }, { path: '/hq', seconds: 3 }, { path: '/123 Main St', seconds: 9 }, { path: '/contact', seconds: 99999 }, 'junk'],
    tools: ['net_sheet_result', 'secret_tool', 'net_sheet_result'], secondsToSend: 412.4, formSeconds: -3, address: '12 Synthetic Rd',
  });
  const j = cleanJourney(raw);
  assert.deepEqual(j, {
    version: 1, landing: '/situations/inherited-property',
    arrival: { type: 'search', host: 'google.com', source: 'google', medium: 'cpc', paid: true },
    lang: 'en', tz: 'America/Los_Angeles', visit: '2', sinceFirst: '1-7',
    pages: [{ path: '/', seconds: 41 }, { path: '(other)', seconds: 9 }, { path: '/contact', seconds: 1800 }],
    tools: ['net_sheet_result'], secondsToSend: 412, formSeconds: 0,
  });
  const text = JSON.stringify(j);
  for (const s of ['email', 'Private', 'Jane', 'CanaryGclid', '6615550100', 'Synthetic', 'secret_tool', 'Spring', '#top']) assert.ok(!text.includes(s), s);
  for (const bad of [undefined, null, 42, { landing: '/' }, '{not json', '[]', JSON.stringify({ landing: '/hq' }), JSON.stringify({ arrival: {} }), 'x'.repeat(20000)]) assert.equal(cleanJourney(bad), null, String(bad).slice(0, 20));
  const long = cleanJourney(JSON.stringify({ landing: '/', pages: Array.from({ length: 40 }, (_, i) => ({ path: `/${String(i).padStart(3, '0')}${'a'.repeat(200)}`, seconds: i })) }));
  assert.ok(Buffer.byteLength(JSON.stringify(long)) <= JOURNEY_MAX_BYTES);
  assert.ok(long.pages.length < 30 && long.pages.at(-1).seconds === 39, 'at most 30 pages, and the oldest go first');
  const direct = cleanJourney(JSON.stringify({ landing: '/', arrival: { type: 'direct', host: 'evil.example' } }));
  assert.deepEqual(direct.arrival, { type: 'direct', paid: false }, 'no host for a direct visit');
});
