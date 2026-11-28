import { COMMAND_PHASE } from '../lib/command-phase.js';
import { useDatabase } from '../lib/local-database.js';
// POST /api/leads
// Delivers each lead to whichever destinations are configured via environment variables:
//   the site's own database (lib/local-database.js, the default on a server) -> row in `leads` table
//   or SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY                               -> the same row in Supabase
//   RESEND_API_KEY + LEAD_NOTIFY_EMAIL (+ optional LEAD_FROM_EMAIL)  -> email alert (both needed: there is no default recipient)
//   LEAD_WEBHOOK_URL (+ optional LEAD_WEBHOOK_SECRET to sign it)     -> JSON POST (Zapier, Make, GoHighLevel, etc.)
//   TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN + TWILIO_FROM             -> instant text to the lead (+ LEAD_ALERT_SMS for staff)
// A second request type, { kind: 'details' }, adds the optional thank-you-page answers using a signed token.
// A configured HQ database must accept the lead before the visitor sees success.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { addressForLog, clientIp, createRateLimiter, rateKey } from '../lib/request-ip.js';
import { fetchWithRetry } from '../lib/fetch-retry.js';
import { reliabilityRpc, digest, uuid, confirmedCommand } from '../lib/lead-reliability.js';
import { alertIntents, takeAckSlot, webhookHeaders } from '../lib/lead-alerts.js';
import { keyFor, PURPOSE } from '../lib/secrets.js';
import { isCrossSite } from '../lib/request-origin.js';
import { hqUrl } from '../lib/hq-url.js';
import { cleanJourney } from '../lib/analytics-store.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const safeFailure = (channel, err) => ({ channel, reason: `${channel} delivery failed`, code: err?.code === 'SUBMISSION_CONFLICT' ? 'SUBMISSION_CONFLICT' : 'DELIVERY_FAILED' });

const MAX = { address: 200, name: 120, phone: 40, email: 160, situation: 80, timeline: 60, source: 300, utm: 200, short: 80, id: 256 };
const DETAILS_TTL_MS = 6 * 3600e3;

// Fields added for the family-transition funnel. Kept separate so an un-migrated database still gets the core lead.
export const LEGACY_FIELDS = ['address', 'name', 'phone', 'email', 'situation', 'timeline', 'source', 'utm_source', 'utm_medium', 'utm_campaign'];

// A full table drops the oldest bucket rather than make newcomers share one: a real seller arriving during a flood
// must not be turned away with it (lib/request-ip.js).
export const leadIpLimiter = createRateLimiter({ max: 6, windowMs: 10 * 60e3, whenFull: 'evict' });
export const leadPhoneLimiter = createRateLimiter({ max: 3, windowMs: 10 * 60e3, whenFull: 'evict' });
// Every submission sent from another website shares this one bucket, on top of the limits above. Such a post is
// not refused (a visitor reading the site through a translation proxy is a real lead with a foreign Origin), but
// another site cannot use its visitors' browsers to spread a flood over many addresses.
export const CROSS_SITE_MAX = 5;
export const leadCrossSiteLimiter = createRateLimiter({ max: CROSS_SITE_MAX, windowMs: 10 * 60e3 });
export const resetLeadLimiters = () => { leadIpLimiter.reset(); leadPhoneLimiter.reset(); leadCrossSiteLimiter.reset(); };

const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const yes = (v) => v === true || v === 'yes' || v === 'on' || v === 'true';

// ---------- Signed thank-you details token ----------
// Signed with the details key from lib/secrets.js. There is always a key (at worst one made at start), so a
// token is always required and always checked.
const signDetails = (payload, env) => createHmac('sha256', keyFor(env, PURPOSE.details)).update(payload).digest('base64url');

export function makeDetailsToken({ id, phone, address, details_revision, details_expires_at }, env = process.env, now = Date.now()) {
  if (!address) return ''; // Address-free inquiries never receive seller-detail capabilities.
  const payload = Buffer.from(JSON.stringify({ id: id || null, phone, address, ...(details_revision === undefined ? {} : { details_revision }), exp: details_expires_at ?? now + DETAILS_TTL_MS })).toString('base64url');
  return `${payload}.${signDetails(payload, env)}`;
}

export function readDetailsToken(token, env = process.env, now = Date.now()) {
  if (typeof token !== 'string') return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expected = signDetails(payload, env);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return data.exp > now ? data : null;
  } catch {
    return null;
  }
}

export function parseLead(body) {
  const first = clean(body.first_name, MAX.short);
  const last = clean(body.last_name, MAX.short);
  const street = clean(body.street, MAX.address);
  const city = clean(body.city, MAX.short);
  const zip = clean(body.zip, 10);
  const composedAddress = street ? [street, city, `CA ${zip}`.trim()].filter(Boolean).join(', ') : '';
  const lead = {
    address: clean(body.address, MAX.address) || composedAddress,
    name: clean(body.name, MAX.name) || `${first} ${last}`.trim(),
    first_name: first,
    last_name: last,
    street,
    city,
    zip,
    phone: clean(body.phone, MAX.phone),
    email: clean(body.email, MAX.email),
    situation: clean(body.situation, MAX.situation),
    timeline: clean(body.timeline, MAX.timeline),
    source: clean(body.source, MAX.source),
    utm_source: clean(body.utm_source, MAX.utm),
    utm_medium: clean(body.utm_medium, MAX.utm),
    utm_campaign: clean(body.utm_campaign, MAX.utm),
    utm_term: clean(body.utm_term, MAX.utm),
    utm_content: clean(body.utm_content, MAX.utm),
    gclid: clean(body.gclid, MAX.id),
    gbraid: clean(body.gbraid, MAX.id),
    wbraid: clean(body.wbraid, MAX.id),
    ref_partner: clean(body.ref, MAX.short).toLowerCase().replace(/[^a-z0-9_-]/g, ''),
    landing_page: clean(body.landing_page, MAX.source),
    referrer: clean(body.referrer, MAX.source),
    // Do not let public submissions impersonate the authenticated Standard bridge.
    form_type: ['options', 'family_transition', 'standard'].includes(body.form_type) ? body.form_type : 'standard',
    relationship: clean(body.relationship, MAX.short),
    help_needed: clean(body.help_needed, MAX.short),
    contact_pref: clean(body.contact_pref, MAX.short),
    route_interest: clean(body.route_interest, MAX.short),
    location_interest: clean(body.location_interest, MAX.short),
    page_type: clean(body.page_type, MAX.short),
    // Transactional (reply about this property) and marketing consent are recorded separately.
    consent_response: yes(body.consent_response),
    consent_marketing: yes(body.consent_marketing),
  };
  if (lead.consent_response || lead.consent_marketing) lead.consent_at = new Date().toISOString();
  lead.channel = classifyChannel(lead);
  const errors = [];
  const generalInquiry = lead.form_type === 'options' && ['buyer', 'investor', 'home_value'].includes(lead.route_interest);
  // Existing text columns support address-free inquiries, just as the Standard bridge does.
  if (generalInquiry) {
    lead.situation = { buyer: 'Home purchase inquiry', investor: 'Investment property inquiry', home_value: 'Home value inquiry' }[lead.route_interest];
    lead.address = lead.street = lead.city = lead.zip = '';
  }
  if (!generalInquiry && lead.address.length < 5) errors.push('address');
  if (lead.name.length < 2) errors.push('name');
  if (lead.phone.replace(/\D/g, '').length < 10) errors.push('phone');
  if (lead.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email)) errors.push('email');
  if (lead.form_type === 'family_transition' && !lead.relationship) errors.push('relationship');
  if (lead.form_type === 'options' && !lead.consent_response) errors.push('consent_response');
  if (lead.form_type === 'family_transition' && 'consent_response' in body && !lead.consent_response) errors.push('consent_response');
  return { lead, errors };
}

// One channel per lead, decided server-side so reporting doesn't depend on the browser.
export function classifyChannel(l) {
  const src = (l.utm_source || '').toLowerCase();
  const med = (l.utm_medium || '').toLowerCase();
  const ref = (l.referrer || '').toLowerCase();
  if (l.gclid || l.gbraid || l.wbraid || (src === 'google' && ['cpc', 'ppc', 'paid'].includes(med))) return 'google_ads';
  if (l.ref_partner || med === 'referral') return 'partner';
  if (src.includes('youtube') || ref.includes('youtube.')) return 'youtube';
  if (/chatgpt|perplexity|claude\.ai|copilot|gemini/.test(src + ref)) return 'ai_search';
  if (['social', 'paid_social'].includes(med) || /facebook|instagram|\/\/(l\.)?fb\.|\/\/t\.co\/|linkedin/.test(`${src} ${ref}`)) return 'social';
  if (/google\.|bing\.|duckduckgo\.|yahoo\./.test(ref)) return 'organic';
  if (src || med) return 'campaign';
  return ref ? 'other_referral' : 'direct';
}

// A lead from a Spanish page (/es/...) is answered in Spanish. Derived from the page the form was on, so no database column is needed.
export const wantsSpanish = (lead) => /^\/es(\/|$)/.test(lead.source || '');

export const ACK_SMS = {
  en: 'Thank you for contacting Call Harbison. We received your inquiry and will forward it to Nathanael Harbison for follow-up. This is an automated acknowledgment. Reply STOP to opt out.',
  es: 'Gracias por comunicarse con Call Harbison. Recibimos su consulta y la enviaremos a Nathanael Harbison para su seguimiento. Este es un mensaje automático. Responda STOP para cancelar.',
};

const street = (a) => a.split(',')[0];
const e164 = (p) => {
  const d = p.replace(/\D/g, '');
  return d.length === 10 ? `+1${d}` : d.length === 11 && d[0] === '1' ? `+${d}` : null;
};

// Only LEAD_NOTIFY_EMAIL names who gets new-lead e-mail. Unset, nobody does (server.mjs says so at start); the
// lead is still stored and shown in HQ.
export const notificationRecipients = (env) => [...new Set(
  String(env.LEAD_NOTIFY_EMAIL || '')
    .split(',').map((value) => value.trim()).filter(Boolean)
)];
const emailConfigured = (env) => Boolean(env.RESEND_API_KEY) && notificationRecipients(env).length > 0;

// ---------- The visit behind a lead (the `journey` the browser sends with the form) ----------
// Rebuilt by cleanJourney() from fixed lists and patterns; the string as received is never stored. Not kept when the
// request itself carries Do Not Track or Global Privacy Control (the browser does not send one then either).
export const journeyFrom = (req, body) => (req?.headers?.dnt === '1' || req?.headers?.['sec-gpc'] === '1' ? null : cleanJourney(body?.journey));

const ARRIVED = { direct: 'directly', search: 'from a search engine', social: 'from social media', referral: 'from another site' };
const timeText = (s) => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`);
// The two plain lines the new-lead e-mail gains: how they arrived, and what they read.
export function journeyLines(j) {
  if (!j) return [];
  const a = j.arrival || {};
  let arrived = `How they arrived: ${ARRIVED[a.type] || 'directly'}${a.host ? ` (${a.host})` : ''}`;
  if (a.source || a.medium || a.campaign) arrived += `, campaign ${[a.source, a.medium, a.campaign].map((v) => v || '(none)').join(' / ')}`;
  if (a.paid) arrived += ', from an ad click';
  arrived += `; first page ${j.landing}`;
  if (j.visit) arrived += `; visit ${j.visit} from this browser${j.sinceFirst && j.visit !== '1' ? `, first one ${j.sinceFirst === '0' ? 'earlier today' : `${j.sinceFirst} days ago`}` : ''}`;
  const pages = (j.pages || []).map((p) => `${p.path} (${timeText(p.seconds)})`).join(', ');
  let read = `Pages they read: ${pages || 'none recorded'}`;
  if (j.tools?.length) read += `; tools used: ${j.tools.join(', ')}`;
  if (Number.isInteger(j.secondsToSend)) read += `; ${timeText(j.secondsToSend)} from the first page to sending`;
  return [`${arrived}.`, `${read}.`];
}

// A separate update after the lead is stored. Any failure (a database without the journey column, a timeout) is
// one log line naming no value, and the lead and its alerts go on as if there were no journey.
async function saveJourney(id, journey, env) {
  if (!journey || !id || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return false;
  try {
    const res = await fetchWithRetry(`${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/leads?${new URLSearchParams({ id: `eq.${id}` })}`, {
      method: 'PATCH',
      headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ journey }),
    }, { retries: 0, timeoutMs: 5000 });
    await res.arrayBuffer().catch(() => {}); // read and dropped: an error text can quote a value
    if (!res.ok) throw Object.assign(new Error('update refused'), { status: res.status });
    return true;
  } catch (err) {
    console.warn(`[leads] the visit summary was not saved with lead ${id} (${err?.status ? `status ${err.status}` : err?.name || 'error'}); the lead itself is stored`);
    return false;
  }
}

async function sendEmail(lead, env, journey = null) {
  const rows = [...Object.entries(lead), ...(wantsSpanish(lead) ? [['language', 'Spanish: please reply in Spanish']] : [])]
    .filter(([k, v]) => v && k !== 'id')
    .map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#62717a">${escapeHtml(k)}</td><td style="padding:4px 0"><strong>${escapeHtml(v)}</strong></td></tr>`)
    .join('');
  const hqLink = lead.id ? ` · <a href="${escapeHtml(hqUrl(env, lead.id))}">Open in Harbison HQ →</a>` : '';
  const res = await fetchWithRetry('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', ...(lead.id ? { 'Idempotency-Key': `lead-${lead.id}` } : {}) },
    body: JSON.stringify({
      from: env.LEAD_FROM_EMAIL || 'Harbison Leads <onboarding@resend.dev>',
      to: notificationRecipients(env),
      reply_to: lead.email || undefined,
      subject: `New ${lead.form_type === 'family_transition' ? 'family property' : 'property'} lead [${lead.channel}]${wantsSpanish(lead) ? ' [ES]' : ''}: ${lead.address || lead.situation}`,
      html: `<h2 style="font-family:Georgia,serif;color:#031f2b">New property lead</h2><table>${rows}</table>${journeyLines(journey).map((line) => `<p>${escapeHtml(line)}</p>`).join('')}<p><a href="tel:${escapeHtml(lead.phone)}">Call ${escapeHtml(lead.name)}</a>${hqLink}</p>`,
    }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
}

async function saveToSupabase(lead, env) {
  const endpoint = `${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/leads${lead.id ? '?on_conflict=id' : ''}`;
  const prefer = lead.id ? 'resolution=ignore-duplicates,return=representation' : 'return=minimal';
  const res = await fetchWithRetry(endpoint, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: prefer,
    },
    body: JSON.stringify({ ...lead, email: lead.email || null }),
  });
  if (res.ok) return readInsertResult(res, lead, env);
  const text = await res.text();
  // Migration 002 not run yet? Save the core lead instead of losing it.
  if (res.status === 400 && /column/i.test(text) && env.SELLER_OPERATIONS_ENABLED !== 'true' && !['buyer', 'investor', 'home_value'].includes(lead.route_interest)) {
    console.warn('[leads] The database is missing new columns — run database/migrations/002_family_transition.sql. Saving core fields.');
    const core = Object.fromEntries(LEGACY_FIELDS.map((k) => [k, lead[k] || null]));
    const retry = await fetchWithRetry(endpoint, {
      method: 'POST',
      headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', Prefer: prefer },
      body: JSON.stringify({ ...(lead.id ? { id: lead.id } : {}), ...core, address: lead.address, name: lead.name, phone: lead.phone }),
    });
    if (retry.ok) return readInsertResult(retry, lead, env, true);
    throw new Error(`Supabase ${retry.status}: ${await retry.text()}`);
  }
  throw new Error(`Supabase ${res.status}: ${text}`);
}

// The primary key arbitrates concurrent submissions; never overwrite a lead on retry.
async function readInsertResult(response, lead, env, legacy = false) {
  if (!lead.id) return { duplicate: false };
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error('Invalid storage response');
  if (rows.length) return { duplicate: false };
  const fields = legacy ? LEGACY_FIELDS : Object.keys(lead).filter((key) => !['id', 'consent_at'].includes(key));
  const q = new URLSearchParams({ id: `eq.${lead.id}`, select: fields.join(',') });
  const existing = await fetchWithRetry(`${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/leads?${q}`, {
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` },
  });
  if (!existing.ok) throw new Error('Could not verify existing submission');
  const saved = (await existing.json())[0];
  // Reject token reuse with changed contact/consent. Never mint a details token for a different lead.
  if (legacy || !saved || fields.some((key) => (saved[key] ?? '') !== (lead[key] ?? ''))) {
    const err = new Error('Submission reference conflict'); err.code = 'SUBMISSION_CONFLICT'; throw err;
  }
  return { duplicate: true };
}

async function sendSms(to, body, env) {
  const auth = Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
  const res = await fetchWithRetry(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: to, From: env.TWILIO_FROM, Body: body }),
  }, { retries: 0 });
  if (!res.ok) throw new Error(`Twilio ${res.status}: ${await res.text()}`);
}

// Instant acknowledgement to the lead + alert to the team. Speed-to-lead is the single biggest conversion lever.
async function textLeadAndTeam(lead, env) {
  const jobs = [];
  const to = e164(lead.phone);
  if (env.LEAD_ACK_ENABLED === 'true' && to && lead.contact_pref !== 'Email' && lead.consent_response && takeAckSlot(env)) {
    jobs.push(sendSms(to, ACK_SMS[wantsSpanish(lead) ? 'es' : 'en'], env));
  }
  if (env.LEAD_ALERT_SMS) {
    const alert = `NEW LEAD${wantsSpanish(lead) ? ' [SPANISH]' : ''} (${lead.channel}${lead.ref_partner ? `:${lead.ref_partner}` : ''}) ${lead.name} ${lead.phone} — ${street(lead.address)}. ${lead.situation || ''} ${lead.relationship ? `| ${lead.relationship}` : ''}${lead.route_interest ? ` | path: ${lead.route_interest}` : ''} | prefers ${lead.contact_pref || 'call'}`.slice(0, 320);
    env.LEAD_ALERT_SMS.split(',').map((n) => e164(n.trim())).filter(Boolean).forEach((n) => jobs.push(sendSms(n, alert, env)));
  }
  await Promise.all(jobs);
}

async function postWebhook(lead, env) {
  const body = JSON.stringify({ ...lead, submitted_at: new Date().toISOString() });
  const res = await fetchWithRetry(env.LEAD_WEBHOOK_URL, {
    method: 'POST',
    headers: webhookHeaders(body, env),
    body,
  }, { retries: 0 });
  if (!res.ok) throw new Error(`Webhook ${res.status}`);
}

// `journey`: the visit summary from journeyFrom(), or null. It is never part of the stored lead's insert: it is
// written afterwards by saveJourney(), whose failure costs neither the lead nor an alert.
export async function deliver(lead, env = process.env, { journey = null } = {}) {
  if (env.SELLER_OPERATIONS_ENABLED === 'true') lead = { ...lead, notification_mode: 'durable' };
  const crmConfigured = Boolean(env.SUPABASE_URL || env.SUPABASE_SERVICE_ROLE_KEY);
  const delivered = [];
  const failures = [];
  // Persist before notifying. At most one request wins the insert and attempts alerts.
  // Legacy mode retains its at-most-once notification attempt; operations mode uses the atomic outbox.
  if (crmConfigured) {
    try {
      if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('Incomplete storage configuration');
      const result = await saveToSupabase(lead, env);
      delivered.push('supabase');
      if (result?.duplicate) return { ok: true, delivered, failures, duplicate: true };
    } catch (err) {
      const failure = safeFailure('supabase', err);
      console.error('[leads] storage failed', { id: lead.id, code: failure.code });
      return { ok: false, delivered, failures: [failure] };
    }
    await saveJourney(lead.id, journey, env); // never throws
  }
  // The DB trigger commits the alert job atomically with the inquiry.
  if (env.SELLER_OPERATIONS_ENABLED === 'true') {
    if (!delivered.includes('supabase')) return { ok: false, delivered, failures };
    return { ok: true, delivered, failures, notification: 'queued' };
  }
  const tasks = [];
  if (emailConfigured(env)) tasks.push(['email', sendEmail(lead, env, journey)]);
  if (env.LEAD_WEBHOOK_URL) tasks.push(['webhook', postWebhook(lead, env)]);
  // A customer acknowledgment must never precede successful durable storage.
  if (delivered.includes('supabase') && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM) tasks.push(['sms', textLeadAndTeam(lead, env)]);
  if (!tasks.length && !delivered.length) {
    console.error('[leads] no storing destination configured', { id: lead.id });
    return { ok: false, delivered, error: 'no_delivery_configured' };
  }
  const results = await Promise.allSettled(tasks.map(([, p]) => p));
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') delivered.push(tasks[i][0]);
    else {
      const failure = safeFailure(tasks[i][0], r.reason);
      failures.push(failure);
      console.error('[leads] notification failed', { id: lead.id, channel: failure.channel });
    }
  });
  const stored = crmConfigured ? delivered.includes('supabase') : delivered.some((d) => d !== 'sms');
  if (stored && lead.id && failures.length && crmConfigured) {
    try {
      const warning = await fetchWithRetry(`${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/lead_events`, {
        method: 'POST',
        headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ lead_id: lead.id, kind: 'note', actor: 'System', detail: `Notification alert warning: ${failures.map((f) => f.reason).join('; ')}` }),
      }, { retries: 0 });
      if (!warning.ok) throw new Error('Warning storage failed');
    } catch { console.error('[leads] notification warning could not be stored', { id: lead.id }); }
  }
  return { ok: stored, delivered, failures };
}

// ---------- Optional details from the thank-you page ----------
const DETAIL_MAX = 80;
export function parseDetails(body) {
  const flags = Array.isArray(body.condition_flags) ? body.condition_flags : [];
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.id || '');
  return {
    ...(isUuid ? { id: body.id } : {}),
    phone: clean(body.phone, MAX.phone),
    address: clean(body.address, MAX.address),
    timeline: clean(body.timeline, DETAIL_MAX),
    occupancy: clean(body.occupancy, DETAIL_MAX),
    condition_flags: flags.slice(0, 10).map((f) => clean(f, DETAIL_MAX)).filter(Boolean),
    desired_outcome: clean(body.desired_outcome, DETAIL_MAX),
  };
}

// Attach to the exact lead ID when verified by token, or fallback to recent phone+address match.
async function patchSupabase(d, env) {
  const since = new Date(Date.now() - DETAILS_TTL_MS).toISOString();
  const q = d.id
    ? new URLSearchParams({ id: `eq.${d.id}`, created_at: `gte.${since}` })
    : new URLSearchParams({ phone: `eq.${d.phone}`, address: `eq.${d.address}`, created_at: `gte.${since}` });
  const res = await fetchWithRetry(`${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/leads?${q}`, {
    method: 'PATCH',
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify({ timeline: d.timeline || undefined, occupancy: d.occupancy || null, condition_flags: d.condition_flags.length ? d.condition_flags : null, desired_outcome: d.desired_outcome || null }),
  }, { retries: 0 });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${text}`);
  const updated = text ? JSON.parse(text) : [];
  if (!Array.isArray(updated) || updated.length !== 1 || typeof updated[0]?.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(updated[0].id) || (d.id && updated[0].id.toLowerCase() !== d.id.toLowerCase())) {
    throw new Error('Details update could not be confirmed');
  }
}

export async function deliverDetails(d, env = process.env) {
  const summary = [d.timeline && `Timeline: ${d.timeline}`, d.occupancy && `Occupancy: ${d.occupancy}`, d.condition_flags.length && `Condition: ${d.condition_flags.join(', ')}`, d.desired_outcome && `Goal: ${d.desired_outcome}`].filter(Boolean);
  const hqLink = d.id ? `<p><a href="${escapeHtml(hqUrl(env, d.id))}">Open in Harbison HQ →</a></p>` : '';
  // Admit alerts only after a confirmed save. An uncertain PATCH is not retried here.
  try {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('Details storage unavailable');
    await patchSupabase(d, env);
  } catch (error) {
    console.error('[leads] details storage unconfirmed', { id: d.id });
    return { ok: false, delivered: [], failures: [safeFailure('supabase', error)] };
  }
  const tasks = [];
  if (emailConfigured(env)) {
    tasks.push(['email', fetchWithRetry('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.LEAD_FROM_EMAIL || 'Harbison Leads <onboarding@resend.dev>',
        to: notificationRecipients(env),
        subject: `Lead details added: ${d.address}`,
        html: `<p><strong>${escapeHtml(d.address)}</strong> · ${escapeHtml(d.phone)}</p><ul>${summary.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>${hqLink}`,
      }),
    }, { retries: 0 }).then(async (r) => { if (!r.ok) throw new Error(`Resend ${r.status}`); })]);
  }
  if (env.LEAD_WEBHOOK_URL) {
    const body = JSON.stringify({ kind: 'details', ...d, submitted_at: new Date().toISOString() });
    tasks.push(['webhook', fetchWithRetry(env.LEAD_WEBHOOK_URL, {
      method: 'POST', headers: webhookHeaders(body, env), body,
    }, { retries: 0 }).then((r) => { if (!r.ok) throw new Error(`Webhook ${r.status}`); })]);
  }
  const results = await Promise.allSettled(tasks.map(([, p]) => p));
  const delivered = ['supabase'];
  const failures = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') delivered.push(tasks[i][0]);
    else {
      failures.push(safeFailure(tasks[i][0], r.reason));
      console.error('[leads] details delivery failed', { id: d.id, channel: tasks[i][0] });
    }
  });
  return { ok: true, delivered, failures };
}

export default async function handler(req, res, env = process.env, phase = COMMAND_PHASE) {
  useDatabase(env);
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET' && new URL(req.url || '/', 'http://local').searchParams.get('reliability') === '1') return res.status(200).json({ ok: true, enabled: phase === 'protocol' && env.LEAD_RELIABILITY_ENABLED === 'true', version: 1 });
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  // One bucket per IPv4 address or IPv6 /64. An address that cannot be told shares one bucket: never "no limit".
  const ip = rateKey(clientIp(req));
  const tooMany = () => res.status(429).json({ ok: false, error: 'Too many requests. Please wait a few minutes or call us directly.' });
  if (leadIpLimiter.hit(ip).limited) return tooMany();
  if (isCrossSite(req, env)) {
    const shared = leadCrossSiteLimiter.hit('cross-site');
    if (shared.count === CROSS_SITE_MAX + 1) console.warn(`[security] submissions from other websites are over their shared limit (${CROSS_SITE_MAX} in 10 minutes); the latest came from ${addressForLog(clientIp(req))}`);
    if (shared.limited) return tooMany();
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  body = body && typeof body === 'object' ? body : {};
  const journey = journeyFrom(req, body);

  // Marked commands and recovery never fall through to legacy sends, including rollback.
  if (body.kind === 'command_status' || body.reliability_version !== undefined || phase !== 'preactivation' || env.LEAD_RELIABILITY_ENABLED === 'true') {
    return reliableRequest(body, res, env, phase, journey);
  }

  // Honeypot: bots fill the hidden "company" field. Pretend success so they learn nothing.
  if (body.company) return res.status(200).json({ ok: true });

  if (body.kind === 'details') {
    // Only a valid token names the lead. There is always a signing key, so this check is never skipped.
    if (body.details_token) {
      const verified = readDetailsToken(body.details_token, env);
      if (!verified || !verified.address) return res.status(401).json({ ok: false, error: 'Invalid or expired lead reference.' });
      body = { ...body, id: verified.id, phone: verified.phone, address: verified.address };
    }
    const d = parseDetails(body);
    if (d.phone.replace(/\D/g, '').length < 10 || d.address.length < 5) {
      return res.status(400).json({ ok: false, error: 'Missing lead reference.' });
    }
    if (!body.details_token) {
      return res.status(401).json({ ok: false, error: 'Invalid or expired lead reference.' });
    }
    const r = await deliverDetails(d, env);
    return res.status(r.ok ? 200 : 502).json({ ok: r.ok, delivered: r.delivered || [], error: r.error, code: r.ok ? undefined : 'DELIVERY_FAILED' });
  }

  const { lead, errors } = parseLead(body);
  const es = wantsSpanish(lead) || body.language === 'es';
  if (errors.length) return res.status(400).json({ ok: false, error: es ? 'Por favor, revise los campos resaltados.' : 'Please check the highlighted fields.', fields: errors });

  // Applies whether or not the address could be told (it used to apply only when it could).
  const normalizedPhone = lead.phone.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (normalizedPhone && leadPhoneLimiter.hit(normalizedPhone).limited) {
    return res.status(429).json({ ok: false, error: es ? 'Ya recibimos su solicitud reciente. Por favor, llámenos o envíenos un texto si necesita ayuda de inmediato.' : 'We already received your recent request. Please call or text us if you need immediate help.' });
  }

  if (body.submission_id !== undefined && (typeof body.submission_id !== 'string' || !UUID.test(body.submission_id))) return res.status(400).json({ ok: false, error: 'Invalid submission reference.' });
  // Stable browser retries require the atomic database path, not email/webhook-only delivery.
  if (body.submission_id && (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY)) return res.status(502).json({ ok: false, error: 'We could not save your request. Please call us instead.', code: 'STORAGE_UNAVAILABLE' });
  lead.id = body.submission_id || randomUUID();
  const result = await deliver(lead, env, { journey });
  if (!result.ok && result.failures?.[0]?.code === 'SUBMISSION_CONFLICT') return res.status(409).json({ ok: false, error: es ? 'Ya recibimos una solicitud con esta referencia. Llámenos para actualizarla.' : 'A request with this reference was already received. Please call us to update it.', code: 'SUBMISSION_CONFLICT' });
  if (!result.ok) return res.status(502).json({ ok: false, error: es ? 'No pudimos enviar su solicitud. Por favor, llámenos.' : 'We could not send your request. Please call us instead.', code: result.failures?.[0]?.code || 'DELIVERY_FAILED' });
  return res.status(200).json({
    ok: true,
    duplicate: result.duplicate || false,
    id: lead.id,
    details_token: makeDetailsToken({ id: lead.id, phone: lead.phone, address: lead.address }, env),
  });
}

// Capability-authenticated public command protocol. All outbound work is a SQL intent.
async function reliableRequest(body, res, env, phase, journey = null) {
 const reply=(status,data)=>res.status(status).json(data);
 if(Buffer.byteLength(JSON.stringify(body))>40000)return reply(413,{ok:false,error:'Request too large.',state:'unresolved'});
 const statusRequest=body.kind==='command_status';
 const id=body.submission_id || body.request_id;
 if(!uuid(id)||!uuid(body.recovery_key))return reply(400,{ok:false,error:'Invalid recovery reference.',state:'unresolved'});
 const request_id=id.toLowerCase(),owner_hash=digest(body.recovery_key);
 const rpc=reliabilityRpc(env);
 const publicResult=r=>{
  if(!r)return undefined;
  const result={id:r.id,details_revision:r.details_revision};
  if(r.details_expires_at!==undefined){
   if(!Number.isFinite(r.details_expires_at))throw new Error('Invalid deadline');
   if(r.details_expires_at>Date.now())result.details_token=makeDetailsToken(r,env);
   else result.details_expired=true;
  }
  if(r.code)result.code=r.code;
  return result;
 };
 try{
  if(statusRequest){
   const outcome=confirmedCommand(await rpc('lead_command_status',{request_id,owner_hash,fence:body.fence===true}));
   return reply(200,{ok:true,state:outcome.state,result:publicResult(outcome.result)});
  }
  if(body.reliability_version!==1)return reply(409,{ok:false,error:'Please refresh this page before submitting.',state:'unresolved',code:'PROTOCOL_REQUIRED'});
  if(body.company)return reply(400,{ok:false,error:'Request could not be accepted.',state:'unresolved'});
  let lead,intent,lead_id,kind;
  if(body.kind==='details'){
   const verified=readDetailsToken(body.details_token,env);
   if(!verified||!verified.address||!uuid(verified.id)||!Number.isInteger(verified.details_revision))return reply(401,{ok:false,error:'Invalid or expired lead reference.',state:'unresolved'});
   if(body.expected_revision!==verified.details_revision)return reply(409,{ok:false,error:'Details reference changed.',state:'unresolved'});
   lead=parseDetails({...body,id:verified.id,phone:verified.phone,address:verified.address});
   lead_id=verified.id.toLowerCase();kind='details';intent={...lead,id:lead_id,expected_revision:body.expected_revision};
  }else{
   const parsed=parseLead(body);
   if(parsed.errors.length)return reply(400,{ok:false,error:'Please check the highlighted fields.',fields:parsed.errors,state:'unresolved'});
   lead={...parsed.lead,id:request_id};lead_id=request_id;kind='inquiry';
   intent=Object.fromEntries(Object.entries(lead).filter(([key])=>!['id','consent_at'].includes(key)));
  }
  const alerts=alertIntents(lead,env,{details:kind==='details',recipients:notificationRecipients(env),ack:ACK_SMS[wantsSpanish(lead)?'es':'en'],spanish:wantsSpanish(lead)});
  const outcome=confirmedCommand(await rpc('lead_command_execute',{request_id,owner_hash,kind,lead_id,intent,alerts,allow_new:phase==='protocol'&&env.LEAD_RELIABILITY_ENABLED==='true'&&env.SELLER_OPERATIONS_ENABLED!=='true'}),lead_id);
  if(outcome.state!=='committed')return reply(409,{ok:false,state:outcome.state,code:outcome.result?.code||'ABORTED',error:'This command was not applied. Please review the current inquiry before starting a new request.'});
  // The visit summary, after the committed inquiry and outside it (saveJourney never throws). Its alerts were
  // built above by lib/lead-alerts.js, which does not carry the summary lines.
  if(kind==='inquiry'&&outcome.replayed!==true)await saveJourney(lead_id,journey,env);
  return reply(200,{ok:true,state:'committed',duplicate:outcome.replayed===true,...publicResult(outcome.result)});
 }catch(error){
  const status=error.code==='42501'?403:error.code==='23505'||error.code==='40001'?409:503;
  return reply(status,{ok:false,state:'unresolved',error:status===403?'Invalid recovery reference.':status===409?'Command identity conflict. Resolve the original request before starting another.':'Request outcome is unconfirmed. Keep this reference and check again.',code:status===409?'COMMAND_CONFLICT':'UNRESOLVED'});
 }
}
