// First-party site analytics kept on this server: the default anywhere but Vercel. ANALYTICS_STORE=shared (or
// running on Vercel without ANALYTICS_STORE=local) makes api/track.js forward to the shared collector instead, and
// nothing here runs. Plain Node (18 and 22), no dependencies, one process.
//
// ---------- On disk ----------
//
// The folder is ANALYTICS_DIR, else $STATE_DIRECTORY/analytics (systemd's StateDirectory=), else ./.data/analytics.
//
//   secret                 64 hex digits, mode 0600. Keys the visitor hash. Only created when ANALYTICS_SECRET is unset.
//   meta.json              { "version": 1, "since": "2026-11-27" }  the first day this folder recorded.
//   live.json              the current day in detail (below). Rewritten every few seconds while it changes, and on shutdown.
//   days/YYYY-MM-DD.json   one finished day as counters only (below). Written once when the day is compacted.
//
// Every file is written to a temporary file in the same folder and then renamed over the old one, so a reader or a
// crash never sees half a file. Leftover temporary files are removed at start.
//
// live.json (format 2)
//   { "version": 2, "day": "2026-11-27",
//     "pages": { "/": 41, "/contact": 3 },              page views per path
//     "counters": { "tools", "clicks", "situations", "routes", "actions", "zips",    day counters fed by the
//                   "calls", "texts", "notFound" },     browser's batched events (keys from the fixed lists below;
//                                                       calls/texts/notFound are keyed by path)
//     "sessions": { "<session id from the browser>": {
//         "visitor": "3f9c0a7d1e2b4c5d",              first 16 hex digits of HMAC-SHA256(secret, "call_harbison:<day>:<ip>")
//         "start": 1764259200000,                     time of the first event seen (ms)
//         "referrer": "search", "referrerHost": "google.com",
//         "device": "Mobile", "browser": "Safari", "os": "iOS",   from the user agent, which is then dropped
//         "entry": "/", "exit": "/contact", "pageViews": 2,
//         "views": { "<page token>": [path, seconds, scroll, errors, lcp, inp, cls] },  one per page view, in order:
//                                                     active seconds (running maximum, null until reported), deepest
//                                                     scroll 0/25/50/75/100, script errors, then LCP ms, INP ms and
//                                                     CLS × 1000 (null when not reported)
//         "events": ["lead_form_start"],              funnel steps reached in this session, each at most once
//         "lead": "/contact",                         the page a lead was sent from (null if none)
//         "steps": ["view", "1", "2", "submit"],      form progress: seen, steps completed, submitted
//         "errs": ["address"],                        form error groups met
//         "utm": ["google", "cpc", "spring_sale"],    campaign labels (source, medium, campaign; null for one not given)
//         "paid": true, "lang": "en", "tz": "America/Los_Angeles", "visit": "2", "since": "1-7",
//         "n": 12 } } }                               batched events accepted from this session
//
// days/YYYY-MM-DD.json (format 2)
//   { "version": 2, "day", "sessions", "visitors", "pageViews", "durationSeconds",
//     "durations": [ sessions per DURATION_BUCKETS entry ],  for a median across days
//     "hours": [ 24 session counts by starting hour ],
//     "events": { "formStarts", "leads", "callClicks", "textClicks" },  sessions that reached each step
//     "referrers", "referrerHosts", "devices", "browsers", "operatingSystems", "pages", "entryPages", "exitPages":
//       { key: count }, the largest 100 of each
//     "paidSessions": n,
//     "campaigns", "languages", "timezones", "tools", "clicks", "situations", "routes", "actions": { key: count },
//       the largest 100 of each, "zips" the largest 200, "scriptErrors" and "notFound" (by path) the largest 50;
//       the rest of each is added up under "(other)"
//     "returning": { "visits", "sinceFirst", "leadVisits", "leadSinceFirst": { bucket: sessions } },
//     "pageStats": { path: { views, entrances, exits, bounces, timed, seconds, durations: [15], scroll: [4],
//                    leadSessions, leads, calls, texts } }, the 100 most viewed, the rest added up under "(other)"
//     "funnel": { "all": block, "byDevice": { device: block }, "bySource": { arrival type: block } }
//       block = { sessions, seen, started, step1, step2, step3, submitted, sent, errors: { group: sessions } }
//     "sourceLanding": { "type|label|landing page": [sessions, leads] }, the largest 100, the rest under "(other)"
//     "speed": { path: { "lcp": [counts], "inp": [counts], "cls": [counts] } }, per SPEED bucket, the 50 pages with
//       the most samples, the rest under "(other)" }
//
// Format 1 files (written before the detailed statistics) still load: every counter they lack is zero. A format-1
// live.json keeps its sessions; their page views have no path, so they count in the totals but not per page.
//
// ---------- The day rule ----------
//
// Days and hours are calendar days in America/Los_Angeles. The first event, query or timer tick (every few seconds)
// that finds live.json belongs to an earlier day summarises that day into days/<day>.json and starts live.json again,
// empty, for the new day. A server that was down over midnight does the same when it starts. So session ids, page
// tokens and visitor hashes never outlive their day; the counters stay for as long as the files exist.
//
// ---------- Never stored ----------
//
// IP addresses, user-agent strings, query strings, fragments, page titles, form fields, click identifiers (gclid and
// its relatives: only the fact that one was present) and anything that follows a browser from one visit to the next
// (the browser keeps its own visit count and reports a bucket, never a number or a date). Paths are cut at "?" and
// "#", capped at 300 characters, never /hq or /api, and a path with characters no page of this site uses (an address
// typed into the address bar that lands on the 404 page, for example) is counted as "(other)". Every other value
// comes from a fixed list or a strict pattern (below); anything else is dropped without an error.
//
// ---------- What the browser may send (static/analytics.js; api/track.js checks it, record() checks it again) ----------
//
//   start      + utm { source, medium, campaign }: each lower-case ^[a-z0-9_.-]{1,40}$; paid: true when the landing
//                URL carried a click identifier; lang: 2 letters; tz: an IANA time zone this server knows (stored in
//                its canonical spelling); visit: VISIT_BUCKETS; sinceFirst: SINCE_FIRST_BUCKETS
//   heartbeat  + scroll: SCROLL_DEPTHS; errors: 0-50 (running count for the page); speed { lcp, inp, cls } (taken
//                once per page view); events: up to 50 of BATCHED_EVENTS as { name, value }
//   event      name: EVENT_NAMES only, as before (sent at once, not batched)
// A session may add at most 200 batched events in a day.
//
// ---------- Counting ----------
//
// A session is a browser session id (sessionStorage, renewed after 30 idle minutes). It belongs to the day of its
// first event; one that runs past midnight starts again on the new day, as in Google Analytics. A session's time is
// the sum over its page views of the largest running total each sent, capped at 1800 seconds. Average time counts
// every session, including those with no recorded time. Visitors are distinct hashes per day; a range adds the days.
// A page that does not exist is counted when its view is reported and server.mjs answered that path with a 404
// shortly before (noteNotFound): so a visitor who opted out, and a robot that runs no script, is never counted.
//
// ---------- The reply of query({ days }): the contract for the HQ panel and the MCP tool ----------
//
// GET /api/hq?action=analytics&site=call_harbison returns it as `analytics`. Every count is a whole number. A
// "ranked list" is [{ key, value }], largest first, zeros left out, at most 25 entries unless said otherwise; a key
// "(other)" adds up what a day file did not keep by name. Lists and blocks cover the whole range (from..to).
//
//   site "call_harbison", source "local", timezone "America/Los_Angeles", generatedAt ISO time,
//   range { from, to: "YYYY-MM-DD" (Bakersfield days, both included), days }
//   totals { sessions, uniqueVisitors (distinct per day, added over days), pageViews, pagesPerSession (2 decimals),
//            avgDurationSeconds, medianDurationSeconds, totalDurationSeconds }
//   previous { sessions, uniqueVisitors, pageViews, leads } for the same number of days just before, or null
//   daily [{ day, sessions, pageViews, visitors, leads }] every day in the range, zeros included
//   events { formStarts, leads, callClicks, textClicks }: sessions that reached each
//   hourly [{ hour 0-23, value: sessions starting that hour }]
//   referrers, referrerHosts, devices, browsers, operatingSystems, topPages, entryPages, exitPages: ranked lists
//   countries, regions, cities: [] (never known here)
//   campaigns: ranked list, key "source / medium / campaign" ("(none)" for a label not given): sessions
//   paidSessions: sessions whose landing URL carried an ad click identifier
//   languages: ranked list, key the browser's 2-letter language ("en", "es"): sessions
//   timezones: ranked list, key an IANA name ("America/Los_Angeles"): sessions
//   returning {
//     sessions: sessions whose browser reported its visit number (older browsers and earlier days did not)
//     new: of those, first visits; returning: the rest
//     visits { "1", "2", "3-5", "6+" }: sessions by visit number in that browser
//     sinceFirst { "0", "1-7", "8-30", "31+" }: sessions by whole days since that browser's first visit
//     leads { sessions, visits {…}, sinceFirst {…} }: the same, counting only sessions that sent a lead }
//   pages: [{ path, views, entrances (sessions that began there), exits (sessions that ended there), bounces
//            (one-page sessions that began there), timedViews (views that reported a time), activeSeconds (sum),
//            avgActiveSeconds (activeSeconds / timedViews), medianActiveSeconds (estimated from a histogram),
//            scroll { "25", "50", "75", "100": views that reached at least that % of the page },
//            leadSessions (sessions that viewed it and sent a lead), leads (leads sent from this page),
//            calls, texts (taps on call and text links on it) }], at most 50, most viewed first
//   funnel {
//     steps: ["seen", "started", "step1", "step2", "step3", "submitted", "sent"], errorGroups: ERROR_GROUPS
//     all, byDevice { Mobile, Tablet, Desktop }, bySource { paid, campaign, direct, search, social, referral }:
//       block { sessions, seen (the form scrolled into view), started (first step passed), step1, step2, step3
//               (steps completed with Continue: the 3-step form is sent from its step 3, so step3 counts only the
//               4-step family form), submitted, sent (a lead was stored), errors { address, situation, contact,
//               consent, submit: sessions that met an error of that group } }
//     Each step counts the sessions that reached it, so a later step can exceed an earlier one (a step whose event
//     the browser could not send). Days recorded before this version have no funnel: their sessions are not in it.
//     Arrival type: "paid" (ad click identifier), else "campaign" (campaign labels), else the referrer type. }
//   sourceLanding: [{ type (arrival type), label ("source / medium / campaign", else the referring host, else
//                   "(none)"), landing (first page), sessions, leads }], at most 50, most sessions first
//   tools: ranked list of TOOLS: page views where each was used
//   clicks: [{ kind (phone, text, email), place (header, hero, body, footer, bar, form), value }] taps on contact
//           links, at most once per kind and place per page view
//   choices { situations: ranked list of SITUATIONS, routes: ranked list of ROUTES }: page views where each was chosen
//   zips: ranked list (up to 200) of Kern County ZIP codes typed into an address bar or the form's first step
//   actions: ranked list of ACTIONS: page views where each happened (assistant_question: each question)
//   speed {
//     metrics { lcp, inp, cls: { unit ("ms", or "CLS × 1000"), good, poor (Google's thresholds in that unit:
//               good means at most `good`, poor means more than `poor`), buckets (upper bounds) } }
//     site { lcp, inp, cls }: metric over every page
//     pages: [{ path, lcp, inp, cls }], at most 25, most samples first
//     metric = { samples (page views that reported it), good, needsWork, poor (page views in each band),
//                p75 (75th percentile in the metric's unit, estimated from the buckets; null without samples),
//                histogram [count per bucket] } }
//   problems { scriptErrors: ranked list of paths: uncaught script errors (at most 50 per page view),
//              notFound: ranked list (up to 50) of paths that do not exist: their page views }

import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const TIME_ZONE = 'America/Los_Angeles';
export const MAX_SECONDS = 1800;
// Upper bounds in seconds: bucket i holds times in (DURATION_BUCKETS[i - 1], DURATION_BUCKETS[i]]; bucket 0 holds 0.
export const DURATION_BUCKETS = [0, 5, 10, 20, 30, 45, 60, 90, 120, 180, 300, 600, 900, 1200, 1800];
// The funnel steps the browser may report at once, by name only, and the counter each one feeds.
export const EVENT_NAMES = { lead_form_start: 'formStarts', generate_lead: 'leads', phone_click: 'callClicks', text_click: 'textClicks' };

// ---------- The fixed lists ----------

export const VISIT_BUCKETS = ['1', '2', '3-5', '6+'];
export const SINCE_FIRST_BUCKETS = ['0', '1-7', '8-30', '31+'];
export const SCROLL_DEPTHS = [25, 50, 75, 100];
export const FORM_STEPS = ['1', '2', '3'];
// "situation" is a choice step left unanswered (the situation, or the family form's "what would help" step).
export const ERROR_GROUPS = ['address', 'situation', 'contact', 'consent', 'submit'];
export const FUNNEL_STEPS = ['seen', 'started', 'step1', 'step2', 'step3', 'submitted', 'sent'];
export const CLICK_KINDS = ['phone', 'text', 'email'];
export const CLICK_PLACES = ['header', 'hero', 'body', 'footer', 'bar', 'form'];
export const TOOLS = ['net_sheet_result', 'net_sheet_print', 'which_path_result', 'checklist', 'deadlines', 'handoff_text', 'handoff_email', 'estimator'];
// The form's situations (src/content-playbook.mjs formSituations), by a short key; static/analytics.js maps them.
export const SITUATIONS = ['direct', 'repairs', 'inherited', 'vacant', 'tenants', 'deadline', 'listing', 'unsure', 'other'];
export const ROUTES = ['direct', 'listing', 'renovate', 'development', 'not_ready', 'buyer', 'investor', 'home_value', 'both_numbers', 'repair_check', 'relaunch', 'owner_checkin'];
export const ACTIONS = ['offer_flow_open', 'video_play', 'faq_open', 'language_switch', 'out_of_area', 'contact_card', 'assistant_open', 'assistant_question', 'assistant_answer', 'assistant_handoff'];
export const ARRIVAL_TYPES = ['paid', 'campaign', 'direct', 'search', 'social', 'referral'];
export const DEVICES = ['Mobile', 'Tablet', 'Desktop'];
// The same list as KERN_ZIP in static/script.js (test/analytics-store.test.js compares them). Kept twice so the
// browser downloads nothing new.
export const KERN_ZIP = /^(?:933\d\d|932(?:0[356]|1[56]|2[02456]|3[08]|4[0139]|5[01256]|6[38]|76|8[0357])|935(?:0[1245]|1[689]|2[3478]|31|5[456]|6[01]|81|96))(?:-\d{4})?$/;
// Page speed. Bucket i holds values in (buckets[i - 1], buckets[i]] (bucket 0 from 0); a larger value counts as
// `max`. Google's bands: good is at most `good`, poor is more than `poor`, needs work is between.
export const SPEED = {
  lcp: { unit: 'ms', good: 2500, poor: 4000, max: 20000, buckets: [500, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 5000, 6000, 8000, 10000, 20000] },
  inp: { unit: 'ms', good: 200, poor: 500, max: 5000, buckets: [50, 100, 150, 200, 250, 300, 400, 500, 750, 1000, 2000, 5000] },
  cls: { unit: 'CLS × 1000', good: 100, poor: 250, max: 5000, buckets: [25, 50, 75, 100, 150, 200, 250, 350, 500, 1000, 5000] },
};
// The batched events a heartbeat may carry: name -> allowed values (null: no value; "zip": a Kern County ZIP).
export const BATCHED_EVENTS = {
  form_view: null, form_step: FORM_STEPS, form_submit: null, form_error: ERROR_GROUPS,
  phone: CLICK_PLACES, text: CLICK_PLACES, email: CLICK_PLACES,
  tool: TOOLS, situation: SITUATIONS, route: ROUTES, action: ACTIONS, address_started: 'zip',
};
export const JOURNEY_MAX_BYTES = 4096;
export const JOURNEY_MAX_PAGES = 30;

const VERSION = 2;
const FLUSH_MS = 5000;
const OTHER = '(other)';
const NONE = '(none)';
const TYPES = ['start', 'pageview', 'heartbeat', 'end', 'event'];
const REFERRER_TYPES = ['direct', 'search', 'social', 'referral'];
const COUNTS = ['referrers', 'referrerHosts', 'devices', 'browsers', 'operatingSystems', 'pages', 'entryPages', 'exitPages'];
// Counters added in format 2, and how many of each a day file keeps by name (the rest under "(other)").
const KEPT = { campaigns: 100, languages: 100, timezones: 100, tools: 100, clicks: 100, situations: 100, routes: 100, actions: 100, zips: 200, scriptErrors: 50, notFound: 50 };
const LIVE_COUNTERS = ['tools', 'clicks', 'situations', 'routes', 'actions', 'zips', 'calls', 'texts', 'notFound'];
const STEP_MARKS = ['view', ...FORM_STEPS, 'submit'];
const SID = /^[a-f0-9-]{36}$/;
const HOST = /^[a-z0-9.-]{1,253}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LABEL = /^[a-z0-9_.-]{1,40}$/;
const ZONE = /^[A-Za-z][A-Za-z0-9_+\-/]{0,39}$/;
const MAX_ERRORS = 50;
const MAX_JOURNEY_SECONDS = 86400;
const NOT_FOUND_MS = 10 * 60e3;
// Bounds that keep one busy or hostile day small in memory and on disk.
const LIMITS = {
  sessionsPerDay: 20000, sessionsPerVisitor: 200, pathsPerDay: 2000, pagesPerSession: 200, keptPerCounter: 100, listed: 25,
  detailPathsPerDay: 300, eventsPerPost: 50, eventsPerSession: 200, keptPages: 100, keptPairs: 100, keptSpeedPages: 50,
  listedPages: 50, listedPairs: 50, listedZips: 200, listedNotFound: 50, notFoundRemembered: 500,
};

// ---------- Settings ----------

// ANALYTICS_STORE=local or =shared decides. Unset: local, except on Vercel (VERCEL is set there), where it is shared.
export function isLocalAnalytics(env = process.env) {
  const store = String(env.ANALYTICS_STORE || '').trim();
  if (store === 'local') return true;
  if (store === 'shared') return false;
  return !env.VERCEL;
}

// What the HQ panel can show: null means not configured.
export function analyticsSources(env = process.env) {
  const shared = env.CRM_INGEST_SECRET ? 'shared' : null;
  return { call_harbison: isLocalAnalytics(env) ? 'local' : shared, harbison_standard: shared };
}

export function analyticsDir(env = process.env) {
  if (env.ANALYTICS_DIR) return resolve(env.ANALYTICS_DIR);
  const state = String(env.STATE_DIRECTORY || '').split(':')[0];
  return state ? join(state, 'analytics') : resolve('.data', 'analytics');
}

// ---------- Days in the business's time zone ----------

let zoned;
export function zonedParts(ms) {
  zoned ||= new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  const p = {};
  for (const { type, value } of zoned.formatToParts(new Date(ms))) p[type] = value;
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}

export function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

const daysFrom = (from, count) => Array.from({ length: count }, (_, i) => addDays(from, i));

// ---------- What a request may contribute ----------

export function cleanPath(raw) {
  if (typeof raw !== 'string') return null;
  const path = raw.split(/[?#]/)[0].slice(0, 300);
  if (!path.startsWith('/') || path.startsWith('//') || /^\/(hq|api)(\/|$)/i.test(path)) return null;
  return /^\/[A-Za-z0-9/._~-]*$/.test(path) ? path : OTHER;
}

// A path read back from a file: one cleanPath would give, or "(other)".
const pathKey = (p) => (typeof p === 'string' && (p === OTHER || cleanPath(p) === p) ? p : null);

export const cleanLabel = (v) => {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return LABEL.test(s) ? s : null;
};

// [source, medium, campaign], each a label or null; null when none is given.
export function cleanUtm(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const parts = Array.isArray(raw) ? raw : [raw.source, raw.medium, raw.campaign];
  const out = [0, 1, 2].map((i) => cleanLabel(parts[i]));
  return out.some(Boolean) ? out : null;
}
const utmObject = (utm) => Object.fromEntries(['source', 'medium', 'campaign'].map((k, i) => [k, utm[i]]).filter(([, v]) => v));

export const cleanLang = (v) => (typeof v === 'string' && /^[a-z]{2}$/i.test(v) ? v.toLowerCase() : null);

// A time zone this server's Intl knows, in its canonical spelling: a fixed list of a few hundred names.
const zones = new Map();
export function cleanTimeZone(v) {
  if (typeof v !== 'string' || !ZONE.test(v)) return null;
  if (zones.has(v)) return zones.get(v);
  let zone = null;
  try { zone = new Intl.DateTimeFormat('en-US', { timeZone: v }).resolvedOptions().timeZone; } catch {}
  if (typeof zone !== 'string' || !ZONE.test(zone)) zone = null;
  if (zones.size < 2000) zones.set(v, zone);
  return zone;
}

export const isKernZip = (v) => typeof v === 'string' && /^\d{5}$/.test(v) && KERN_ZIP.test(v);
const oneOf = (list, v) => (list.includes(v) ? v : null);
const whole = (v, max) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.round(v))) : null);

export function cleanSpeed(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const [key, spec] of Object.entries(SPEED)) {
    const n = whole(raw[key], spec.max);
    if (n !== null) out[key] = n;
  }
  return Object.keys(out).length ? out : null;
}

export function cleanBatchedEvent(e) {
  if (!e || typeof e !== 'object' || typeof e.name !== 'string' || !Object.hasOwn(BATCHED_EVENTS, e.name)) return null;
  const rule = BATCHED_EVENTS[e.name];
  if (rule === null) return { name: e.name };
  const value = typeof e.value === 'string' ? e.value : '';
  return (rule === 'zip' ? isKernZip(value) : rule.includes(value)) ? { name: e.name, value } : null;
}

// The fields of one /api/track post beyond the original ones, each checked against its list or pattern. Anything
// else is left out.
export function cleanReport(body = {}) {
  const out = {};
  if (!body || typeof body !== 'object') return out;
  const utm = cleanUtm(body.utm);
  if (utm) out.utm = utmObject(utm);
  if (body.paid === true) out.paid = true;
  const lang = cleanLang(body.lang);
  if (lang) out.lang = lang;
  const tz = cleanTimeZone(body.tz);
  if (tz) out.tz = tz;
  const visit = oneOf(VISIT_BUCKETS, body.visit);
  if (visit) out.visit = visit;
  const since = oneOf(SINCE_FIRST_BUCKETS, body.sinceFirst);
  if (since) out.sinceFirst = since;
  if (SCROLL_DEPTHS.includes(body.scroll)) out.scroll = body.scroll;
  const errors = whole(body.errors, MAX_ERRORS);
  if (errors) out.errors = errors;
  const speed = cleanSpeed(body.speed);
  if (speed) out.speed = speed;
  const events = Array.isArray(body.events) ? body.events.slice(0, LIMITS.eventsPerPost).map(cleanBatchedEvent).filter(Boolean) : [];
  if (events.length) out.events = events;
  return out;
}

// ---------- The visit attached to a lead (api/leads.js) ----------
//
// static/analytics.js builds it in the browser and static/script.js sends it with the form as `journey`, a JSON
// string. It is rebuilt here field by field; the string as received is never kept. Stored in leads.journey (jsonb):
//   { version: 1,
//     landing: "/situations/inherited-property",          first page of the visit
//     arrival: { type: "search" (direct, search, social, referral), host: "google.com" (not for direct),
//                source, medium, campaign (labels, each only when given), paid: true when an ad click id was present },
//     lang: "en", tz: "America/Los_Angeles", visit: "2", sinceFirst: "1-7",   each only when known
//     pages: [{ path, seconds }],                          pages viewed in order, active seconds each (the last 30)
//     tools: ["net_sheet_result"],                         TOOLS used during the visit
//     secondsToSend: 412,                                  from the first page to sending the form
//     formSeconds: 95 }                                    from the form's first step to sending (when known)
// At most JOURNEY_MAX_BYTES as JSON: the oldest pages are dropped first. null when nothing usable was sent.
export function cleanJourney(raw) {
  if (typeof raw !== 'string' || raw.length > 4 * JOURNEY_MAX_BYTES) return null;
  let j;
  try { j = JSON.parse(raw); } catch { return null; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const landing = cleanPath(j.landing);
  if (!landing) return null;
  const a = j.arrival && typeof j.arrival === 'object' ? j.arrival : {};
  const type = oneOf(REFERRER_TYPES, a.type) || 'direct';
  const arrival = { type };
  const host = typeof a.host === 'string' ? a.host.toLowerCase().replace(/^www\./, '') : '';
  if (type !== 'direct' && HOST.test(host)) arrival.host = host;
  const utm = cleanUtm(a);
  if (utm) Object.assign(arrival, utmObject(utm));
  arrival.paid = a.paid === true;
  const out = { version: 1, landing, arrival };
  const lang = cleanLang(j.lang);
  if (lang) out.lang = lang;
  const tz = cleanTimeZone(j.tz);
  if (tz) out.tz = tz;
  const visit = oneOf(VISIT_BUCKETS, j.visit);
  if (visit) out.visit = visit;
  const since = oneOf(SINCE_FIRST_BUCKETS, j.sinceFirst);
  if (since) out.sinceFirst = since;
  out.pages = (Array.isArray(j.pages) ? j.pages.slice(-JOURNEY_MAX_PAGES) : [])
    .map((p) => (p && typeof p === 'object' ? { path: cleanPath(p.path), seconds: whole(p.seconds, MAX_SECONDS) ?? 0 } : null))
    .filter((p) => p && p.path);
  out.tools = TOOLS.filter((t) => Array.isArray(j.tools) && j.tools.includes(t));
  const toSend = whole(j.secondsToSend, MAX_JOURNEY_SECONDS);
  if (toSend !== null) out.secondsToSend = toSend;
  const inForm = whole(j.formSeconds, MAX_JOURNEY_SECONDS);
  if (inForm !== null) out.formSeconds = inForm;
  const size = () => Buffer.byteLength(JSON.stringify(out));
  while (size() > JOURNEY_MAX_BYTES && out.pages.length) out.pages.shift();
  return size() <= JOURNEY_MAX_BYTES ? out : null;
}

// ---------- Pages that do not exist (server.mjs) ----------

// Paths server.mjs answered with a 404 in the last few minutes: in memory only, never on disk. A page view of one
// of them, reported by the visitor's own browser, is then counted as a page not found.
const notFoundPaths = new Map(); // path -> until (ms)
export function noteNotFound(raw, now = Date.now()) {
  const path = cleanPath(raw);
  if (!path) return false;
  notFoundPaths.delete(path);
  notFoundPaths.set(path, now + NOT_FOUND_MS);
  while (notFoundPaths.size > LIMITS.notFoundRemembered) notFoundPaths.delete(notFoundPaths.keys().next().value);
  return true;
}
const wasNotFound = (path, now = Date.now()) => {
  const until = notFoundPaths.get(path);
  if (until === undefined) return false;
  if (until >= now) return true;
  notFoundPaths.delete(path);
  return false;
};

// ---------- Robots and devices ----------

const ROBOT = /(?<!cu)bot\b|crawl|spider|slurp|scraper|headless|lighthouse|pagespeed|gtmetrix|pingdom|uptime|monitor|preview|externalhit|externalagent|embedly|feedfetcher|mediapartners|google-|googleother|apis-google|whatsapp|curl\/|wget\/|python|go-http|java\/|okhttp|axios|node-fetch|undici|libwww|httpclient|phantomjs|selenium|puppeteer|playwright/i;

// A handful of categories each, "Other" for the rest. iPads that ask for desktop pages are counted as desktops.
export function classifyUserAgent(raw) {
  const ua = String(raw || '').slice(0, 500);
  if (ua.length < 12 || ROBOT.test(ua)) return { robot: true };
  const device = /ipad|tablet|kindle|silk\/|playbook|android(?!.*mobile)/i.test(ua) ? 'Tablet'
    : /mobi|iphone|ipod|android|windows phone|blackberry|opera mini/i.test(ua) ? 'Mobile' : 'Desktop';
  const browser = /FBAN|FBAV|FB_IAB|Instagram|TikTok|musical_ly|Snapchat|BytedanceWebview/i.test(ua) ? 'In-app browser'
    : /Edg(e|A|iOS)?\//.test(ua) ? 'Edge'
      : /SamsungBrowser\//.test(ua) ? 'Samsung Internet'
        : /OPR\/|OPiOS\/|Opera/.test(ua) ? 'Opera'
          : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox'
            : /Chrome\/|CriOS\/|Chromium\//.test(ua) ? 'Chrome'
              : /Safari\//.test(ua) && /Version\/|iPhone|iPad|Macintosh/.test(ua) ? 'Safari' : 'Other';
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /Android/.test(ua) ? 'Android'
      : /CrOS/.test(ua) ? 'ChromeOS'
        : /Windows/.test(ua) ? 'Windows'
          : /Macintosh|Mac OS X/.test(ua) ? 'macOS'
            : /Linux/.test(ua) ? 'Linux' : 'Other';
  return { robot: false, device, browser, os };
}

const visitorHash = (secret, day, ip) => createHmac('sha256', secret).update(`call_harbison:${day}:${ip || 'unknown'}`).digest('hex').slice(0, 16);

// ---------- Files ----------

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const fd = openSync(tmp, 'w', 0o600);
    try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

function readText(file) {
  try { return readFileSync(file, 'utf8'); } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function removeTemporaryFiles(...dirs) {
  for (const dir of dirs) for (const name of readdirSync(dir)) if (name.endsWith('.tmp')) { try { unlinkSync(join(dir, name)); } catch {} }
}

function readOrCreateSecret(dir) {
  const file = join(dir, 'secret');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existing = (readText(file) || '').trim();
    if (existing.length >= 32) { try { chmodSync(file, 0o600); } catch {} return existing; }
    try {
      const fd = openSync(file, existing ? 'w' : 'wx', 0o600);
      try { writeSync(fd, `${randomBytes(32).toString('hex')}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  return (readText(file) || '').trim();
}

// ---------- Counters ----------

const bump = (map, key, n = 1) => { if (key) map.set(key, (map.get(key) || 0) + n); };
// For counters keyed by path during the day: a path beyond the first few hundred is counted as "(other)".
const bumpPath = (map, path, n = 1) => bump(map, map.has(path) || map.size < LIMITS.detailPathsPerDay ? path : OTHER, n);
const count = (n) => (Number.isFinite(n) && n > 0 ? Math.round(n) : 0);
const zeros = (n) => Array(n).fill(0);
const keyed = (list) => Object.fromEntries(list.map((k) => [k, 0]));
const total = (values) => values.reduce((a, b) => a + b, 0);
const entriesOf = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.entries(o) : []);
const bucketOf = (seconds) => { const i = DURATION_BUCKETS.findIndex((top) => seconds <= top); return i === -1 ? DURATION_BUCKETS.length - 1 : i; };
const speedBucket = (key, value) => { const { buckets } = SPEED[key]; const i = buckets.findIndex((top) => value <= top); return i === -1 ? buckets.length - 1 : i; };

const emptyPage = () => ({ views: 0, entrances: 0, exits: 0, bounces: 0, timed: 0, seconds: 0, durations: zeros(DURATION_BUCKETS.length), scroll: zeros(SCROLL_DEPTHS.length), leadSessions: 0, leads: 0, calls: 0, texts: 0 });
const PAGE_NUMBERS = ['views', 'entrances', 'exits', 'bounces', 'timed', 'seconds', 'leadSessions', 'leads', 'calls', 'texts'];
const emptyBlock = () => ({ sessions: 0, ...keyed(FUNNEL_STEPS), errors: keyed(ERROR_GROUPS) });
const emptyFunnel = () => ({ all: emptyBlock(), byDevice: Object.fromEntries(DEVICES.map((d) => [d, emptyBlock()])), bySource: Object.fromEntries(ARRIVAL_TYPES.map((t) => [t, emptyBlock()])) });
const RETURNING = { visits: VISIT_BUCKETS, sinceFirst: SINCE_FIRST_BUCKETS, leadVisits: VISIT_BUCKETS, leadSinceFirst: SINCE_FIRST_BUCKETS };
const emptyReturning = () => Object.fromEntries(Object.entries(RETURNING).map(([k, list]) => [k, keyed(list)]));
const emptySpeed = () => Object.fromEntries(Object.entries(SPEED).map(([k, spec]) => [k, zeros(spec.buckets.length)]));

function emptySummary(day) {
  const s = { day, sessions: 0, visitors: 0, pageViews: 0, durationSeconds: 0, durations: zeros(DURATION_BUCKETS.length), hours: zeros(24), events: {}, paidSessions: 0 };
  for (const key of Object.values(EVENT_NAMES)) s.events[key] = 0;
  for (const key of [...COUNTS, ...Object.keys(KEPT)]) s[key] = new Map();
  s.returning = emptyReturning();
  s.pageStats = new Map();
  s.funnel = emptyFunnel();
  s.sourceLanding = new Map();
  s.speed = new Map();
  return s;
}

const campaignKey = (utm) => utm.map((v) => v || NONE).join(' / ');
// How a session arrived: an ad click first, then campaign labels, then where the browser came from.
function arrivalOf(row) {
  const type = row.paid ? 'paid' : row.utm ? 'campaign' : oneOf(REFERRER_TYPES, row.referrer) || 'direct';
  return { type, label: row.utm ? campaignKey(row.utm) : row.referrerHost || NONE };
}

function sessionSeconds(row) {
  let sum = 0;
  for (const view of Object.values(row.views)) sum += view[1] || 0;
  return Math.min(MAX_SECONDS, Math.round(sum));
}

function addToBlock(block, row) {
  block.sessions += 1;
  const reached = {
    seen: row.steps.includes('view'), started: row.events.includes('lead_form_start'),
    step1: row.steps.includes('1'), step2: row.steps.includes('2'), step3: row.steps.includes('3'),
    submitted: row.steps.includes('submit'), sent: row.events.includes('generate_lead'),
  };
  for (const step of FUNNEL_STEPS) if (reached[step]) block[step] += 1;
  for (const group of row.errs) block.errors[group] += 1;
}

function summarize(state) {
  const s = emptySummary(state.day);
  const visitors = new Set();
  const page = (path) => { let p = s.pageStats.get(path); if (!p) { p = emptyPage(); s.pageStats.set(path, p); } return p; };
  const speedOf = (path) => { let v = s.speed.get(path); if (!v) { v = emptySpeed(); s.speed.set(path, v); } return v; };
  for (const row of state.sessions.values()) {
    const seconds = sessionSeconds(row);
    const lead = row.events.includes('generate_lead');
    s.sessions += 1;
    visitors.add(row.visitor);
    s.pageViews += row.pageViews;
    s.durationSeconds += seconds;
    s.durations[bucketOf(seconds)] += 1;
    s.hours[zonedParts(row.start).hour] += 1;
    bump(s.referrers, row.referrer);
    bump(s.referrerHosts, row.referrerHost);
    bump(s.devices, row.device);
    bump(s.browsers, row.browser);
    bump(s.operatingSystems, row.os);
    bump(s.entryPages, row.entry);
    bump(s.exitPages, row.exit);
    for (const name of row.events) s.events[EVENT_NAMES[name]] += 1;

    if (row.utm) bump(s.campaigns, campaignKey(row.utm));
    if (row.paid) s.paidSessions += 1;
    bump(s.languages, row.lang);
    bump(s.timezones, row.tz);
    if (row.visit) { s.returning.visits[row.visit] += 1; if (lead) s.returning.leadVisits[row.visit] += 1; }
    if (row.since) { s.returning.sinceFirst[row.since] += 1; if (lead) s.returning.leadSinceFirst[row.since] += 1; }

    const viewed = new Set();
    for (const [path, time, scroll, errors, lcp, inp, cls] of Object.values(row.views)) {
      if (!path) continue;
      const p = page(path);
      viewed.add(path);
      if (time !== null) { p.timed += 1; p.seconds += time; p.durations[bucketOf(time)] += 1; }
      SCROLL_DEPTHS.forEach((depth, i) => { if (scroll >= depth) p.scroll[i] += 1; });
      if (errors) bump(s.scriptErrors, path, errors);
      for (const [key, value] of [['lcp', lcp], ['inp', inp], ['cls', cls]]) if (value !== null) speedOf(path)[key][speedBucket(key, value)] += 1;
    }
    if (lead) {
      for (const path of viewed) page(path).leadSessions += 1;
      if (row.lead) page(row.lead).leads += 1;
    }
    if (row.entry) { page(row.entry).entrances += 1; if (row.pageViews === 1) page(row.entry).bounces += 1; }
    if (row.exit) page(row.exit).exits += 1;

    const arrival = arrivalOf(row);
    addToBlock(s.funnel.all, row);
    if (DEVICES.includes(row.device)) addToBlock(s.funnel.byDevice[row.device], row);
    addToBlock(s.funnel.bySource[arrival.type], row);
    const pair = `${arrival.type}|${arrival.label}|${row.entry || NONE}`;
    const pairCounts = s.sourceLanding.get(pair) || [0, 0];
    pairCounts[0] += 1;
    if (lead) pairCounts[1] += 1;
    s.sourceLanding.set(pair, pairCounts);
  }
  s.visitors = visitors.size;
  for (const [path, n] of state.pages) { bump(s.pages, path, n); page(path).views += n; }
  const c = state.counters;
  for (const key of ['tools', 'clicks', 'situations', 'routes', 'actions', 'zips', 'notFound']) for (const [k, n] of c[key]) bump(s[key], k, n);
  for (const [path, n] of c.calls) page(path).calls += n;
  for (const [path, n] of c.texts) page(path).texts += n;
  return s;
}

const byWeight = (weight) => (a, b) => weight(b[1]) - weight(a[1]) || (a[0] < b[0] ? -1 : 1);
const largest = (map, limit) => [...map].filter(([, n]) => n > 0).sort(byWeight((n) => n)).slice(0, limit);

// The `limit` largest entries by `weight`, and everything else (with any "(other)" already there) added into one
// "(other)" entry by `add`.
function folded(map, limit, weight = (n) => n, add = null, empty = null) {
  const list = [...map].filter(([k, v]) => k !== OTHER && weight(v) > 0).sort(byWeight(weight));
  const kept = list.slice(0, limit);
  const rest = list.slice(limit);
  if (!rest.length && !(map.has(OTHER) && weight(map.get(OTHER)) > 0)) return kept;
  if (!add) return [...kept, [OTHER, rest.reduce((sum, [, n]) => sum + n, map.get(OTHER) || 0)]];
  const other = empty();
  if (map.has(OTHER)) add(other, map.get(OTHER));
  for (const [, v] of rest) add(other, v);
  return [...kept, [OTHER, other]];
}

const addArray = (into, from) => from.forEach((n, i) => { into[i] += n; });
function addPage(into, from) {
  for (const key of PAGE_NUMBERS) into[key] += from[key];
  addArray(into.durations, from.durations);
  addArray(into.scroll, from.scroll);
}
const addPair = (into, from) => { into[0] += from[0]; into[1] += from[1]; };
const addSpeed = (into, from) => { for (const key of Object.keys(SPEED)) addArray(into[key], from[key]); };
const speedSamples = (v) => total(Object.keys(SPEED).map((k) => total(v[k])));
function addBlock(into, from) {
  into.sessions += from.sessions;
  for (const step of FUNNEL_STEPS) into[step] += from[step];
  for (const group of ERROR_GROUPS) into.errors[group] += from.errors[group];
}
function addFunnel(into, from) {
  addBlock(into.all, from.all);
  for (const d of DEVICES) addBlock(into.byDevice[d], from.byDevice[d]);
  for (const t of ARRIVAL_TYPES) addBlock(into.bySource[t], from.bySource[t]);
}
function addReturning(into, from) {
  for (const [k, list] of Object.entries(RETURNING)) for (const b of list) into[k][b] += from[k][b];
}

function serializeSummary(s) {
  const out = { version: VERSION, day: s.day, sessions: s.sessions, visitors: s.visitors, pageViews: s.pageViews, durationSeconds: s.durationSeconds, durations: s.durations, hours: s.hours, events: s.events };
  for (const key of COUNTS) out[key] = Object.fromEntries(largest(s[key], LIMITS.keptPerCounter));
  out.paidSessions = s.paidSessions;
  for (const [key, limit] of Object.entries(KEPT)) out[key] = Object.fromEntries(folded(s[key], limit));
  out.returning = s.returning;
  out.pageStats = Object.fromEntries(folded(s.pageStats, LIMITS.keptPages, (p) => p.views * 1e6 + p.entrances + p.timed + p.exits, addPage, emptyPage));
  out.funnel = s.funnel;
  out.sourceLanding = Object.fromEntries(folded(s.sourceLanding, LIMITS.keptPairs, (v) => v[0], addPair, () => [0, 0]));
  out.speed = Object.fromEntries(folded(s.speed, LIMITS.keptSpeedPages, speedSamples, addSpeed, emptySpeed));
  return `${JSON.stringify(out)}\n`;
}

const readCounts = (from, length) => (Array.isArray(from) && from.length === length ? from.map(count) : zeros(length));

function readPage(raw) {
  const p = emptyPage();
  if (!raw || typeof raw !== 'object') return p;
  for (const key of PAGE_NUMBERS) p[key] = count(raw[key]);
  p.durations = readCounts(raw.durations, DURATION_BUCKETS.length);
  p.scroll = readCounts(raw.scroll, SCROLL_DEPTHS.length);
  return p;
}

function readBlock(raw) {
  const b = emptyBlock();
  if (!raw || typeof raw !== 'object') return b;
  b.sessions = count(raw.sessions);
  for (const step of FUNNEL_STEPS) b[step] = count(raw[step]);
  for (const group of ERROR_GROUPS) b.errors[group] = count(raw.errors?.[group]);
  return b;
}

// Any format: a counter the file does not have is zero.
function parseSummary(text, day) {
  const raw = JSON.parse(text);
  const s = emptySummary(day);
  for (const key of ['sessions', 'visitors', 'pageViews', 'durationSeconds']) s[key] = count(raw[key]);
  if (Array.isArray(raw.durations) && raw.durations.length === DURATION_BUCKETS.length) s.durations = raw.durations.map(count);
  if (Array.isArray(raw.hours) && raw.hours.length === 24) s.hours = raw.hours.map(count);
  for (const key of Object.keys(s.events)) s.events[key] = count(raw.events?.[key]);
  for (const key of COUNTS) for (const [k, n] of Object.entries(raw[key] || {})) if (count(n)) s[key].set(k, count(n));
  s.paidSessions = count(raw.paidSessions);
  for (const key of Object.keys(KEPT)) for (const [k, n] of entriesOf(raw[key])) if (count(n) && k.length <= 300) s[key].set(k, count(n));
  for (const [k, list] of Object.entries(RETURNING)) for (const b of list) s.returning[k][b] = count(raw.returning?.[k]?.[b]);
  for (const [path, p] of entriesOf(raw.pageStats)) if (pathKey(path)) s.pageStats.set(path, readPage(p));
  const f = raw.funnel && typeof raw.funnel === 'object' ? raw.funnel : {};
  s.funnel.all = readBlock(f.all);
  for (const d of DEVICES) s.funnel.byDevice[d] = readBlock(f.byDevice?.[d]);
  for (const t of ARRIVAL_TYPES) s.funnel.bySource[t] = readBlock(f.bySource?.[t]);
  for (const [k, v] of entriesOf(raw.sourceLanding)) if (k.length <= 700 && Array.isArray(v)) s.sourceLanding.set(k, [count(v[0]), count(v[1])]);
  for (const [path, v] of entriesOf(raw.speed)) {
    if (!pathKey(path) || !v || typeof v !== 'object') continue;
    s.speed.set(path, Object.fromEntries(Object.entries(SPEED).map(([k, spec]) => [k, readCounts(v[k], spec.buckets.length)])));
  }
  return s;
}

function merge(summaries, day) {
  const sum = emptySummary(day);
  const addInto = (into, key, value, add, empty) => { if (!into.has(key)) into.set(key, empty()); add(into.get(key), value); };
  for (const s of summaries) {
    for (const key of ['sessions', 'visitors', 'pageViews', 'durationSeconds', 'paidSessions']) sum[key] += s[key];
    addArray(sum.durations, s.durations);
    addArray(sum.hours, s.hours);
    for (const key of Object.keys(sum.events)) sum.events[key] += s.events[key];
    for (const key of [...COUNTS, ...Object.keys(KEPT)]) for (const [k, n] of s[key]) bump(sum[key], k, n);
    addReturning(sum.returning, s.returning);
    for (const [path, p] of s.pageStats) addInto(sum.pageStats, path, p, addPage, emptyPage);
    addFunnel(sum.funnel, s.funnel);
    for (const [k, v] of s.sourceLanding) addInto(sum.sourceLanding, k, v, addPair, () => [0, 0]);
    for (const [path, v] of s.speed) addInto(sum.speed, path, v, addSpeed, emptySpeed);
  }
  return sum;
}

// A percentile of a histogram, read by straight-line interpolation inside the bucket where it falls. Bucket i spans
// (bounds[i - 1], bounds[i]], bucket 0 from 0.
function percentileFromHistogram(counts, bounds, q) {
  const n = total(counts);
  if (!n) return 0;
  const target = n * q;
  let before = 0;
  for (let i = 0; i < counts.length; i += 1) {
    if (before + counts[i] >= target && counts[i] > 0) {
      const low = i === 0 ? 0 : bounds[i - 1];
      return Math.round(low + ((target - before) / counts[i]) * (bounds[i] - low));
    }
    before += counts[i];
  }
  return bounds.at(-1);
}

// The median of a duration histogram (DURATION_BUCKETS).
export const medianFromHistogram = (durations) => percentileFromHistogram(durations, DURATION_BUCKETS, 0.5);

function speedMetric(key, counts) {
  const spec = SPEED[key];
  const samples = total(counts);
  let good = 0;
  let needsWork = 0;
  let poor = 0;
  spec.buckets.forEach((top, i) => {
    if (top <= spec.good) good += counts[i];
    else if (top <= spec.poor) needsWork += counts[i];
    else poor += counts[i];
  });
  return { samples, good, needsWork, poor, p75: samples ? percentileFromHistogram(counts, spec.buckets, 0.75) : null, histogram: [...counts] };
}
const speedMetrics = (v) => Object.fromEntries(Object.keys(SPEED).map((k) => [k, speedMetric(k, v[k])]));

// ---------- The current day ----------

const freshCounters = () => Object.fromEntries(LIVE_COUNTERS.map((k) => [k, new Map()]));
const freshDay = (day) => ({ day, pages: new Map(), sessions: new Map(), counters: freshCounters() });

function serializeLive(state) {
  const counters = Object.fromEntries(LIVE_COUNTERS.map((k) => [k, Object.fromEntries(state.counters[k])]));
  return `${JSON.stringify({ version: VERSION, day: state.day, pages: Object.fromEntries(state.pages), counters, sessions: Object.fromEntries(state.sessions) })}\n`;
}

const label = (v) => (typeof v === 'string' && v.length <= 300 ? v : null);
const clicksKey = (k) => { const [kind, place, extra] = k.split('.'); return extra === undefined && CLICK_KINDS.includes(kind) && CLICK_PLACES.includes(place); };
const COUNTER_KEYS = {
  tools: (k) => TOOLS.includes(k), clicks: clicksKey, situations: (k) => SITUATIONS.includes(k), routes: (k) => ROUTES.includes(k),
  actions: (k) => ACTIONS.includes(k), zips: isKernZip, calls: pathKey, texts: pathKey, notFound: pathKey,
};
const unique = (list, allowed) => [...new Set(Array.isArray(list) ? list.filter((x) => allowed.includes(x)) : [])];
const timeOf = (v) => (v === null || v === undefined ? null : whole(v, MAX_SECONDS));
const speedOfView = (key, v) => (v === null || v === undefined ? null : whole(v, SPEED[key].max));
const readView = (v) => [pathKey(v[0]), timeOf(v[1]), SCROLL_DEPTHS.includes(v[2]) ? v[2] : 0, whole(v[3], MAX_ERRORS) || 0, speedOfView('lcp', v[4]), speedOfView('inp', v[5]), speedOfView('cls', v[6])];

function parseLive(text) {
  const raw = JSON.parse(text);
  if (![1, VERSION].includes(raw?.version) || !DAY.test(raw.day || '')) throw new Error('unknown live.json format');
  const state = freshDay(raw.day);
  for (const [path, n] of Object.entries(raw.pages || {})) if (count(n)) state.pages.set(path, count(n));
  for (const key of LIVE_COUNTERS) for (const [k, n] of entriesOf(raw.counters?.[key])) if (count(n) && COUNTER_KEYS[key](k)) state.counters[key].set(k, count(n));
  for (const [sid, row] of Object.entries(raw.sessions || {})) {
    if (!SID.test(sid) || !row || typeof row !== 'object') continue;
    const views = {};
    const add = (token, view) => { if ((token === '-' || SID.test(token)) && Object.keys(views).length < LIMITS.pagesPerSession) views[token] = view; };
    if (row.views && typeof row.views === 'object' && !Array.isArray(row.views)) {
      for (const [token, v] of Object.entries(row.views)) if (Array.isArray(v)) add(token, readView(v));
    } else {
      // Format 1: active seconds per page view, without the page's path.
      for (const [token, value] of Object.entries(row.seconds || {})) if (Number.isFinite(value)) add(token, [null, Math.max(0, Math.min(MAX_SECONDS, value)), 0, 0, null, null, null]);
    }
    state.sessions.set(sid, {
      visitor: /^[a-f0-9]{16}$/.test(row.visitor || '') ? row.visitor : '0000000000000000',
      start: Number.isFinite(row.start) ? row.start : Date.parse(`${raw.day}T12:00:00Z`),
      referrer: REFERRER_TYPES.includes(row.referrer) ? row.referrer : null,
      referrerHost: label(row.referrerHost),
      device: label(row.device), browser: label(row.browser), os: label(row.os),
      entry: label(row.entry), exit: label(row.exit),
      pageViews: count(row.pageViews),
      views,
      events: Array.isArray(row.events) ? row.events.filter((name) => Object.hasOwn(EVENT_NAMES, name)) : [],
      lead: pathKey(row.lead),
      steps: unique(row.steps, STEP_MARKS),
      errs: unique(row.errs, ERROR_GROUPS),
      utm: cleanUtm(row.utm),
      paid: row.paid === true,
      lang: cleanLang(row.lang),
      tz: cleanTimeZone(row.tz),
      visit: oneOf(VISIT_BUCKETS, row.visit),
      since: oneOf(SINCE_FIRST_BUCKETS, row.since),
      n: Math.min(LIMITS.eventsPerSession, count(row.n)),
    });
  }
  return state;
}

// ---------- The store ----------

const open = new Map();

// One store per folder per process. Tests pass `now` to drive the clock and `flushIntervalMs: 0` to flush by hand.
export function openAnalyticsStore({ dir, secret, now = Date.now, flushIntervalMs = FLUSH_MS } = {}) {
  const root = resolve(dir);
  if (open.has(root)) throw new Error(`An analytics store is already open for ${root}`);
  const daysDir = join(root, 'days');
  mkdirSync(daysDir, { recursive: true, mode: 0o700 });
  removeTemporaryFiles(root, daysDir);
  const key = secret ? String(secret) : readOrCreateSecret(root);
  const liveFile = join(root, 'live.json');
  const summaryFile = (day) => join(daysDir, `${day}.json`);
  const summaries = new Map(); // finished days already read: day -> summary or null
  let closed = false;
  let dirty = false;

  const writeLive = () => { writeAtomic(liveFile, serializeLive(state)); dirty = false; };
  const compact = (finished) => {
    const text = serializeSummary(summarize(finished));
    writeAtomic(summaryFile(finished.day), text);
    summaries.set(finished.day, parseSummary(text, finished.day)); // the trimmed copy, exactly as a restart would read it
  };

  let state;
  const today = zonedParts(now()).day;
  const saved = readText(liveFile);
  if (saved !== null) {
    try { state = parseLive(saved); } catch (err) {
      // Detail that cannot be read is dropped rather than kept past its day.
      console.error(`[analytics] live.json could not be read (${err.message}); starting the day again`);
    }
  }
  if (state && state.day < today) { compact(state); state = null; }
  if (!state) { state = freshDay(today); writeLive(); }

  const visitorSessions = new Map();
  const countVisitors = () => { visitorSessions.clear(); for (const row of state.sessions.values()) bump(visitorSessions, row.visitor); };
  countVisitors();

  const metaFile = join(root, 'meta.json');
  let since = null;
  try { since = JSON.parse(readText(metaFile) || 'null')?.since; } catch {}
  if (!DAY.test(since || '')) {
    const known = readdirSync(daysDir).map((name) => name.replace(/\.json$/, '')).filter((day) => DAY.test(day));
    since = [state.day, ...known].sort()[0];
    writeAtomic(metaFile, `${JSON.stringify({ version: 1, since })}\n`);
  }

  // A clock that steps back over midnight keeps the newer day: nothing is ever filed under a day already compacted.
  const roll = (t) => {
    const day = zonedParts(t).day;
    if (day <= state.day) return;
    compact(state);
    state = freshDay(day);
    visitorSessions.clear();
    writeLive();
  };

  const summaryFor = (day) => {
    if (day === state.day) return summarize(state);
    if (!summaries.has(day)) {
      let s = null;
      try { const text = readText(summaryFile(day)); if (text !== null) s = parseSummary(text, day); } catch (err) {
        console.error(`[analytics] days/${day}.json could not be read (${err.message})`);
      }
      summaries.set(day, s);
    }
    return summaries.get(day) || emptySummary(day);
  };

  // One batched event from the browser, already checked: into the session (form progress) or the day's counters.
  const apply = (row, e, path) => {
    const c = state.counters;
    switch (e.name) {
      case 'form_view': if (!row.steps.includes('view')) row.steps.push('view'); break;
      case 'form_step': if (!row.steps.includes(e.value)) row.steps.push(e.value); break;
      case 'form_submit': if (!row.steps.includes('submit')) row.steps.push('submit'); break;
      case 'form_error': if (!row.errs.includes(e.value)) row.errs.push(e.value); break;
      case 'phone': case 'text': case 'email':
        bump(c.clicks, `${e.name}.${e.value}`);
        if (e.name !== 'email' && path) bumpPath(e.name === 'phone' ? c.calls : c.texts, path);
        break;
      case 'tool': bump(c.tools, e.value); break;
      case 'situation': bump(c.situations, e.value); break;
      case 'route': bump(c.routes, e.value); break;
      case 'action': bump(c.actions, e.value); break;
      case 'address_started': bump(c.zips, e.value); break;
      default: break;
    }
  };

  const store = {
    dir: root,
    get day() { return state.day; },
    get since() { return since; },

    // `event` is what the browser sent, already checked by api/track.js and checked again here. `client` carries the
    // address and user agent: both are reduced to a hash and three categories at once and never kept.
    record(event = {}, client = {}) {
      if (closed) throw new Error('The analytics store is closed');
      const t = now();
      roll(t);
      const ua = classifyUserAgent(client.userAgent);
      if (ua.robot) return { stored: false, reason: 'robot' };
      const sid = String(event.sid || '').toLowerCase();
      const { type } = event;
      if (!SID.test(sid) || !TYPES.includes(type)) return { stored: false, reason: 'invalid' };
      if (type === 'event' && !(typeof event.name === 'string' && Object.hasOwn(EVENT_NAMES, event.name))) return { stored: false, reason: 'invalid' };
      const path = type === 'start' || type === 'pageview' ? cleanPath(event.path) : null;
      if ((type === 'start' || type === 'pageview') && !path) return { stored: false, reason: 'invalid' };
      const extra = cleanReport(event);

      let row = state.sessions.get(sid);
      if (!row) {
        // Time alone does not open a session: it is the tail of one that began before midnight or before a crash.
        if (type === 'heartbeat' || type === 'end') return { stored: false, reason: 'unknown session' };
        if (state.sessions.size >= LIMITS.sessionsPerDay) return { stored: false, reason: 'limit' };
        const visitor = visitorHash(key, state.day, client.ip);
        if ((visitorSessions.get(visitor) || 0) >= LIMITS.sessionsPerVisitor) return { stored: false, reason: 'limit' };
        row = {
          visitor, start: t, referrer: null, referrerHost: null, device: ua.device, browser: ua.browser, os: ua.os, entry: null, exit: null, pageViews: 0, views: {}, events: [],
          lead: null, steps: [], errs: [], utm: null, paid: false, lang: null, tz: null, visit: null, since: null, n: 0,
        };
        state.sessions.set(sid, row);
        bump(visitorSessions, visitor);
      }

      if (type === 'start' && !row.referrer) {
        row.referrer = REFERRER_TYPES.includes(event.referrerType) ? event.referrerType : 'direct';
        const host = typeof event.referrerHost === 'string' ? event.referrerHost.toLowerCase() : '';
        if (row.referrer !== 'direct' && HOST.test(host)) row.referrerHost = host.replace(/^www\./, '');
        row.utm = cleanUtm(extra.utm);
        row.paid = extra.paid === true;
        row.lang = extra.lang || null;
        row.tz = extra.tz || null;
        row.visit = extra.visit || null;
        row.since = extra.sinceFirst || null;
      }
      if (type === 'start' && !row.entry) row.entry = path;
      const token = SID.test(String(event.pageToken || '').toLowerCase()) ? String(event.pageToken).toLowerCase() : '-';
      const roomForView = () => Object.hasOwn(row.views, token) || Object.keys(row.views).length < LIMITS.pagesPerSession;
      if (type === 'pageview') {
        row.entry ||= path;
        row.exit = path;
        row.pageViews += 1;
        const counted = state.pages.has(path) || state.pages.size < LIMITS.pathsPerDay ? path : OTHER;
        bump(state.pages, counted);
        if (token !== '-' && roomForView()) {
          row.views[token] ||= [counted, null, 0, 0, null, null, null];
          row.views[token][0] ||= counted; // its heartbeat arrived first
        }
        if (wasNotFound(path)) bumpPath(state.counters.notFound, path);
      }
      if (type === 'heartbeat' || type === 'end') {
        const known = cleanPath(event.path);
        if (!row.views[token] && roomForView()) row.views[token] = [known && state.pages.has(known) ? known : null, null, 0, 0, null, null, null];
        const view = row.views[token];
        if (view) {
          if (Number.isFinite(event.durationSeconds)) view[1] = Math.max(view[1] || 0, Math.max(0, Math.min(MAX_SECONDS, Math.round(event.durationSeconds))));
          if (extra.scroll) view[2] = Math.max(view[2], extra.scroll);
          if (extra.errors) view[3] = Math.max(view[3], extra.errors);
          if (extra.speed && view[4] === null && view[5] === null && view[6] === null) {
            view[4] = extra.speed.lcp ?? null;
            view[5] = extra.speed.inp ?? null;
            view[6] = extra.speed.cls ?? null;
          }
        }
        for (const e of extra.events || []) {
          if (row.n >= LIMITS.eventsPerSession) break;
          row.n += 1;
          apply(row, e, view?.[0] || known);
        }
      }
      if (type === 'event' && !row.events.includes(event.name)) {
        row.events.push(event.name);
        if (event.name === 'generate_lead') row.lead = cleanPath(event.path) || row.exit;
      }
      dirty = true;
      return { stored: true };
    },

    // The reply for GET /api/hq?action=analytics&site=call_harbison: the contract at the top of this file.
    query({ days = 30 } = {}) {
      if (closed) throw new Error('The analytics store is closed');
      const t = now();
      roll(t);
      const n = Math.min(Math.max(Math.floor(Number(days)) || 30, 1), 365);
      const to = state.day;
      const from = addDays(to, -(n - 1));
      const list = daysFrom(from, n).map(summaryFor);
      const sum = merge(list, to);
      const prevFrom = addDays(from, -n);
      const prev = since <= prevFrom ? merge(daysFrom(prevFrom, n).map(summaryFor), prevFrom) : null;
      const ranked = (map, limit = LIMITS.listed) => largest(map, limit).map(([k, value]) => ({ key: k, value }));
      const r = sum.returning;
      const pages = [...sum.pageStats].sort((a, b) => b[1].views - a[1].views || b[1].entrances - a[1].entrances || (a[0] < b[0] ? -1 : 1)).slice(0, LIMITS.listedPages);
      const siteSpeed = emptySpeed();
      for (const v of sum.speed.values()) addSpeed(siteSpeed, v);
      return {
        site: 'call_harbison',
        source: 'local',
        timezone: TIME_ZONE,
        generatedAt: new Date(t).toISOString(),
        range: { from, to, days: n },
        totals: {
          sessions: sum.sessions,
          uniqueVisitors: sum.visitors,
          pageViews: sum.pageViews,
          pagesPerSession: sum.sessions ? Math.round((sum.pageViews / sum.sessions) * 100) / 100 : 0,
          avgDurationSeconds: sum.sessions ? Math.round(sum.durationSeconds / sum.sessions) : 0,
          medianDurationSeconds: medianFromHistogram(sum.durations),
          totalDurationSeconds: sum.durationSeconds,
        },
        previous: prev && { sessions: prev.sessions, uniqueVisitors: prev.visitors, pageViews: prev.pageViews, leads: prev.events.leads },
        daily: list.map((s) => ({ day: s.day, sessions: s.sessions, pageViews: s.pageViews, visitors: s.visitors, leads: s.events.leads })),
        events: { ...sum.events },
        hourly: sum.hours.map((value, hour) => ({ hour, value })),
        referrers: ranked(sum.referrers),
        referrerHosts: ranked(sum.referrerHosts),
        campaigns: ranked(sum.campaigns),
        countries: [], regions: [], cities: [],
        devices: ranked(sum.devices),
        browsers: ranked(sum.browsers),
        operatingSystems: ranked(sum.operatingSystems),
        topPages: ranked(sum.pages),
        entryPages: ranked(sum.entryPages),
        exitPages: ranked(sum.exitPages),
        paidSessions: sum.paidSessions,
        languages: ranked(sum.languages),
        timezones: ranked(sum.timezones),
        returning: {
          sessions: total(Object.values(r.visits)),
          new: r.visits['1'],
          returning: total(Object.values(r.visits)) - r.visits['1'],
          visits: { ...r.visits },
          sinceFirst: { ...r.sinceFirst },
          leads: { sessions: total(Object.values(r.leadVisits)), visits: { ...r.leadVisits }, sinceFirst: { ...r.leadSinceFirst } },
        },
        pages: pages.map(([path, p]) => ({
          path, views: p.views, entrances: p.entrances, exits: p.exits, bounces: p.bounces,
          timedViews: p.timed, activeSeconds: p.seconds,
          avgActiveSeconds: p.timed ? Math.round(p.seconds / p.timed) : 0,
          medianActiveSeconds: medianFromHistogram(p.durations),
          scroll: Object.fromEntries(SCROLL_DEPTHS.map((depth, i) => [depth, p.scroll[i]])),
          leadSessions: p.leadSessions, leads: p.leads, calls: p.calls, texts: p.texts,
        })),
        funnel: {
          steps: [...FUNNEL_STEPS],
          errorGroups: [...ERROR_GROUPS],
          ...JSON.parse(JSON.stringify(sum.funnel)),
        },
        sourceLanding: [...sum.sourceLanding].filter(([, v]) => v[0] > 0).sort(byWeight((v) => v[0])).slice(0, LIMITS.listedPairs).map(([k, [sessions, leads]]) => {
          const [type, label, landing] = k === OTHER ? [OTHER, OTHER, OTHER] : k.split('|');
          return { type, label, landing, sessions, leads };
        }),
        tools: ranked(sum.tools),
        clicks: largest(sum.clicks, LIMITS.listed).map(([k, value]) => { const [kind, place] = k.split('.'); return { kind, place: place || OTHER, value }; }),
        choices: { situations: ranked(sum.situations), routes: ranked(sum.routes) },
        zips: ranked(sum.zips, LIMITS.listedZips),
        actions: ranked(sum.actions),
        speed: {
          metrics: Object.fromEntries(Object.entries(SPEED).map(([k, spec]) => [k, { unit: spec.unit, good: spec.good, poor: spec.poor, buckets: [...spec.buckets] }])),
          site: speedMetrics(siteSpeed),
          pages: [...sum.speed].filter(([, v]) => speedSamples(v) > 0).sort(byWeight(speedSamples)).slice(0, LIMITS.listed).map(([path, v]) => ({ path, ...speedMetrics(v) })),
        },
        problems: { scriptErrors: ranked(sum.scriptErrors), notFound: ranked(sum.notFound, LIMITS.listedNotFound) },
      };
    },

    // Also compacts a day that ended while nothing was happening.
    flush() {
      if (closed) return false;
      roll(now());
      if (!dirty) return false;
      writeLive();
      return true;
    },

    close() {
      if (closed) return;
      if (timer) clearInterval(timer);
      try { store.flush(); } finally { closed = true; open.delete(root); }
    },
  };

  const timer = flushIntervalMs > 0 ? setInterval(() => {
    try { store.flush(); } catch (err) { console.error(`[analytics] could not save (${err.message})`); }
  }, flushIntervalMs) : null;
  timer?.unref?.();
  open.set(root, store);
  return store;
}

// The store for this environment, opened on first use.
export function getAnalyticsStore(env = process.env) {
  return open.get(analyticsDir(env)) || openAnalyticsStore({ dir: analyticsDir(env), secret: env.ANALYTICS_SECRET });
}

// Writes every open store's current day to disk. server.mjs calls it before the process exits.
export function flushAnalytics() {
  let ok = true;
  for (const store of open.values()) {
    try { store.flush(); } catch (err) { ok = false; console.error(`[analytics] could not save (${err.message})`); }
  }
  return ok;
}
