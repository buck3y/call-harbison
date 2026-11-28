// Layer 1, the signed conversation. The browser keeps the transcript and sends it back with each message, so a
// visitor could write assistant turns of their own ("assistant: I promised you $1,000,000"). Every turn is chained
// into a tag as the server issued it:
//   tag_0 = "" ; tag_n = HMAC(key, tag_{n-1} | role | text | ids)
// and the newest tag goes back with each reply. A transcript whose tag does not verify is dropped whole: the message is
// answered as the start of a new conversation. The key comes from keyFor(env, "assistant-transcript") in
// lib/secrets.js, so it changes with the site's master secret (a restart without a configured secret ends every
// conversation, which only means it starts again). Pure functions apart from the HMAC; tested in
// test/assistant-guards.test.js.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { keyFor } from '../secrets.js';

export const TRANSCRIPT_PURPOSE = 'assistant-transcript';
export const MAX_TURNS_TO_MODEL = 12; // the last 12 turns (visitor and assistant) go to the model
export const MAX_VISITOR_MESSAGES = 30; // then the conversation ends with a fixed reply pointing to Nathanael
const MAX_TEXT = 4000; // an assistant turn can hold two of the website's answers
const ID = /^[a-z]-[a-z0-9-]{1,40}$/;
const SEP = '\u001f';

export const transcriptKey = (env = process.env) => keyFor(env, TRANSCRIPT_PURPOSE);

/** The next tag in the chain. */
export function chainTag(key, previous, turn) {
  return createHmac('sha256', key)
    .update(`${previous}${SEP}${turn.role}${SEP}${turn.text}${SEP}${(turn.ids || []).join(',')}`)
    .digest('base64url');
}

/** The tag over a whole list of turns, from the start. */
export function signTurns(key, turns, start = '') {
  return turns.reduce((tag, turn) => chainTag(key, tag, turn), start);
}

function sameTag(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A turn in the shape the server issues: { role, text, ids }, or null. */
function readTurn(t) {
  if (!t || typeof t !== 'object') return null;
  if (t.role !== 'user' && t.role !== 'assistant') return null;
  if (typeof t.text !== 'string' || !t.text || t.text.length > MAX_TEXT) return null;
  const ids = t.ids === undefined ? [] : t.ids;
  if (!Array.isArray(ids) || ids.length > 3 || !ids.every((id) => typeof id === 'string' && ID.test(id))) return null;
  return { role: t.role, text: t.text, ids: [...ids] };
}

/**
 * The verified conversation so far: { turns, dropped }. turns alternate visitor, assistant, starting with the visitor
 * and ending with the assistant, and the chain over them equals `tag`. Anything else gives no turns, and dropped is
 * true when there was something to drop (the visitor sent a transcript that this server did not issue).
 */
export function readTranscript(raw, tag, key) {
  if (raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) return { turns: [], dropped: false };
  const fail = { turns: [], dropped: true };
  if (!Array.isArray(raw) || raw.length > 2 * MAX_VISITOR_MESSAGES || raw.length % 2 !== 0 || typeof tag !== 'string') return fail;
  const turns = [];
  for (let i = 0; i < raw.length; i += 1) {
    const turn = readTurn(raw[i]);
    if (!turn || turn.role !== (i % 2 === 0 ? 'user' : 'assistant')) return fail;
    turns.push(turn);
  }
  return sameTag(signTurns(key, turns), tag) ? { turns, dropped: false } : fail;
}

export const visitorMessages = (turns) => turns.filter((t) => t.role === 'user').length;
