// Website stats. Uses the existing HQ session; aggregates are proxied by the server, and no cross-site credentials
// reach this page. Two reply shapes are accepted: the local store's (source 'local', days and hours in the business's
// time zone, with daily page views, visitors and leads, events and the previous period) and the shared collector's
// (source 'shared' or absent, UTC, `hourlyUtc`, daily sessions only, no events, previous or range).
// The local reply also carries the detailed statistics (the contract at the top of lib/analytics-store.js). They are
// shown in sections picked with the pills above the cards: Pages, Form, Sources, Visitors, Speed and problems. The
// shared collector's reply has none of them, so Harbison Standard keeps the Overview only.
// Every value from the reply or from a lead reaches markup through esc() or textContent. Durations use duration()
// from app.js.
let analyticsRequest = 0;
let analyticsShownSite = '';
let statementRequest = 0;
const STAT_SECTIONS = ['overview', 'pages', 'form', 'sources', 'visitors', 'speed'];
const sectionFromUrl = () => { try { const s = new URLSearchParams(location.search).get('section'); return STAT_SECTIONS.includes(s) ? s : 'overview'; } catch { return 'overview'; } };
let analyticsSection = sectionFromUrl();
let analyticsData = null; // the reply on screen, so a section opens without asking the server again
let pagesOrder = 'views';
let formFilter = 'all';
// For syncUrl() in app.js: the section to keep in the address, '' for the Overview.
function analyticsSectionParam() { return analyticsSection === 'overview' ? '' : analyticsSection; }
const ZONE_NAMES = { 'America/Los_Angeles': 'Pacific time', UTC: 'UTC' };
const zoneName = (tz) => ZONE_NAMES[tz] || tz || 'UTC';
const statNum = (v) => Math.max(0, Number(v) || 0);
const statList = (v) => (Array.isArray(v) ? v : [])
  .map((e) => ({ key: String(e?.key ?? '').trim(), value: statNum(e?.value) }))
  .filter((e) => e.value > 0);
const hourName = (h) => { const x = ((h % 24) + 24) % 24; return `${x % 12 === 0 ? 12 : x % 12} ${x < 12 ? 'am' : 'pm'}`; };
// Shares: whole percents in lists ("46%", "<1%"); one decimal for conversion rates ("3.0%").
const shareText = (n, of) => { if (!of) return ''; const p = (n / of) * 100; return p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%`; };
const rateText = (n, of) => (of ? `${((n / of) * 100).toFixed(1)}%` : '');
const dayIn = (iso, zone) => new Date(iso).toLocaleDateString('en-CA', { timeZone: zone });
const shiftDay = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

function normalizeAnalytics(raw, requestedDays) {
  const d = raw && typeof raw === 'object' ? raw : {};
  const ownHours = Array.isArray(d.hourly) && d.hourly.length > 0;
  const hourSource = ownHours ? d.hourly : (Array.isArray(d.hourlyUtc) ? d.hourlyUtc : []);
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, value: 0 }));
  for (const e of hourSource) { const h = Number(e?.hour); if (Number.isInteger(h) && h >= 0 && h < 24) hours[h].value += statNum(e.value); }
  const optional = (v) => (v == null ? null : statNum(v));
  const daily = (Array.isArray(d.daily) ? d.daily : []).filter((x) => x && x.day).map((x) => ({
    day: String(x.day).slice(0, 10), sessions: statNum(x.sessions),
    pageViews: optional(x.pageViews), visitors: optional(x.visitors), leads: optional(x.leads),
  }));
  const t = d.totals || {};
  const ev = d.events && typeof d.events === 'object' ? d.events : null;
  const dayZone = d.timezone || 'UTC';
  const days = Number(d.range?.days) || Number(requestedDays) || daily.length;
  // The calendar days covered: the reply's range, else the daily rows, else the last `days` days.
  const to = d.range?.to || daily[daily.length - 1]?.day || dayIn(Date.now(), dayZone);
  const from = d.range?.from || daily[0]?.day || shiftDay(to, -(Math.max(1, days) - 1));
  return {
    source: d.source === 'local' ? 'local' : 'shared',
    dayZone,
    hourZone: ownHours ? (d.timezone || 'UTC') : 'UTC',
    generatedAt: d.generatedAt,
    days,
    range: { from, to },
    totals: {
      sessions: statNum(t.sessions), uniqueVisitors: statNum(t.uniqueVisitors), pageViews: statNum(t.pageViews),
      pagesPerSession: statNum(t.pagesPerSession), avgDurationSeconds: statNum(t.avgDurationSeconds),
      medianDurationSeconds: statNum(t.medianDurationSeconds), totalDurationSeconds: statNum(t.totalDurationSeconds),
    },
    previous: d.previous && typeof d.previous === 'object' ? d.previous : null,
    daily,
    hours,
    hasHours: hours.some((h) => h.value > 0),
    events: ev ? { formStarts: statNum(ev.formStarts), leads: statNum(ev.leads), callClicks: statNum(ev.callClicks), textClicks: statNum(ev.textClicks) } : null,
    lists: Object.fromEntries(['referrers', 'referrerHosts', 'campaigns', 'countries', 'regions', 'cities', 'devices', 'browsers', 'operatingSystems', 'topPages', 'entryPages', 'exitPages'].map((k) => [k, statList(d[k])])),
    detail: normalizeDetail(d),
  };
}

// ---------- The detailed statistics (local store only) ----------
const STEP_KEYS = ['seen', 'started', 'step1', 'step2', 'step3', 'submitted', 'sent'];
const ERROR_KEYS = ['address', 'situation', 'contact', 'consent', 'submit'];
const VISIT_KEYS = ['1', '2', '3-5', '6+'];
const SINCE_KEYS = ['0', '1-7', '8-30', '31+'];
const DEVICE_KEYS = ['Mobile', 'Tablet', 'Desktop'];
const ARRIVAL_KEYS = ['search', 'direct', 'social', 'referral', 'campaign', 'paid'];
const SPEED_KEYS = ['lcp', 'inp', 'cls'];
const SCROLL_KEYS = ['25', '50', '75', '100'];

// null when the reply has no detailed statistics (the shared collector, or a server from before them).
function normalizeDetail(d) {
  if (d.source !== 'local' || !d.funnel || typeof d.funnel !== 'object' || !Array.isArray(d.pages)) return null;
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const arr = (v) => (Array.isArray(v) ? v : []);
  const str = (v) => String(v ?? '').trim();
  const counts = (o, keys) => Object.fromEntries(keys.map((k) => [k, statNum(obj(o)[k])]));
  const block = (b) => ({ ...counts(b, ['sessions', ...STEP_KEYS]), errors: counts(obj(b).errors, ERROR_KEYS) });
  const metric = (m) => {
    const x = obj(m);
    const p75 = x.p75 == null || !Number.isFinite(Number(x.p75)) ? null : statNum(x.p75);
    return { ...counts(x, ['samples', 'good', 'needsWork', 'poor']), p75: statNum(x.samples) ? p75 : null };
  };
  const f = obj(d.funnel);
  const r = obj(d.returning);
  const sp = obj(d.speed);
  const rules = obj(sp.metrics);
  return {
    detailed: statNum(obj(f.all).sessions),
    paidSessions: statNum(d.paidSessions),
    campaigns: statList(d.campaigns),
    languages: statList(d.languages),
    timezones: statList(d.timezones),
    tools: statList(d.tools),
    zips: statList(d.zips),
    actions: statList(d.actions),
    situations: statList(obj(d.choices).situations),
    routes: statList(obj(d.choices).routes),
    clicks: arr(d.clicks).map((c) => ({ kind: str(c?.kind), place: str(c?.place), value: statNum(c?.value) })).filter((c) => c.value > 0),
    returning: {
      ...counts(r, ['sessions', 'new', 'returning']),
      visits: counts(r.visits, VISIT_KEYS),
      sinceFirst: counts(r.sinceFirst, SINCE_KEYS),
      leads: { sessions: statNum(obj(r.leads).sessions), visits: counts(obj(r.leads).visits, VISIT_KEYS), sinceFirst: counts(obj(r.leads).sinceFirst, SINCE_KEYS) },
    },
    pages: arr(d.pages).map((p) => ({
      path: str(p?.path),
      ...counts(p, ['views', 'entrances', 'exits', 'bounces', 'timedViews', 'medianActiveSeconds', 'leadSessions', 'leads', 'calls', 'texts']),
      scroll: counts(obj(p).scroll, SCROLL_KEYS),
    })).filter((p) => p.path && p.views + p.entrances > 0),
    funnel: {
      all: block(f.all),
      byDevice: Object.fromEntries(DEVICE_KEYS.map((k) => [k, block(obj(f.byDevice)[k])])),
      bySource: Object.fromEntries(ARRIVAL_KEYS.map((k) => [k, block(obj(f.bySource)[k])])),
    },
    sourceLanding: arr(d.sourceLanding).map((x) => ({ type: str(x?.type), label: str(x?.label), landing: str(x?.landing), sessions: statNum(x?.sessions), leads: statNum(x?.leads) })).filter((x) => x.sessions > 0),
    speed: {
      rules: Object.fromEntries(SPEED_KEYS.map((k) => {
        const x = obj(rules[k]);
        return [k, Number.isFinite(Number(x.good)) && Number.isFinite(Number(x.poor)) && x.good !== null && x.poor !== null ? { good: Number(x.good), poor: Number(x.poor) } : null];
      })),
      site: Object.fromEntries(SPEED_KEYS.map((k) => [k, metric(obj(sp.site)[k])])),
      pages: arr(sp.pages).map((p) => ({ path: str(p?.path), ...Object.fromEntries(SPEED_KEYS.map((k) => [k, metric(obj(p)[k])])) })).filter((p) => p.path),
    },
    problems: { scriptErrors: statList(obj(d.problems).scriptErrors), notFound: statList(obj(d.problems).notFound) },
  };
}

// Referring sites fold under their source with the same rule the site's tracker uses (static/analytics.js).
const SEARCH_HOST = /google|bing|duckduckgo|yahoo/;
const SOCIAL_HOST = /youtube|facebook|instagram|linkedin|tiktok|reddit/;
const hostSource = (h) => (SEARCH_HOST.test(h) ? 'search' : SOCIAL_HOST.test(h) ? 'social' : 'referral');
const SOURCE_NAMES = { search: 'Search', direct: 'Direct', social: 'Social', referral: 'Other sites' };

// Long ledgers show their first rows and a "Show all" button.
function foldRows(el, limit) {
  const rows = [...el.querySelectorAll('tbody tr[data-fold]')];
  if (rows.length <= limit) return;
  rows.forEach((tr, i) => { tr.hidden = i >= limit; });
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'textbtn list-more';
  b.setAttribute('aria-expanded', 'false');
  b.textContent = `Show all ${fmt(rows.length)}`;
  b.addEventListener('click', () => {
    const open = b.getAttribute('aria-expanded') !== 'true';
    rows.forEach((tr, i) => { tr.hidden = !open && i >= limit; });
    b.setAttribute('aria-expanded', String(open));
    b.textContent = open ? 'Show fewer' : `Show all ${fmt(rows.length)}`;
  });
  el.appendChild(b);
}

function renderAnalytics(data, site) {
  const t = data.totals;
  const prev = data.previous;
  const against = `vs previous ${fmt(data.days)} day${data.days === 1 ? '' : 's'}`;
  const range = `${dayShort(data.range.from)} to ${dayShort(data.range.to)}`;
  const chip = (cur, before) => (prev && before != null ? changeChip(cur, before, { against }) : `<span>${esc(range)}</span>`);

  // KPI cards with the change against the previous period of the same length (when the reply has one). With no
  // visit recorded in the range each card says so in words: "0 visits, 0.00 a visit, 0 s" would read as a measurement.
  const noVisits = !t.sessions;
  $('#analytics-kpis').innerHTML = noVisits ? [
    kpiCard({ icon: 'eye', label: 'Visits', words: 'None recorded', foot: prev?.sessions ? changeChip(0, prev.sessions, { against }) : `<span>${esc(range)}</span>` }),
    kpiCard({ icon: 'users', label: 'Visitors', words: 'None recorded' }),
    kpiCard({ icon: 'file', label: 'Page views', words: 'None recorded' }),
    kpiCard({ icon: 'clock', label: 'Average time on site', words: 'Not measured' }),
  ].join('') : [
    kpiCard({ icon: 'eye', label: 'Visits', value: fmt(t.sessions), foot: chip(t.sessions, prev?.sessions) }),
    kpiCard({ icon: 'users', label: 'Visitors', value: fmt(t.uniqueVisitors), foot: chip(t.uniqueVisitors, prev?.uniqueVisitors) }),
    kpiCard({ icon: 'file', label: 'Page views', value: fmt(t.pageViews), foot: `${prev && prev.pageViews != null ? changeChip(t.pageViews, prev.pageViews) : ''}<span>${esc(t.pagesPerSession.toFixed(2))} a visit</span>` }),
    kpiCard({ icon: 'clock', label: 'Average time on site', value: duration(t.avgDurationSeconds), foot: `<span>${esc(`${duration(t.medianDurationSeconds)} median, ${duration(t.totalDurationSeconds)} in all`)}</span>` }),
  ].join('');

  // Visits per day: a line, with leads per day in a gold strip under it when the reply has them.
  const daily = data.daily;
  const n = daily.length;
  const hasLeads = daily.some((d) => d.leads != null);
  const hasViews = daily.some((d) => d.pageViews != null);
  const hasVisitors = daily.some((d) => d.visitors != null);
  const peakDay = daily.reduce((best, d, i) => (d.sessions > (daily[best]?.sessions ?? -1) ? i : best), 0);
  $('#analytics-range').textContent = n ? `${dayShort(daily[0].day)} to ${dayShort(daily[n - 1].day)}, ${zoneName(data.dayZone)}` : '';
  $('#analytics-traffic-note').innerHTML = hasLeads && t.sessions ? '<span class="lg"><i class="lg-line"></i>Visits</span><span class="lg"><i class="lg-bar lead"></i>Leads</span>' : '';
  const plural = (v, one, many) => (v === 1 ? one : many);
  drawChart($('#analytics-traffic'), {
    kind: 'line', height: 240, points: t.sessions ? daily : [], value: (d) => d.sessions,
    label: `Visits per day${n ? `, ${dayShort(daily[0].day)} to ${dayShort(daily[n - 1].day)}` : ''}`,
    strip: hasLeads ? { name: 'Leads', value: (d) => d.leads || 0 } : null,
    xTicks: (W, count) => tickEvery(count, W < 480 ? 4 : count <= 10 ? count : 6), xLabel: (d) => dayShort(d.day),
    labelIdx: [n - 1, peakDay],
    tip: (d) => ({
      title: dayLong(d.day),
      rows: [
        { value: fmt(d.sessions), label: plural(d.sessions, 'visit', 'visits'), key: 'series' },
        d.pageViews != null && { value: fmt(d.pageViews), label: plural(d.pageViews, 'page view', 'page views') },
        d.visitors != null && { value: fmt(d.visitors), label: plural(d.visitors, 'visitor', 'visitors') },
        d.leads != null && { value: fmt(d.leads), label: plural(d.leads, 'lead', 'leads'), key: 'lead' },
      ].filter(Boolean),
    }),
    table: {
      caption: 'Visits per day',
      head: ['Day', 'Visits', hasViews && 'Page views', hasVisitors && 'Visitors', hasLeads && 'Leads'].filter(Boolean),
      rows: daily.map((d) => [dayLong(d.day), fmt(d.sessions), hasViews && fmt(d.pageViews), hasVisitors && fmt(d.visitors), hasLeads && fmt(d.leads)].filter((c) => c !== false)),
    },
    empty: 'No visits were recorded in this date range.',
  });

  // From visit to sale, as one statement: the site's own count, then what became of the same days' leads in HQ.
  const ev = data.events;
  const row = (label, rate, value, cls = '') => `<tr${cls ? ` class="${cls}"` : ''}><th scope="row">${esc(label)}</th><td class="soft">${esc(rate)}</td><td>${esc(value)}</td></tr>`;
  const foot = [
    ev && prev?.leads != null ? `${fmt(ev.leads)} requests, ${changeChip(ev.leads, prev.leads, { percent: false })} against the previous ${fmt(data.days)} days.` : '',
    ev && (ev.callClicks || ev.textClicks) ? `Also ${fmt(ev.callClicks)} taps on the phone number and ${fmt(ev.textClicks)} on text.` : '',
  ].filter(Boolean).join(' ');
  // With no visit and no form step in the range, the website half is one line of words, not three zeros.
  const websiteRows = noVisits && !(ev && (ev.formStarts || ev.leads))
    ? '<tr><td class="none" colspan="3">No visits were recorded in these days</td></tr>'
    : `${row('Visits', '', fmt(t.sessions))}
      ${ev ? row('Started the offer form', t.sessions ? `${rateText(ev.formStarts, t.sessions)} of visits` : '', fmt(ev.formStarts)) : ''}
      ${ev ? row('Sent a request', ev.formStarts ? `${rateText(ev.leads, ev.formStarts)} of starts` : '', fmt(ev.leads)) : ''}`;
  $('#analytics-funnel').innerHTML = `<div class="card-head"><div><h3>From visit to sale</h3><p class="card-sub">${esc(range)}</p></div></div>
    <table class="ledger"><tbody>
      <tr class="group"><th scope="colgroup" colspan="3">On the website</th></tr>
      ${websiteRows}
      <tr class="group"><th scope="colgroup" colspan="3">In HQ, leads received on these days</th></tr>
    </tbody><tbody id="statement-hq"><tr><td class="none" colspan="3">Counting leads…</td></tr></tbody></table>
    ${foot ? `<p class="note statement-foot">${foot}</p>` : ''}`;
  loadStatementLeads(site, data);

  // Where visits came from, and the devices they used: each a share of all visits.
  const srcBox = $('#analytics-sources');
  srcBox.hidden = !data.lists.referrers.length;
  srcBox.innerHTML = '<div class="card-head"><div><h3>Where visits came from</h3><p class="card-sub">Share of visits</p></div></div><div></div>';
  drawDonut(srcBox.lastElementChild, { rows: data.lists.referrers.map((s) => ({ label: SOURCE_NAMES[s.key] || capFirst(s.key || '(not set)'), value: s.value })), center: fmt(t.sessions), centerLabel: 'visits', label: 'Where visits came from' });
  const devBox = $('#analytics-devices');
  devBox.hidden = !data.lists.devices.length;
  devBox.innerHTML = '<div class="card-head"><div><h3>Devices</h3><p class="card-sub">Share of visits</p></div></div><div></div>';
  drawDonut(devBox.lastElementChild, { rows: data.lists.devices.map((s) => ({ label: capFirst(s.key || '(not set)'), value: s.value })), center: fmt(data.lists.devices.reduce((m, s) => m + s.value, 0)), centerLabel: 'visits', label: 'Devices used for visits' });

  // Hours of the day: 24 small columns in hour order, in the zone the reply names.
  const hoursBox = $('#analytics-hours');
  hoursBox.hidden = !data.hasHours;
  if (data.hasHours) {
    hoursBox.innerHTML = `<div class="card-head"><div><h3>Visits by hour</h3><p class="card-sub">${esc(zoneName(data.hourZone))}</p></div></div><div class="chart" id="analytics-hours-chart"></div>`;
    const peak = data.hours.reduce((best, h, i) => (h.value > data.hours[best].value ? i : best), 0);
    drawChart($('#analytics-hours-chart'), {
      kind: 'columns', height: 132, points: data.hours, value: (h) => h.value,
      label: `Visits by hour of day, ${zoneName(data.hourZone)}`,
      xTicks: () => [0, 6, 12, 18], xLabel: (h) => hourName(h.hour), labelIdx: [peak],
      tip: (h) => ({ title: `${hourName(h.hour)} to ${hourName(h.hour + 1)}`, rows: [{ value: fmt(h.value), label: h.value === 1 ? 'visit' : 'visits', key: 'series' }] }),
      table: { caption: `Visits by hour, ${zoneName(data.hourZone)}`, head: ['Hour', 'Visits'], rows: data.hours.map((h) => [`${hourName(h.hour)} to ${hourName(h.hour + 1)}`, fmt(h.value)]) },
    });
  } else hoursBox.innerHTML = '';

  // Top pages: each page's views, and the share of all visits that began on it.
  const entries = new Map(data.lists.entryPages.map((e) => [e.key, e.value]));
  const viewed = new Set(data.lists.topPages.map((p) => p.key));
  const pages = [...data.lists.topPages, ...data.lists.entryPages.filter((e) => !viewed.has(e.key)).map((e) => ({ key: e.key, value: null }))];
  const pageBox = $('#analytics-pages');
  pageBox.hidden = !pages.length;
  pageBox.innerHTML = pages.length
    ? `<div class="card-head"><div><h3>Top pages</h3><p class="card-sub">Views, and the share of visits that started on the page</p></div></div><div class="table-wrap"><table><thead><tr><th>Page</th><th class="num-col">Views</th><th class="num-col">Visits started here</th></tr></thead><tbody>${pages.map((p) => `<tr data-fold><td class="path">${esc(p.key || '(not set)')}</td><td class="num-col"><strong>${p.value == null ? '—' : fmt(p.value)}</strong></td><td class="num-col">${entries.has(p.key) ? shareText(entries.get(p.key), t.sessions) : '—'}</td></tr>`).join('')}</tbody></table></div>`
    : '';
  if (pages.length) { foldRows(pageBox, 8); pageBox.querySelector('.list-more')?.classList.add('pad'); }

  // Referring sites and campaigns: ranked bars.
  const hosts = data.lists.referrerHosts.map((h) => ({ label: h.key.replace(/^www\./, '') || '(not set)', value: h.value }));
  const campaigns = data.lists.campaigns.map((c) => ({ label: c.key || '(not set)', value: c.value }));
  const refBox = $('#analytics-referrers');
  refBox.hidden = !hosts.length && !campaigns.length;
  refBox.innerHTML = `<div class="card-head"><div><h3>Referring sites</h3><p class="card-sub">Visits from each site</p></div></div><div id="analytics-hosts"></div>${campaigns.length ? '<h4 class="sub-head">Campaigns</h4><div id="analytics-campaigns"></div>' : ''}`;
  barList($('#analytics-hosts'), hosts.slice(0, 8), { empty: 'No referring sites' });
  if (campaigns.length) barList($('#analytics-campaigns'), campaigns.slice(0, 6));

  // Reference: browsers, systems, last pages and places, as short lines of text.
  const refs = [['Browsers', 'browsers'], ['Systems', 'operatingSystems'], ['Last page seen', 'exitPages'], ['Countries', 'countries'], ['States', 'regions'], ['Cities', 'cities']]
    .filter(([, key]) => data.lists[key].length);
  const groupBox = $('#analytics-groups');
  groupBox.hidden = !refs.length;
  groupBox.innerHTML = refs.length
    ? `<div class="card-head"><div><h3>For reference</h3><p class="card-sub">Share of visits</p></div></div><dl>${refs.map(([name, key]) => `<dt>${esc(name)}</dt><dd>${data.lists[key].slice(0, 6).map((e) => `<span>${esc(e.key || '(not set)')} ${shareText(e.value, t.sessions)}</span>`).join(' ')}</dd>`).join('')}</dl>`
    : '';
}

// ---------- Sections ----------
// Each section is a short page of cards answering one of the owner's questions. A card with nothing behind it says
// so in words: NOTHING when no day in the range has the detailed figures, a sentence of its own when they exist and
// simply hold none of what it shows.
const NOTHING = 'Nothing recorded for these days yet.';
const ARRIVAL_NAMES = { paid: 'Ad click', campaign: 'Campaign link', search: 'Search', social: 'Social media', referral: 'Another site', direct: 'Directly', '(other)': 'Other' };
const DEVICE_NAMES = { Mobile: 'Phones', Tablet: 'Tablets', Desktop: 'Computers' };
const ERROR_NAMES = { address: 'The address (street, city or ZIP)', situation: 'A choice left unanswered', contact: 'Name, phone or e-mail', consent: 'The consent box', submit: 'Sending failed' };
const SITUATION_NAMES = {
  direct: 'I may want to sell directly', repairs: 'The property needs major repairs', inherited: 'I inherited the property', vacant: 'The property is vacant',
  tenants: 'There are tenant or rental issues', deadline: 'I am relocating or facing a deadline', listing: 'I am considering listing', unsure: 'I am unsure what to do', other: 'Other',
};
const ROUTE_NAMES = { ...ROUTES, both_numbers: 'Get both numbers', repair_check: 'Repair reality check', relaunch: 'Listing relaunch review', owner_checkin: 'Out-of-town owner check-in' };
const ACTION_NAMES = {
  offer_flow_open: 'Opened the offer form', video_play: 'Played a video', faq_open: 'Opened a question in a list of questions', language_switch: 'Switched language',
  out_of_area: 'Typed an address outside Kern County', contact_card: 'Saved the contact card', assistant_open: 'Opened Ask a question',
  assistant_question: 'Asked a question (each one counts)', assistant_answer: 'Got an answer', assistant_handoff: 'Was pointed to Nathanael',
};
const PLACE_NAMES = { header: 'Top bar', hero: 'Photo header', body: 'In the page', footer: 'Footer', bar: 'Phone bar at the bottom', form: 'In the form', '(other)': 'Elsewhere' };
const KIND_NAMES = { phone: 'Call', text: 'Text', email: 'E-mail' };
const VISIT_NAMES = { 1: 'First visit', 2: 'Second visit', '3-5': 'Third to fifth', '6+': 'Sixth or later' };
const SINCE_NAMES = { 0: 'Same day', '1-7': '1 to 7 days', '8-30': '8 to 30 days', '31+': 'More than 30 days' };
const SPEED_INFO = {
  lcp: { label: 'Main content shows', icon: 'gauge', what: 'How long until the main part of the page shows.' },
  inp: { label: 'Response to a tap', icon: 'tap', what: 'How long the page takes to react to a tap, a click or a key.' },
  cls: { label: 'Page stays still', icon: 'layout', what: 'How much the page jumps while it loads; 0 means it does not move at all.' },
};
const speedValue = (key, v) => (key === 'cls' ? (v / 1000).toFixed(2) : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
// Google's bands, by the thresholds the reply carries: good is at most `good`, poor is more than `poor`.
const speedStatus = (key, m, rules) => {
  const rule = rules[key];
  if (m.p75 == null || !rule) return null;
  return m.p75 <= rule.good ? ['good', 'Good'] : m.p75 > rule.poor ? ['critical', 'Poor'] : ['warning', 'Needs work'];
};
const speedPill = (key, m, rules) => { const s = speedStatus(key, m, rules); return s ? `<span class="pill ${s[0]}">${esc(s[1])}</span>` : ''; };
const pathName = (p) => (p === '(other)' ? 'Other pages' : p === '(none)' ? 'Not known' : p);
const zoneLabel = (tz) => (tz === 'America/Los_Angeles' ? 'Pacific time (Los Angeles)' : tz === '(other)' ? 'Other time zones' : tz.replace(/_/g, ' '));
const campaignLabel = (key) => (key === '(other)' ? 'Other campaigns' : key.split(' / ').map((p) => (p === '(none)' ? '–' : p)).join(' / '));
const per100 = (n, of) => (of ? ((n / of) * 100).toFixed(1) : '—');
const named = (list, names) => list.map((e) => ({ label: names[e.key] || (e.key === '(other)' ? 'Other' : e.key), value: e.value }));
const emptyText = (det, recorded) => (det.detailed ? recorded : NOTHING);
const statCard = ({ span = 'span-12', title, sub = '', tools = '', body = '', flush = false, cls = '' }) => `<div class="card${flush ? ' card-flush' : ''} ${span}${cls ? ` ${cls}` : ''}"><div class="card-head"><div><h3>${esc(title)}</h3>${sub ? `<p class="card-sub">${esc(sub)}</p>` : ''}</div>${tools ? `<div class="card-tools">${tools}</div>` : ''}</div>${body}</div>`;
const emptyP = (text) => `<p class="empty">${esc(text)}</p>`;
const selectHtml = (stat, label, current, groups) => `<label>${esc(label)}<select data-stat="${esc(stat)}">${groups.map(([group, options]) => {
  const opts = options.map(([value, text]) => `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(text)}</option>`).join('');
  return group ? `<optgroup label="${esc(group)}">${opts}</optgroup>` : opts;
}).join('')}</select></label>`;
// A ranked list as bars, with every entry in a table view when only the first ones are drawn.
function barsWithTable(el, rows, { limit = 8, empty, caption, head }) {
  barList(el, rows.slice(0, limit), { empty });
  if (rows.length > limit) el.appendChild(tableView({ caption, head, rows: rows.map((r) => [r.label, fmt(r.value)]) }));
}

// Which pages bring sellers: one table, most viewed first, 15 rows and a button for the rest.
function sectionPages(host, det) {
  const orders = { views: 'Most viewed', entrances: 'Most visits began there', leadSessions: 'Most visits that sent a lead', leads: 'Most leads sent from it', taps: 'Most call and text taps' };
  const value = (p) => (pagesOrder === 'taps' ? p.calls + p.texts : p[pagesOrder] || 0);
  const pages = [...det.pages].sort((a, b) => value(b) - value(a) || b.views - a.views || (a.path < b.path ? -1 : 1));
  // The column the table is ordered by is set in bold, as the Overview's tables set their main figure.
  const figure = (key, n) => (key === pagesOrder ? `<strong>${fmt(n)}</strong>` : fmt(n));
  const rows = pages.map((p) => `<tr data-fold><td class="path">${esc(pathName(p.path))}</td>
    <td class="num-col">${figure('views', p.views)}</td>
    <td class="num-col">${figure('entrances', p.entrances)}</td>
    <td class="num-col">${p.entrances ? esc(shareText(p.bounces, p.entrances)) : '—'}</td>
    <td class="num-col">${p.timedViews ? esc(duration(p.medianActiveSeconds)) : '—'}</td>
    <td class="num-col">${p.views ? esc(shareText(p.scroll['100'], p.views)) : '—'}</td>
    <td class="num-col">${figure('leadSessions', p.leadSessions)}</td>
    <td class="num-col">${figure('leads', p.leads)}</td>
    <td class="num-col">${figure('taps', p.calls + p.texts)}</td></tr>`).join('');
  host.innerHTML = `<div class="grid">${statCard({
    flush: true, title: 'Pages', sub: pages.length ? `${fmt(pages.length)} pages, ${orders[pagesOrder].toLowerCase()} first` : 'Each page people read, with what they did there',
    tools: pages.length ? selectHtml('pages-order', 'Order', pagesOrder, [['', Object.entries(orders)]]) : '',
    body: pages.length
      ? `<div class="table-wrap wide"><table><caption class="sr-only">Pages of the site</caption><thead><tr><th scope="col">Page</th><th scope="col" class="num-col">Views</th><th scope="col" class="num-col">Visits that began here</th><th scope="col" class="num-col">Left without a second page</th><th scope="col" class="num-col">Typical time on the page</th><th scope="col" class="num-col">Read to the end</th><th scope="col" class="num-col">Visits that went on to send a lead</th><th scope="col" class="num-col">Leads sent from the page</th><th scope="col" class="num-col">Call and text taps</th></tr></thead><tbody>${rows}</tbody></table></div><p class="note">Typical time is the middle value of the time people spent reading the page. Read to the end counts views that scrolled to the bottom. A visit that read several pages before sending a lead counts on each of them.</p>`
      : emptyP(emptyText(det, 'No page views were recorded in these days.')),
  })}</div>`;
  if (pages.length) foldRows(host.querySelector('.card'), 15);
}

// Where people give up in the form: the steps on one scale, how many were lost between them, and the errors met.
function sectionForm(host, det) {
  const f = det.funnel;
  const b = f.byDevice[formFilter] || f.bySource[formFilter] || f.all;
  const ARRIVAL_PHRASE = { paid: 'that came from an ad click', campaign: 'that came from a campaign link', search: 'that came from a search', social: 'that came from social media', referral: 'that came from another site', direct: 'that came directly' };
  const filterName = formFilter === 'all' ? 'all visits' : DEVICE_NAMES[formFilter] ? `visits on ${DEVICE_NAMES[formFilter].toLowerCase()}` : `visits ${ARRIVAL_PHRASE[formFilter] || ''}`.trim();
  const countLine = formFilter === 'all' ? `All ${fmt(b.sessions)} visits` : `${fmt(b.sessions)} ${filterName}`;
  const filter = det.detailed ? selectHtml('form-filter', 'Show', formFilter, [
    ['', [['all', `All visits (${fmt(f.all.sessions)})`]]],
    ['By device', DEVICE_KEYS.map((k) => [k, `${DEVICE_NAMES[k]} (${fmt(f.byDevice[k].sessions)})`])],
    ['By how they arrived', ARRIVAL_KEYS.map((k) => [k, `${ARRIVAL_NAMES[k]} (${fmt(f.bySource[k].sessions)})`])],
  ]) : '';
  // The chain a visitor walks. "started" and "step1" are the same moment, reported twice: at once, and with the
  // page's later updates. Step 3 exists only on the family form (the offer form is sent from its step 3), so it is
  // shown beside the chain, not in it.
  const chain = [
    ['seen', 'Saw the form', ''],
    ['started', 'Started it', 'Finished the first step, reported at once'],
    ['step1', 'Finished step 1, the address', 'The same moment, reported with the page’s later updates'],
    ['step2', 'Finished step 2, the situation', ''],
    ['submitted', 'Pressed send', ''],
    ['sent', 'Lead received', 'The request was stored'],
  ];
  let funnel;
  if (!b.sessions) funnel = emptyP(det.detailed ? 'No visits of this kind in these days.' : NOTHING);
  else if (!b.seen && !b.started && !b.sent) funnel = emptyP(`None of these ${fmt(b.sessions)} visits reached the form.`);
  else {
    const max = Math.max(1, ...STEP_KEYS.map((k) => b[k]));
    const drops = chain.slice(0, -1).map(([key], i) => (key === 'started' ? -Infinity : b[key] - b[chain[i + 1][0]]));
    const most = Math.max(...drops);
    const lostLine = (i) => {
      const [key] = chain[i];
      const next = chain[i + 1];
      if (!next) return '';
      const d = b[key] - b[next[0]];
      if (key === 'started') {
        if (d > 0) return `<span class="lost">${fmt(d)} of these were not reported again with the later updates</span>`;
        if (d < 0) return `<span class="lost">${fmt(-d)} fewer than the line below: some browsers could not report the start at once</span>`;
        return '';
      }
      if (d < 0) return `<span class="lost">${fmt(-d)} fewer than the step below: some browsers could not report this step</span>`;
      if (!d) return b[key] ? '<span class="lost">Nobody stopped here</span>' : '';
      const words = key === 'submitted' ? `${fmt(d)} pressed send without a lead arriving` : `${fmt(d)} went no further`;
      return `<span class="lost${d === most ? ' most' : ''}">${words} (${esc(shareText(d, b[key]))})${d === most ? ', the largest drop' : ''}</span>`;
    };
    const row = ([key, label, note], i, aside = false) => `<li${aside ? ' class="aside"' : ''}><span class="nm">${esc(label)}${note ? `<small>${esc(note)}</small>` : ''}</span><span class="v">${fmt(b[key])}</span><span class="pc">${b.seen ? esc(shareText(b[key], b.seen) || '0%') : ''}</span><span class="track"><span class="bar${key === 'sent' ? ' lead' : ''}" style="width:${((b[key] / max) * 100).toFixed(1)}%"></span></span>${aside ? '' : lostLine(i)}</li>`;
    const items = chain.map((step, i) => row(step, i));
    items.splice(4, 0, row(['step3', 'Finished step 3', 'Only the family form has a step 3. The offer form is sent from its step 3, so this is not a stop on the way.'], -1, true));
    funnel = `<ol class="funnel" aria-label="Form steps for ${esc(filterName)}">${items.join('')}</ol>`;
  }
  const errors = ERROR_KEYS.map((k) => ({ label: ERROR_NAMES[k], value: b.errors[k] })).filter((e) => e.value > 0).sort((x, y) => y.value - x.value);
  host.innerHTML = `<div class="grid">
    ${statCard({ span: 'span-8', title: 'Where people stop in the form', sub: `${b.sessions ? `${countLine}. ` : ''}Each step counts the visits that reached it; the share is of those who saw the form`, tools: filter, body: `<div id="stat-funnel">${funnel}</div>` })}
    ${statCard({ span: 'span-4', title: 'Errors they met', sub: b.seen ? `Visits that met each kind, of the ${fmt(b.seen)} that saw the form` : 'Visits that met each kind of error in the form', body: '<div id="stat-errors"></div>' })}
    ${statCard({ span: 'span-6', title: 'Situations they picked', sub: 'Answers chosen in the form’s second step', body: '<div id="stat-situations"></div>' })}
    ${statCard({ span: 'span-6', title: 'Paths they looked at', sub: 'Options picked on Which path fits and the Seller Tools pages', body: '<div id="stat-routes"></div>' })}
  </div>`;
  if (b.sessions && (b.seen || b.started || b.sent)) {
    const all = [...chain.slice(0, 4), ['step3', 'Finished step 3 (family form only)'], ...chain.slice(4)];
    $('#stat-funnel').appendChild(tableView({ caption: `Form steps, ${filterName}`, head: ['Step', 'Visits', 'Share of those who saw the form'], rows: all.map(([key, label]) => [label, fmt(b[key]), b.seen ? shareText(b[key], b.seen) || '0%' : '']) }));
  }
  barList($('#stat-errors'), errors, { empty: !det.detailed ? NOTHING : !b.seen ? 'Nobody in these visits saw the form.' : 'Nobody met an error in the form.' });
  barList($('#stat-situations'), named(det.situations, SITUATION_NAMES), { empty: emptyText(det, 'No situation was picked in these days.') });
  barList($('#stat-routes'), named(det.routes, ROUTE_NAMES), { empty: emptyText(det, 'No path was picked in these days.') });
}

// Which sources bring sellers: each way of arriving with its leads, the campaigns and ad clicks, then every pair of
// source and landing page.
function sectionSources(host, det) {
  const types = ARRIVAL_KEYS.map((k) => ({ key: k, ...det.funnel.bySource[k] })).filter((t) => t.sessions > 0).sort((a, b) => b.sessions - a.sessions);
  const arrival = types.length
    ? `<div class="table-wrap"><table class="ledger plain"><thead><tr><th scope="col">How they arrived</th><th scope="col" class="num">Visits</th><th scope="col" class="num">Share of visits</th><th scope="col" class="num">Leads</th><th scope="col" class="num">Leads per 100 visits</th></tr></thead><tbody>${types.map((t) => `<tr><th scope="row">${esc(ARRIVAL_NAMES[t.key])}</th><td>${fmt(t.sessions)}</td><td class="soft">${esc(shareText(t.sessions, det.detailed))}</td><td>${fmt(t.sent)}</td><td>${esc(per100(t.sent, t.sessions))}</td></tr>`).join('')}</tbody></table></div>
      <p class="note statement-foot">An ad click counts first, then campaign links, then where the browser came from, so each visit is in one row.</p>`
    : emptyP(emptyText(det, 'No visits were recorded in these days.'));
  const pairs = det.sourceLanding;
  const table = pairs.length
    ? `<div class="table-wrap mid-table"><table><caption class="sr-only">Visits by source and landing page</caption><thead><tr><th scope="col">How they arrived</th><th scope="col">From</th><th scope="col">First page</th><th scope="col" class="num-col">Visits</th><th scope="col" class="num-col">Leads</th><th scope="col" class="num-col">Leads per 100 visits</th></tr></thead><tbody>${pairs.map((p) => `<tr data-fold><td>${esc(ARRIVAL_NAMES[p.type] || p.type)}</td><td class="path">${esc(p.label === '(none)' ? '–' : p.label === '(other)' ? 'Other' : p.type === 'campaign' || p.type === 'paid' ? campaignLabel(p.label) : p.label)}</td><td class="path">${esc(pathName(p.landing))}</td><td class="num-col"><strong>${fmt(p.sessions)}</strong></td><td class="num-col">${fmt(p.leads)}</td><td class="num-col">${esc(per100(p.leads, p.sessions))}</td></tr>`).join('')}</tbody></table></div>`
    : emptyP(emptyText(det, 'No visits were recorded in these days.'));
  const ads = det.detailed
    ? `<div class="figure-line"><b>${fmt(det.paidSessions)}</b><span>${det.paidSessions === 1 ? 'visit' : 'visits'} came from an ad click${det.paidSessions ? `, ${esc(shareText(det.paidSessions, det.detailed))} of visits` : ''}</span></div><h4 class="sub-head">Campaigns</h4><div id="stat-campaigns"></div>`
    : emptyP(NOTHING);
  host.innerHTML = `<div class="grid">
    ${statCard({ span: 'span-8', title: 'How they arrived', sub: det.detailed ? `${fmt(det.detailed)} visits, and the leads they sent` : 'Each visit’s way in, and the leads they sent', body: arrival })}
    ${statCard({ span: 'span-4', title: 'Ads and campaigns', sub: 'Visits from an ad, and from links with campaign labels', body: ads })}
    ${statCard({ span: 'span-12', flush: true, title: 'Where each source landed', sub: 'The site or campaign they came from and the first page they saw, most visits first', body: table })}
  </div>`;
  if (det.detailed) barsWithTable($('#stat-campaigns'), det.campaigns.map((c) => ({ label: campaignLabel(c.key), value: c.value })), { limit: 6, empty: 'No visit in these days came from a link with campaign labels.', caption: 'Campaigns', head: ['Source / medium / campaign', 'Visits'] });
  if (pairs.length) foldRows(host.querySelector('.card-flush'), 15);
}

// Who the visitors are: new or returning, how long before they write, language, time zone, the ZIP codes they typed,
// the tools they used, where they tapped to call or text, and what else they did.
function sectionVisitors(host, det) {
  const r = det.returning;
  const L = r.leads;
  const later = L.sinceFirst['8-30'] + L.sinceFirst['31+'];
  const before = L.sessions
    ? `<p class="lede">${fmt(L.visits['1'])} of the ${fmt(L.sessions)} ${L.sessions === 1 ? 'lead' : 'leads'} came on the person’s first visit to the site.${later ? ` ${fmt(later)} had first come more than a week before.` : ''}</p><h4 class="sub-head">Which visit they wrote on</h4><div id="stat-lead-visits"></div><h4 class="sub-head">Days since their first visit</h4><div id="stat-lead-since"></div>`
    : emptyP(emptyText(det, 'No lead in these days came from a browser that counts its visits.'));
  const places = [...new Set(det.clicks.map((c) => c.place))].sort((a, b) => Object.keys(PLACE_NAMES).indexOf(a) - Object.keys(PLACE_NAMES).indexOf(b));
  const tap = (kind, place) => det.clicks.filter((c) => c.kind === kind && c.place === place).reduce((n, c) => n + c.value, 0);
  const taps = places.length
    ? `<div class="table-wrap"><table><caption class="sr-only">Taps on call, text and e-mail links by place</caption><thead><tr><th scope="col">Where on the page</th>${Object.values(KIND_NAMES).map((k) => `<th scope="col" class="num-col">${esc(k)}</th>`).join('')}</tr></thead><tbody>${places.map((p) => `<tr><td>${esc(PLACE_NAMES[p] || p)}</td>${Object.keys(KIND_NAMES).map((k) => `<td class="num-col">${fmt(tap(k, p))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
    : emptyP(emptyText(det, 'Nobody tapped a phone number, text or e-mail link in these days.'));
  host.innerHTML = `<div class="grid">
    ${statCard({ span: 'span-4', title: 'New and returning', sub: `Which visit it was for that browser${r.sessions ? `, from ${fmt(r.sessions)} visits that could tell` : ''}`, body: '<div id="stat-visits"></div>' })}
    ${statCard({ span: 'span-4', title: 'Before they wrote', sub: 'Leads whose browser counts its visits', body: before })}
    ${statCard({ span: 'span-4', title: 'Language', sub: 'The language the browser is set to', body: '<div id="stat-languages"></div>' })}
    ${statCard({ span: 'span-4', title: 'Time zone', sub: 'The clock of the visitor’s device', body: `${det.timezones.length ? '<p class="lede">Pacific time is usually someone local. Another zone is often family out of state, such as an heir handling a parent’s house.</p>' : ''}<div id="stat-zones"></div>` })}
    ${statCard({ span: 'span-4', title: 'ZIP codes typed', sub: 'Kern County ZIP codes typed into an address box', body: '<div id="stat-zips"></div>' })}
    ${statCard({ span: 'span-4', title: 'Seller tools used', sub: 'Page views where each was used', body: '<div id="stat-tools"></div>' })}
    ${statCard({ span: 'span-6', title: 'Taps to call, text or e-mail', sub: 'By where the link was on the page', body: taps })}
    ${statCard({ span: 'span-6', title: 'Other things they did', sub: 'Page views where each happened', body: '<div id="stat-actions"></div>' })}
  </div>`;
  const visitRows = VISIT_KEYS.map((k) => ({ label: VISIT_NAMES[k], value: r.visits[k] }));
  drawDonut($('#stat-visits'), { rows: visitRows, center: fmt(r.sessions), centerLabel: 'visits', label: 'Visits by which visit it was for that browser', empty: emptyText(det, 'No browser reported its visit count in these days.') });
  if (L.sessions) {
    barList($('#stat-lead-visits'), VISIT_KEYS.map((k) => ({ label: VISIT_NAMES[k], value: L.visits[k] })));
    barList($('#stat-lead-since'), SINCE_KEYS.map((k) => ({ label: SINCE_NAMES[k], value: L.sinceFirst[k] })));
  }
  const langs = det.languages.map((l) => ({ label: l.key === '(other)' ? 'Other languages' : languageName(l.key), value: l.value }));
  drawDonut($('#stat-languages'), { rows: langs, center: fmt(langs.reduce((n, l) => n + l.value, 0)), centerLabel: 'visits', label: 'Visits by browser language', empty: emptyText(det, 'No browser reported its language in these days.') });
  barsWithTable($('#stat-zones'), det.timezones.map((z) => ({ label: zoneLabel(z.key), value: z.value })), { empty: emptyText(det, 'No browser reported its time zone in these days.'), caption: 'Visits by time zone', head: ['Time zone', 'Visits'] });
  barsWithTable($('#stat-zips'), det.zips.map((z) => ({ label: z.key === '(other)' ? 'Other ZIP codes' : z.key, value: z.value })), { limit: 10, empty: emptyText(det, 'No ZIP code was typed in these days.'), caption: 'ZIP codes typed', head: ['ZIP code', 'Times typed'] });
  barList($('#stat-tools'), named(det.tools, TOOL_NAMES), { empty: emptyText(det, 'No Seller Tool was used in these days.') });
  barList($('#stat-actions'), named(det.actions, ACTION_NAMES), { empty: emptyText(det, 'Nothing else was recorded in these days.') });
}

// Is the site fast and unbroken: the three speed measures for the whole site, the same by page, then addresses that
// do not exist and script errors.
function sectionSpeed(host, det) {
  const { rules, site } = det.speed;
  const card = (key) => {
    const info = SPEED_INFO[key];
    const m = site[key];
    const value = m.p75 == null
      ? `<div class="kpi-value none">${esc(det.detailed ? 'Not measured yet' : 'Nothing recorded yet')}</div>`
      : `<div class="kpi-value">${esc(speedValue(key, m.p75))}${speedPill(key, m, rules)}</div>`;
    const foot = m.samples
      ? `${fmt(m.samples)} page views measured: ${shareText(m.good, m.samples) || '0%'} good, ${shareText(m.needsWork, m.samples) || '0%'} needs work, ${shareText(m.poor, m.samples) || '0%'} poor`
      : det.detailed ? 'No browser reported it in these days. Some, such as Safari, never do.' : '';
    return `<div class="card kpi speed span-4"><div class="kpi-top"><span class="kpi-label">${esc(info.label)}</span><span class="kpi-ic">${icon(info.icon)}</span></div>${value}<div class="kpi-foot"><p class="what">${esc(info.what)} ${esc(foot)}</p></div></div>`;
  };
  const cell = (key, m) => (m.p75 == null ? '<td class="num-col">—</td>' : `<td class="num-col">${esc(speedValue(key, m.p75))}${speedPill(key, m, rules)}</td>`);
  const pages = det.speed.pages;
  const table = pages.length
    ? `<div class="table-wrap mid-table"><table><caption class="sr-only">Speed by page</caption><thead><tr><th scope="col">Page</th>${SPEED_KEYS.map((k) => `<th scope="col" class="num-col">${esc(SPEED_INFO[k].label)}</th>`).join('')}<th scope="col" class="num-col">Page views measured</th></tr></thead><tbody>${pages.map((p) => `<tr data-fold><td class="path">${esc(pathName(p.path))}</td>${SPEED_KEYS.map((k) => cell(k, p[k])).join('')}<td class="num-col">${fmt(Math.max(...SPEED_KEYS.map((k) => p[k].samples)))}</td></tr>`).join('')}</tbody></table></div>`
    : emptyP(emptyText(det, 'No page was measured in these days.'));
  const ledger = (list, emptyWords, first, head) => (list.length
    ? `<table class="ledger plain"><thead><tr><th scope="col">${esc(first)}</th><th scope="col" class="num">${esc(head)}</th></tr></thead><tbody>${list.map((e) => `<tr data-fold><th scope="row" class="path">${esc(pathName(e.key))}</th><td>${fmt(e.value)}</td></tr>`).join('')}</tbody></table>`
    : emptyP(emptyText(det, emptyWords)));
  host.innerHTML = `<p class="note">Each speed figure is what 3 in 4 page views stayed within (Google’s 75th percentile), with Google’s rating: good, needs work or poor. Only browsers that report these measures count; Safari, on iPhones and Macs, has long not reported them.</p>
  <div class="grid">
    ${SPEED_KEYS.map(card).join('')}
    ${statCard({ span: 'span-12', flush: true, title: 'Speed by page', sub: 'The pages measured most often first', body: table })}
    ${statCard({ span: 'span-6', title: 'Addresses that do not exist', sub: 'People opened these and got the “page not found” page. A frequent one may be a broken link somewhere.', body: ledger(det.problems.notFound, 'None in these days.', 'Address', 'Times opened'), cls: 'stat-notfound' })}
    ${statCard({ span: 'span-6', title: 'Script errors', sub: 'Pages where the browser met an error in the site’s code. An error can stop a button or the form from working.', body: ledger(det.problems.scriptErrors, 'None in these days.', 'Page', 'Errors'), cls: 'stat-errors' })}
  </div>`;
  if (pages.length) foldRows(host.querySelector('.card-flush'), 15);
  for (const cls of ['.stat-notfound', '.stat-errors']) { const el = host.querySelector(cls); if (el) foldRows(el, 10); }
}

const SECTION_RENDER = { pages: sectionPages, form: sectionForm, sources: sectionSources, visitors: sectionVisitors, speed: sectionSpeed };

// Shows one section. The pills appear only when the reply has the detailed figures; otherwise the Overview stays.
function showSection(name) {
  if (!STAT_SECTIONS.includes(name)) name = 'overview';
  analyticsSection = name;
  const data = analyticsData;
  const det = $('#analytics').dataset.site === 'call_harbison' ? data?.detail : null;
  const shown = det ? name : 'overview';
  $('#analytics-sections').hidden = !det;
  document.querySelectorAll('#analytics-sections [data-section]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.section === shown)));
  const overview = $('#analytics-overview');
  const wasHidden = overview.hidden;
  overview.hidden = shown !== 'overview';
  const host = $('#analytics-section');
  host.hidden = shown === 'overview';
  const note = $('#analytics-coverage');
  const total = data?.totals.sessions || 0;
  note.hidden = true;
  if (shown === 'overview') {
    host.textContent = '';
    // Charts drawn while the Overview was hidden took a default width: draw them again at the real one.
    if (wasHidden) for (const [chartHost, cfg] of chartRegistry) if (chartHost.isConnected && overview.contains(chartHost)) renderChart(chartHost, cfg);
    return;
  }
  if (total && det.detailed < total) {
    note.textContent = det.detailed
      ? `These figures cover ${fmt(det.detailed)} of the ${fmt(total)} visits in this range: days recorded before the detailed figures began have totals only, on the Overview.`
      : `The ${fmt(total)} visits in this range were recorded before the detailed figures began: the Overview has their totals.`;
    note.hidden = false;
  }
  SECTION_RENDER[shown](host, det);
}
document.querySelectorAll('#analytics-sections [data-section]').forEach((b) => b.addEventListener('click', () => {
  showSection(b.dataset.section);
  syncUrl({ replace: true });
}));
// The order of the pages table and the visits the form chart shows: the section is drawn again, focus kept.
$('#analytics-section').addEventListener('change', (e) => {
  const select = e.target.closest('select[data-stat]');
  if (!select || !analyticsData) return;
  if (select.dataset.stat === 'pages-order') pagesOrder = select.value;
  if (select.dataset.stat === 'form-filter') formFilter = select.value;
  const stat = select.dataset.stat;
  showSection(analyticsSection);
  $('#analytics-section').querySelector(`select[data-stat="${stat}"]`)?.focus();
});

// The second half of the statement: leads from the same brand created on the same calendar days, and where each
// one stands now. Reads the ordinary leads list (newest 200), so a very busy range is marked "at least".
async function loadStatementLeads(site, data) {
  const request = ++statementRequest;
  const body = $('#statement-hq');
  const row = (label, rate, value, cls = '') => `<tr${cls ? ` class="${cls}"` : ''}><th scope="row">${esc(label)}</th><td class="soft">${esc(rate)}</td><td>${esc(value)}</td></tr>`;
  try {
    const r = await api('leads', { params: { view: 'all', brand: site, limit: '200' } });
    if (request !== statementRequest || !body.isConnected) return;
    const zone = data.dayZone;
    const { from, to } = data.range;
    const inRange = (l) => { const day = dayIn(l.created_at, zone); return day >= from && day <= to; };
    const leads = r.leads.filter((l) => l.status !== 'spam' && inRange(l));
    const oldest = r.leads[r.leads.length - 1];
    const partial = r.leads.length >= r.limit && oldest && dayIn(oldest.created_at, zone) >= from;
    const count = (stages) => leads.filter((l) => stages.includes(l.status)).length;
    const total = leads.length;
    const appointment = count(['appointment_set', 'property_reviewed', 'options_presented', 'under_contract', 'closed_won']);
    const contract = count(['under_contract', 'closed_won']);
    const closed = count(['closed_won']);
    const of = (n) => (total ? `${rateText(n, total)} of leads` : '');
    // No lead on these days is said in words: four zeros ending in "Closed 0" would read as a result.
    body.innerHTML = total ? [
      row('Leads, any channel', partial ? 'at least' : '', fmt(total)),
      row('Reached an appointment', of(appointment), fmt(appointment)),
      row('Went under contract', of(contract), fmt(contract)),
      row('Closed', of(closed), fmt(closed), 'total'),
    ].join('') : '<tr><td class="none" colspan="3">No leads were received on these days</td></tr>';
  } catch (error) {
    if (request === statementRequest && body.isConnected) body.innerHTML = `<tr><td class="none" colspan="3">${esc(error.message || 'Leads could not be counted.')}</td></tr>`;
  }
}

async function loadAnalytics() {
  const request = ++analyticsRequest;
  const days = $('#analytics-days').value;
  const site = $('#analytics').dataset.site || 'harbison_standard';
  const label = site === 'call_harbison' ? 'Call Harbison' : 'Harbison Standard';
  const host = site === 'call_harbison' ? 'callharbison.com' : 'harbisonstandard.com';
  $('#analytics-title').textContent = `${label} website`;
  if (analyticsShownSite !== site) $('#analytics-source').textContent = host;
  $('#analytics-status').textContent = 'Loading…';
  $('#analytics-error').hidden = true;
  // Refetch keeps the frame: the same site's previous numbers stay, dimmed, until the new ones arrive.
  const content = $('#analytics-content');
  const keepFrame = analyticsShownSite === site && !content.hidden;
  if (keepFrame) { content.classList.add('is-stale'); content.setAttribute('aria-busy', 'true'); } else content.hidden = true;
  try {
    const result = await api('analytics', { params: { days, site } });
    if (request !== analyticsRequest || $('#analytics').hidden || $('#analytics').dataset.site !== site) return;
    const data = normalizeAnalytics(result.analytics, days);
    $('#analytics-source').textContent = `${host}, ${data.source === 'local' ? 'counted on this server' : 'counted by the shared Harbison collector'}, days in ${zoneName(data.dayZone)}`;
    $('#analytics-tz').textContent = data.dayZone === data.hourZone
      ? `Days and hours use ${zoneName(data.dayZone)}.`
      : `Days use ${zoneName(data.dayZone)}; hours use ${zoneName(data.hourZone)}.`;
    content.hidden = false;
    analyticsData = data;
    // On this site's address the section in the URL decides (a reload, the back button, a shared link).
    if (site === 'call_harbison') analyticsSection = sectionFromUrl();
    showSection(analyticsSection);
    renderAnalytics(data, site);
    analyticsShownSite = site;
    $('#analytics-status').textContent = `Updated ${new Date(data.generatedAt || Date.now()).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
  } catch (error) {
    if (request !== analyticsRequest) return;
    $('#analytics-status').textContent = '';
    $('#analytics-error').textContent = error.message || 'Website stats could not be loaded.';
    $('#analytics-error').hidden = false;
    content.hidden = true;
    analyticsShownSite = '';
  } finally {
    if (request === analyticsRequest) { content.classList.remove('is-stale'); content.removeAttribute('aria-busy'); }
  }
}
$('#analytics-days').addEventListener('change', loadAnalytics);
$('#analytics-refresh').addEventListener('click', loadAnalytics);
