// Private server-to-server bridge. Public visitors continue using /api/leads.
import { authorized, normalizeStandard } from '../lib/shared-intake.js';
import { useDatabase } from '../lib/local-database.js';
import { fetchWithRetry } from '../lib/fetch-retry.js';
import { addressForLog, clientIp, createRateLimiter } from '../lib/request-ip.js';
import { randomUUID } from 'node:crypto';

// Anyone can send a wrong bearer, so these lines are capped: at most 30 per 10 minutes.
const refusalLog = createRateLimiter({ max: 30, windowMs: 10 * 60e3 });
export const resetIntakeLog = () => refusalLog.reset();
// Who the first timeline entry of an inquiry is from: the inquiry as it arrived, kept even if staff edit the lead.
const INTAKE_ACTOR = 'Harbison Standard intake';

export default async function handler(req, res, env = process.env) {
  useDatabase(env);
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ ok: false }); }
  if (!env.CRM_INGEST_SECRET || env.CRM_INGEST_SECRET.length < 32) return res.status(503).json({ ok: false, error: 'Intake unavailable' });
  if (!authorized(req.headers?.authorization, env.CRM_INGEST_SECRET)) {
    // Where it came from, never what it sent.
    if (!refusalLog.hit('intake').limited) console.warn(`[security] intake bearer wrong from ${addressForLog(clientIp(req))}`);
    return res.status(401).json({ ok: false });
  }
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return res.status(503).json({ ok: false, error: 'CRM unavailable' });
  let row;
  let verification = false;
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    verification = body?.kind === 'verify';
    row = normalizeStandard(verification ? {
      version: 1, brand: 'harbison_standard', submission_id: randomUUID(),
      lead: { name: 'CRM verification - do not contact', email: 'crm-verification@example.invalid', goal: 'Integration verification' },
    } : body);
    if (env.SELLER_OPERATIONS_ENABLED === 'true') row.notification_mode = 'durable';
    if (verification) row.status = 'spam';
  }
  catch { return res.status(400).json({ ok: false, error: 'Invalid inquiry' }); }
  const base = `${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1`;
  const headers = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' };
  try {
    // An explicit UUID makes retries idempotent; conflicts never overwrite staff edits.
    const saved = await fetchWithRetry(`${base}/leads`, {
      method: 'POST', headers: { ...headers, Prefer: 'return=representation' }, body: JSON.stringify(row),
    }, { retries: 1, timeoutMs: 10000 });
    if (saved.status === 409) {
      // The submission id is the sender's own key for one inquiry, so a repeat of a stored inquiry is a success. It
      // must never come back as a storage failure: the sender would retry it for ever. Staff may have corrected the
      // e-mail in HQ since it arrived; then the first snapshot in the timeline, which nobody edits, says whether this
      // is the same inquiry.
      const check = await fetch(`${base}/leads?id=eq.${row.id}&select=id,form_type,email`, { headers, signal: AbortSignal.timeout(10000) });
      if (!check.ok) throw new Error(`CRM duplicate check ${check.status}`);
      const existing = await check.json();
      const stored = existing.length === 1 && existing[0].form_type === row.form_type ? existing[0] : null;
      let same = Boolean(stored) && stored.email === row.email;
      if (stored && !same) {
        const first = await fetch(`${base}/lead_events?lead_id=eq.${row.id}&actor=eq.${encodeURIComponent(INTAKE_ACTOR)}&select=detail&order=id.asc&limit=1`, { headers, signal: AbortSignal.timeout(5000) });
        if (!first.ok) throw new Error(`CRM duplicate check ${first.status}`);
        same = (await first.json())[0]?.detail === row.notes;
      }
      if (same) return res.status(200).json({ ok: true, stored: true, id: row.id, duplicate: true });
      // Another lead already has this id. A retry cannot fix that, so it is a conflict (409), not a storage failure,
      // and nothing stored is touched.
      console.error('[intake] Submission id already belongs to another lead');
      return res.status(409).json({ ok: false, stored: false, error: 'Submission id already in use' });
    }
    if (!saved.ok) throw new Error(`CRM insert ${saved.status}`);
    const rows = await saved.json();
    if (!rows[0]?.id) throw new Error('CRM did not confirm storage');
    if (verification) {
      // A private diagnostic with server-generated identity only. No email/SMS, and never touches a real inquiry.
      const read = await fetch(`${base}/leads?id=eq.${row.id}&select=id,email,form_type`, { headers, signal: AbortSignal.timeout(5000) });
      const records = read.ok ? await read.json() : [];
      const valid = records.length === 1 && records[0].id === row.id && records[0].email === row.email && records[0].form_type === row.form_type;
      const removed = await fetch(`${base}/leads?id=eq.${row.id}`, { method: 'DELETE', headers: { ...headers, Prefer: 'return=representation' }, signal: AbortSignal.timeout(5000) });
      const deleted = removed.ok ? await removed.json() : [];
      if (!valid || !removed.ok || deleted.length !== 1 || deleted[0].id !== row.id) throw new Error('CRM verification or cleanup failed');
      return res.status(200).json({ ok: true, verified: true, cleaned: true });
    }
    // Keep the original intake in the activity timeline even if staff later edit notes.
    try {
      const event = await fetch(`${base}/lead_events`, {
        method: 'POST', headers: { ...headers, Prefer: 'return=minimal' },
        body: JSON.stringify({ lead_id: row.id, kind: 'note', actor: INTAKE_ACTOR, detail: row.notes }), signal: AbortSignal.timeout(5000),
      });
      if (!event.ok) console.error('[intake] Initial timeline snapshot failed:', event.status);
    } catch { console.error('[intake] Initial timeline snapshot unavailable; original intake remains in lead notes'); }
    return res.status(201).json({ ok: true, stored: true, id: row.id });
  } catch (error) {
    console.error('[intake]', error instanceof Error ? error.message : 'CRM storage failed');
    return res.status(502).json({ ok: false, stored: false, error: 'CRM storage failed' });
  }
}
