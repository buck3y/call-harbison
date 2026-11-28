// The site's own statistics (lib/analytics-store.js, through /api/track): page views, active time, how far down a
// page was read, how the visit arrived, page speed, a count of script errors, and named steps from fixed lists.
// Never a form field, a page title, a query string (only the three campaign labels, checked against a pattern), a
// click identifier (only the fact that one was there), a cookie, or anything that follows this browser to its next
// visit: the browser keeps its own visit count and the date of its first visit, and sends only a bucket of each.
const hbhStartAnalytics = () => {
  // The build names its own host on <html data-site-host>. That host and its www/apex twin count, as do the original two.
  const hosts = ['www.callharbison.com', 'callharbison.com'];
  const siteHost = String(document.documentElement?.dataset?.siteHost || '').toLowerCase();
  if (siteHost) hosts.push(siteHost, siteHost.startsWith('www.') ? siteHost.slice(4) : `www.${siteHost}`);
  if (!hosts.includes(location.hostname) || /^\/(hq|api)(\/|$)/.test(location.pathname)) return;
  const VISITS = 'hbh_visits'; // localStorage: { first: "YYYY-MM-DD", count }
  const JOURNEY = 'hbh_journey'; // sessionStorage: this visit, for the form (window.HBHJourney below)
  let optedOut = false;
  const allowed = () => {
    if (optedOut) return false;
    try { return navigator.doNotTrack !== '1' && !navigator.globalPrivacyControl && localStorage.getItem('hbh_analytics') !== 'off' && !String(localStorage.getItem('hbh-consent') || '').includes('"denied"'); }
    catch { return false; }
  };
  // What this browser keeps for the statistics goes as soon as they are switched off.
  const forget = () => {
    try { localStorage.removeItem(VISITS); } catch {}
    try { sessionStorage.removeItem(JOURNEY); } catch {}
  };
  document.querySelector('[data-analytics-optout]')?.addEventListener('click', (event) => {
    optedOut = true;
    try { localStorage.setItem('hbh_analytics', 'off'); } catch {}
    forget();
    event.target.textContent = String(document.documentElement?.lang || '').startsWith('es') ? 'Análisis propio desactivado en este navegador' : 'First-party analytics disabled in this browser';
  });
  if (!allowed()) { forget(); return; }
  let sid, first;
  try {
    const last = Number(sessionStorage.getItem('hbh_analytics_last')) || 0;
    sid = sessionStorage.getItem('hbh_analytics_sid');
    first = !sid || Date.now() - last > 30 * 60000;
    if (first) { sid = crypto.randomUUID(); sessionStorage.setItem('hbh_analytics_sid', sid); }
    sessionStorage.setItem('hbh_analytics_last', String(Date.now()));
  } catch { return; }
  let queue = Promise.resolve();
  let busy = 0; // posts waiting in the queue
  const token = crypto.randomUUID();
  const post = async (type, extra) => {
    const response = await fetch('/api/track', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid, type, path: location.pathname, pageToken: token, ...extra }) });
    const result = await response.json();
    if (!response.ok || !result.stored) throw new Error('Analytics not recorded');
  };
  const send = (type, extra = {}) => {
    if (!allowed()) return;
    busy += 1;
    queue = queue.catch(() => {}).then(() => post(type, extra)).catch(() => {}).then(() => { busy -= 1; });
  };

  // ---------- How this visit arrived ----------
  let host = null;
  try { host = document.referrer ? new URL(document.referrer).hostname : null; } catch {}
  const referrerType = !host || host === location.hostname ? 'direct' : /google|bing|duckduckgo|yahoo/.test(host) ? 'search'
    : /youtube|facebook|instagram|linkedin|tiktok|reddit/.test(host) ? 'social' : 'referral';
  // From the landing address only the three campaign labels (a pattern no name, phone or address fits) and whether
  // an ad click identifier was there. Raw values stay with the inquiry in the CRM (static/script.js attribution()).
  const params = new Map();
  for (const part of String(location.search || '').replace(/^\?/, '').split('&')) {
    const eq = part.indexOf('=');
    const name = (eq === -1 ? part : part.slice(0, eq)).toLowerCase();
    if (!name || params.has(name)) continue;
    let value = '';
    try { value = decodeURIComponent((eq === -1 ? '' : part.slice(eq + 1)).replace(/\+/g, ' ')); } catch {}
    params.set(name, value);
  }
  const label = (v) => { const s = String(v || '').trim().toLowerCase(); return /^[a-z0-9_.-]{1,40}$/.test(s) ? s : undefined; };
  const utm = { source: label(params.get('utm_source')), medium: label(params.get('utm_medium')), campaign: label(params.get('utm_campaign')) };
  const hasUtm = Boolean(utm.source || utm.medium || utm.campaign);
  const paid = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid', 'ttclid'].some((k) => Boolean(params.get(k)));
  const language = String(navigator.language || '').slice(0, 2).toLowerCase();
  const lang = /^[a-z]{2}$/.test(language) ? language : undefined;
  let tz;
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined; } catch {}

  // Visit number and days since the first visit, as buckets: the count and the date stay in this browser.
  const pad = (n) => String(n).padStart(2, '0');
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const daysSince = (day) => { const [y, m, d] = day.split('-').map(Number); const [y2, m2, d2] = today().split('-').map(Number); return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y, m - 1, d)) / 864e5); };
  let visits = null;
  try { visits = JSON.parse(localStorage.getItem(VISITS) || 'null'); } catch {}
  if (!visits || !/^\d{4}-\d{2}-\d{2}$/.test(String(visits.first)) || !(Number(visits.count) >= 1)) visits = null;
  if (first) {
    visits = visits ? { first: visits.first, count: Math.min(9999, Math.floor(Number(visits.count)) + 1) } : { first: today(), count: 1 };
    try { localStorage.setItem(VISITS, JSON.stringify(visits)); } catch {}
  }
  const visit = visits ? (visits.count <= 1 ? '1' : visits.count === 2 ? '2' : visits.count <= 5 ? '3-5' : '6+') : undefined;
  const gap = visits ? daysSince(visits.first) : null;
  const sinceFirst = visits ? (gap <= 0 ? '0' : gap <= 7 ? '1-7' : gap <= 30 ? '8-30' : '31+') : undefined;

  if (first) send('start', { referrerHost: host, referrerType, utm: hasUtm ? utm : undefined, paid: paid || undefined, lang, tz, visit, sinceFirst });
  send('pageview');

  // ---------- This visit, for the form (session storage: gone when the tab closes) ----------
  const here = (() => { const p = String(location.pathname || '/').slice(0, 300); return /^\/[A-Za-z0-9/._~-]*$/.test(p) ? p : '(other)'; })();
  let journey = null;
  try { journey = JSON.parse(sessionStorage.getItem(JOURNEY) || 'null'); } catch {}
  if (first || !journey || journey.sid !== sid || !Array.isArray(journey.pages)) {
    journey = { sid, t0: Date.now(), landing: here, arrival: { type: referrerType, host: referrerType === 'direct' ? undefined : host || undefined, ...utm, paid }, lang, tz, visit, sinceFirst, pages: [], tools: [], formAt: 0 };
  }
  journey.pages.push({ path: here, seconds: 0 });
  if (journey.pages.length > 30) journey.pages.splice(0, journey.pages.length - 30);
  const thisPage = journey.pages[journey.pages.length - 1];
  const keepJourney = () => {
    if (!allowed()) { forget(); return; }
    try { sessionStorage.setItem(JOURNEY, JSON.stringify(journey)); } catch {}
  };
  keepJourney();

  // ---------- Steps, by name from fixed lists ----------
  // Four funnel steps go at once, by name only, once per page (the server counts once per session): a sent lead is
  // followed by the jump to /thank-you, and keepalive lets the request finish.
  const reported = new Set();
  const step = (name) => {
    if (reported.has(name) || !allowed()) return;
    reported.add(name);
    post('event', { name }).catch(() => {});
  };
  // Everything else waits for the next heartbeat (every 15 seconds, and when the page is hidden or left): at most
  // once per page each, except the assistant's questions (up to 20).
  const pending = [];
  const noted = new Set();
  let questions = 0;
  const note = (name, value) => {
    if (!allowed()) return;
    const key = value === undefined ? name : `${name}:${value}`;
    if (key === 'action:assistant_question') { if (questions >= 20) return; questions += 1; }
    else if (noted.has(key)) return;
    else noted.add(key);
    if (pending.length < 100) pending.push(value === undefined ? { name } : { name, value });
  };
  const useTool = (tool) => {
    note('tool', tool);
    if (!journey.tools.includes(tool) && journey.tools.length < 10) { journey.tools.push(tool); keepJourney(); }
  };
  // The form's situations (src/content-playbook.mjs formSituations) by their short key in lib/analytics-store.js.
  const SITUATIONS = {
    'I may want to sell directly': 'direct', 'The property needs major repairs': 'repairs', 'I inherited the property': 'inherited',
    'The property is vacant': 'vacant', 'There are tenant or rental issues': 'tenants', 'I am relocating or facing a deadline': 'deadline',
    'I am considering listing': 'listing', 'I am unsure what to do': 'unsure', Other: 'other',
  };
  // Which part of the form an error concerned. A step number: step 1 is the address, a later one a choice.
  const errorGroups = (item) => {
    if (item.step === 'submit') return ['submit'];
    if (typeof item.step === 'number') return [item.step === 1 ? 'address' : 'situation'];
    const fields = String(item.fields || '').split(',');
    const groups = [];
    if (fields.includes('address')) groups.push('address');
    if (fields.some((f) => ['name', 'phone', 'email', 'relationship'].includes(f))) groups.push('contact');
    if (fields.includes('consent_response')) groups.push('consent');
    return groups.length ? groups : ['contact'];
  };
  // A click inside a Seller Tools hand-off form also fires the situation-chip and route-card events (that form
  // carries data-situation and data-route); the hand-off itself is counted as a tool, so those two are ignored.
  let inTool = false;
  const handle = (item) => {
    const name = item && typeof item === 'object' ? item.event : null;
    if (typeof name !== 'string') return;
    switch (name) {
      case 'lead_form_start': step(name); if (!journey.formAt) { journey.formAt = Date.now(); keepJourney(); } break;
      case 'generate_lead': case 'phone_click': step(name); break;
      case 'lead_form_view': note('form_view'); break;
      case 'lead_form_step_complete':
        if ([1, 2, 3].includes(item.step)) note('form_step', String(item.step));
        if (item.step === 2 && item.form_type === 'options' && SITUATIONS[item.situation_type]) note('situation', SITUATIONS[item.situation_type]);
        break;
      case 'lead_form_submit': note('form_submit'); break;
      case 'lead_form_error': for (const group of errorGroups(item)) note('form_error', group); break;
      case 'estimator_interact': useTool('estimator'); break;
      case 'video_play': case 'faq_open': case 'language_switch': note('action', name); break;
      case 'assistant_open': case 'assistant_question': case 'assistant_answer': case 'assistant_handoff': note('action', name); break;
      case 'address_started': if (/^\d{5}$/.test(String(item.zip || ''))) note('address_started', String(item.zip)); break;
      case 'cta_click': {
        const { cta } = item;
        if (cta === 'handoff_sms') { step('text_click'); useTool('handoff_text'); }
        else if (cta === 'handoff_email') useTool('handoff_email');
        else if (cta === 'net_sheet_result' || cta === 'net_sheet_print' || cta === 'which_path_result') useTool(cta);
        else if (cta === 'deadlines_shown') useTool('deadlines');
        else if (cta === 'checklist_used') useTool('checklist');
        else if (cta === 'offer_flow_open' || cta === 'out_of_area') note('action', cta);
        else if (cta === 'situation_chip' && !inTool && SITUATIONS[item.situation_type]) note('situation', SITUATIONS[item.situation_type]);
        else if (cta === 'route_card' && !inTool && /^[a-z_]{1,30}$/.test(String(item.route_interest || ''))) note('route', item.route_interest);
        break;
      }
      default: break;
    }
  };
  const layer = (window.dataLayer = window.dataLayer || []);
  const push = layer.push;
  // What script.js pushed before this script ran (the offer flow opened from a link, for example).
  try { if (Array.isArray(layer)) for (const item of layer.slice()) handle(item); } catch {}
  layer.push = function (...items) {
    try { for (const item of items) handle(item); } catch {}
    return push.apply(this, items); // Tag Manager and gtag.js chain onto this the same way
  };

  // Call, text and e-mail links, by where on the page they are. The computer's call menu (static/script.js) keeps
  // the place of the link that opened it.
  let menuPlace = 'body';
  const placeOf = (el) => {
    const near = (selector) => { try { return Boolean(el.closest(selector)); } catch { return false; } };
    if (near('.tel-menu')) return menuPlace;
    return near('.site-header') ? 'header' : near('.footer') ? 'footer' : near('.mobile-bar') ? 'bar'
      : near('#offer-flow, form, .lead-card') ? 'form' : near('.hero') ? 'hero' : 'body';
  };
  document.addEventListener('click', (event) => {
    try {
      const target = event.target;
      if (!target?.closest) return;
      inTool = Boolean(target.closest('form[data-tool]'));
      if (target.closest('a[href$=".vcf"]')) note('action', 'contact_card');
      const kind = target.closest('a[href^="tel:"]') ? 'phone' : target.closest('a[href^="sms:"]') ? 'text' : target.closest('a[href^="mailto:"]') ? 'email' : null;
      if (!kind) return;
      const place = placeOf(target);
      if (kind === 'phone' && !target.closest('.tel-menu')) menuPlace = place;
      note(kind, place);
      if (kind === 'text') step('text_click');
    } catch {}
  }, true);

  // ---------- Reading: active time, how far down, script errors, speed ----------
  const MAX_SECONDS = 1800;
  const IDLE_MS = 60000;
  let activeSince = document.hidden ? null : Date.now();
  let lastInteraction = Date.now();
  let seconds = 0;
  let lastSentSeconds = -1;

  const markInteraction = () => {
    const now = Date.now();
    if (!document.hidden && activeSince === null && seconds < MAX_SECONDS) activeSince = now;
    lastInteraction = now;
  };
  ['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach((ev) => window.addEventListener(ev, markInteraction, { passive: true }));

  const accrue = (now = Date.now()) => {
    if (activeSince !== null) {
      const effectiveEnd = Math.min(now, lastInteraction + IDLE_MS);
      if (effectiveEnd > activeSince) seconds = Math.min(MAX_SECONDS, seconds + (effectiveEnd - activeSince) / 1000);
      activeSince = !document.hidden && now - lastInteraction < IDLE_MS && seconds < MAX_SECONDS ? now : null;
    }
  };

  // The deepest quarter of the page that has been on screen: 25, 50, 75 or 100.
  let depth = 0;
  let lastSentDepth = 0;
  let measuredAt = 0;
  const measure = () => {
    try {
      const el = document.documentElement;
      const height = Math.max(el?.scrollHeight || 0, document.body?.scrollHeight || 0);
      const bottom = (window.scrollY || el?.scrollTop || 0) + (window.innerHeight || el?.clientHeight || 0);
      if (!height || !bottom) return;
      const ratio = bottom / height;
      const reached = ratio >= 0.98 ? 100 : ratio >= 0.75 ? 75 : ratio >= 0.5 ? 50 : ratio >= 0.25 ? 25 : 0;
      if (reached > depth) depth = reached;
    } catch {}
  };
  window.addEventListener('scroll', () => { const t = Date.now(); if (t - measuredAt > 250) { measuredAt = t; measure(); } }, { passive: true });
  measure();

  // Uncaught script errors on this page from here on: how many, never what they said.
  let errors = 0;
  let lastSentErrors = 0;
  const countError = () => { if (errors < 50) errors += 1; };
  window.addEventListener('error', countError);
  window.addEventListener('unhandledrejection', countError);

  // Largest contentful paint and layout shift (CLS × 1000) as the browser reports them, and the slowest
  // interaction (INP, close enough for a site this size). Browsers without an entry type simply leave it out.
  const speed = {};
  const observe = (type, fn, extra = {}) => {
    try {
      if (typeof PerformanceObserver !== 'function' || !(PerformanceObserver.supportedEntryTypes || []).includes(type)) return false;
      new PerformanceObserver((list) => { try { list.getEntries().forEach(fn); } catch {} }).observe({ type, buffered: true, ...extra });
      return true;
    } catch { return false; }
  };
  let activation = 0;
  try { activation = performance.getEntriesByType('navigation')[0]?.activationStart || 0; } catch {}
  observe('largest-contentful-paint', (e) => { speed.lcp = Math.max(0, Math.round(e.startTime - activation)); });
  let shiftWindow = 0;
  let shiftStart = 0;
  let shiftLast = 0;
  if (observe('layout-shift', (e) => {
    if (e.hadRecentInput) return;
    if (shiftWindow && e.startTime - shiftLast < 1000 && e.startTime - shiftStart < 5000) shiftWindow += e.value;
    else { shiftWindow = e.value; shiftStart = e.startTime; }
    shiftLast = e.startTime;
    speed.cls = Math.max(speed.cls || 0, Math.round(shiftWindow * 1000));
  })) speed.cls = speed.cls || 0;
  const interaction = (e) => { if (e.interactionId || e.entryType === 'first-input') speed.inp = Math.max(speed.inp || 0, Math.round(e.duration)); };
  observe('event', interaction, { durationThreshold: 40 });
  observe('first-input', interaction);
  let speedSent = false;
  const speedReport = () => {
    if (speedSent) return undefined;
    const out = {};
    for (const k of ['lcp', 'inp', 'cls']) if (Number.isFinite(speed[k])) out[k] = speed[k];
    if (!Object.keys(out).length) return undefined;
    speedSent = true;
    return out;
  };

  let timer;
  // `leaving`: the page is hidden or going away. Speed goes then, once; and the post goes at once rather than
  // behind the queue, unless the session's first posts are still on their way.
  const flush = (leaving = false) => {
    accrue();
    measure();
    const rounded = Math.min(MAX_SECONDS, Math.round(seconds));
    const extra = {};
    if (depth > lastSentDepth) extra.scroll = depth;
    if (errors > lastSentErrors) extra.errors = errors;
    const timing = leaving ? speedReport() : undefined;
    if (timing) extra.speed = timing;
    if (pending.length) extra.events = pending.splice(0, 50);
    if (rounded !== lastSentSeconds || Object.keys(extra).length) {
      lastSentSeconds = rounded;
      lastSentDepth = depth;
      lastSentErrors = errors;
      thisPage.seconds = rounded;
      keepJourney();
      const body = { durationSeconds: rounded, ...extra };
      if (leaving && !busy) { if (allowed()) post('heartbeat', body).catch(() => {}); }
      else send('heartbeat', body);
    }
    try { sessionStorage.setItem('hbh_analytics_last', String(Date.now())); } catch {}
    if (seconds >= MAX_SECONDS && timer) { clearInterval(timer); timer = null; }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { accrue(); activeSince = null; flush(true); }
    else { lastInteraction = Date.now(); if (seconds < MAX_SECONDS) activeSince = Date.now(); }
  });
  window.addEventListener('pagehide', () => flush(true));
  timer = setInterval(() => { if (!document.hidden) flush(); }, 15000);

  // static/script.js adds this to the lead form as `journey` (api/leads.js rebuilds it, lib/analytics-store.js
  // cleanJourney). Empty once the statistics are switched off in this browser.
  window.HBHJourney = () => {
    if (!allowed()) { forget(); return ''; }
    accrue();
    thisPage.seconds = Math.min(MAX_SECONDS, Math.round(seconds));
    keepJourney();
    const t = Date.now();
    const out = { landing: journey.landing, arrival: journey.arrival, lang: journey.lang, tz: journey.tz, visit: journey.visit, sinceFirst: journey.sinceFirst, pages: journey.pages, tools: journey.tools, secondsToSend: Math.max(0, Math.round((t - journey.t0) / 1000)) };
    if (journey.formAt) out.formSeconds = Math.max(0, Math.round((t - journey.formAt) / 1000));
    try { return JSON.stringify(out); } catch { return ''; }
  };
};
// A page the browser pre-renders in the background is only counted once the visitor actually opens it.
if (document.prerendering) document.addEventListener('prerenderingchange', hbhStartAnalytics, { once: true });
else hbhStartAnalytics();
