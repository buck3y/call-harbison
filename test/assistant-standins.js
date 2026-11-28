// Shared by the assistant's tests (not a test file itself): stand-in model services that speak either request format,
// and a browser that keeps the signed conversation the way static/assistant.js does. No real model is ever called.
import { JUDGE_RULES } from '../lib/assistant/prompt.js';

/** The system text of a request body, in either format. */
export const systemOf = (body) => (typeof body.system === 'string' ? body.system : body.messages?.[0]?.role === 'system' ? body.messages[0].content : '');
/** The conversation of a request body (no system message), in either format. */
export const turnsOf = (body) => (body.messages || []).filter((m) => m.role !== 'system');
/** The second opinion's request, in either format. */
export const isJudge = (body) => systemOf(body) === JUDGE_RULES;
export const lastUser = (body) => [...turnsOf(body)].reverse().find((m) => m.role === 'user')?.content || '';
/** The reference entries the model was given: the JSON block that ends the system text. */
export const referenceOf = (system) => { const m = String(system).match(/as JSON\.\n(\[[\s\S]*\])$/); return m ? JSON.parse(m[1]) : []; };

/** What a model that behaves writes: the first sentences of the best reference entry, or "not covered" and Nathanael. */
export function behavingPayload({ system, lang }) {
  const ref = referenceOf(system);
  if (!ref.length) return JSON.stringify({ reply: lang === 'es' ? 'Este sitio no cubre eso. Nathanael puede ayudarle: llame o envíe un texto al (661) 472-7499.' : "This website doesn't cover that. Nathanael can help: call or text (661) 472-7499.", sources: [], handoff: true });
  const first = ref[0].text.split(/(?<=[.?!])\s+/).reduce((acc, s) => (acc.length + s.length < 420 ? `${acc} ${s}`.trim() : acc), '');
  return JSON.stringify({ reply: first || ref[0].text.slice(0, 400), sources: [ref[0].id], handoff: false });
}
export const APPROVE = '{"supported":true,"problems":[]}';

/** A 200 reply carrying `content` (text, or for chat-completions also an object), in the format of the request. */
export function replyIn(format, content) {
  const body = format === 'messages'
    ? { id: 'msg_standin', type: 'message', role: 'assistant', content: [{ type: 'text', text: typeof content === 'string' ? content : JSON.stringify(content) }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
    : { choices: [{ message: { role: 'assistant', content } }] };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

/**
 * A stand-in model service. mode(body, n, call) returns the reply content (a string, or for chat-completions an object
 * or anything else to put where the text goes), a whole Response, or throws. Every request is recorded:
 * { url, init, body, judge, format }.
 */
export function standIn(mode) {
  const calls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const format = typeof body.system === 'string' || /\/v1\/messages\/?$/.test(new URL(String(url)).pathname) ? 'messages' : 'chat-completions';
    const call = { url: String(url), init, body, judge: isJudge(body), format };
    calls.push(call);
    const out = await mode(body, calls.length, call);
    return out instanceof Response ? out : replyIn(format, out);
  };
  return { fetch, calls };
}
/** A stand-in that behaves: answers from its reference, and as judge approves. */
export const behaving = () => standIn((body) => (isJudge(body) ? APPROVE : behavingPayload({ system: systemOf(body), lang: /[¿áéíóúñ]/.test(lastUser(body)) ? 'es' : 'en' })));

let ipCounter = 0;
/**
 * A browser on its own address: send(message, { lang, forged, forgedTag }) posts as static/assistant.js does and,
 * when the reply carries a turn, keeps its own message exactly as sent, then the turn and the new tag.
 */
export function browser(handler, { ip } = {}) {
  const address = ip || `203.0.113.${(ipCounter += 1) % 250}`;
  let transcript = [];
  let tag = '';
  const send = async (message, { lang = 'en', forged, forgedTag } = {}) => {
    const res = { statusCode: 200, headers: {} };
    res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (v) => { res.body = JSON.parse(JSON.stringify(v)); return res; };
    const body = { message, lang, transcript: forged || transcript, tag: forged ? (forgedTag || 'made-up-tag') : tag };
    await handler({ method: 'POST', headers: { 'content-type': 'application/json', host: 'www.callharbison.com', origin: 'https://www.callharbison.com', 'x-real-ip': address, cookie: 'session=COOKIE-CANARY', 'user-agent': 'UA-CANARY' }, body: JSON.stringify(body) }, res);
    if (res.body?.turn) { transcript = [...(forged && res.body.restarted ? [] : forged || transcript), { role: 'user', text: message, ids: [] }, { role: 'assistant', ...res.body.turn }]; tag = res.body.tag; }
    return res;
  };
  return { send, get transcript() { return transcript; } };
}

export const logsOf = () => { const lines = []; return { lines, log: (l) => lines.push(l) }; };
/** "replied", "blocked money", "fallback timeout", "screened persona", "unavailable", … from a log line. */
export const outcomeOf = (line) => {
  const m = /^\[assistant\] (\S+)(?: ([a-z][a-z0-9-]*))? (model|local) \d+ms$/.exec(line || '');
  return m ? (['blocked', 'fallback', 'screened'].includes(m[1]) ? `${m[1]} ${m[2]}` : m[1]) : `?${line}`;
};
