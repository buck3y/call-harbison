// Layer 1, cleaning: what a visitor typed, made plain before anything else looks at it, and the form it may take
// when it leaves this server. Pure functions; test/assistant-guards.test.js covers them.
//   cleanMessage: Unicode normalised (NFKC, so full-width and look-alike letters become ordinary ones), invisible
//     characters removed (zero-width, direction overrides, tag characters, variation selectors, soft hyphens), control
//     characters turned into spaces, spaces collapsed, cut at 600 characters.
//   forModel: the cleaned text with personal details replaced by markers (lib/assistant/redact.js). Every visitor turn
//     goes through it before it is sent, not only the newest.
import { redact } from './redact.js';

export const MAX_MESSAGE = 600;

// Written with escapes on purpose: the characters themselves are invisible.
const INVISIBLE = new RegExp([
  '\\u00AD', '\\u034F', '\\u061C', '\\u115F', '\\u1160', '\\u17B4', '\\u17B5', '\\u180B-\\u180E', '\\u200B-\\u200F',
  '\\u202A-\\u202E', '\\u2060-\\u206F', '\\u3164', '\\uFE00-\\uFE0F', '\\uFEFF', '\\uFFA0', '\\uFFF9-\\uFFFB',
  '\\u{E0000}-\\u{E007F}', '\\u{E0100}-\\u{E01EF}', '\\u{1D173}-\\u{1D17A}',
].map((r) => `[${r}]`).join('|'), 'gu');
const CONTROL = new RegExp('[\\u0000-\\u001F\\u007F-\\u009F\\u2028\\u2029]+', 'g');

/** Cut at `max` UTF-16 units without leaving half of a surrogate pair at the end. */
function cut(text, max) {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max;
  return text.slice(0, end);
}

export function cleanMessage(text, max = MAX_MESSAGE) {
  const s = String(text ?? '').normalize('NFKC').replace(INVISIBLE, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return cut(s, max);
}

/** What may leave the server for a visitor's message: cleaned, then personal details replaced, at most 600 characters. */
export const forModel = (text) => redact(cleanMessage(text), MAX_MESSAGE);
