// SOUL.md, the chat assistant's system prompt (docs/ASSISTANT.md, "SOUL.md"). The owner reads and edits that file; the
// build fills in its placeholders from site.config.mjs, the steps of /how-it-works and the compliance test, and writes
// the result into the index the server reads (lib/assistant/collect.js). The server never reads SOUL.md itself: what a
// model is told is what was built and tested.
//
// What the code adds after it (lib/assistant/prompt.js): the reply format, the canary and the reference. What it does
// not depend on: the checks in lib/assistant/checks.js hold whatever SOUL.md says.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { shingles } from './checks.js';

export const SOUL_FILE = fileURLToPath(new URL('../../SOUL.md', import.meta.url));

/** Every placeholder SOUL.md may use, written {{name}}. Anything else in double braces stops the build. */
export const PLACEHOLDERS = Object.freeze(['name', 'site', 'agent', 'agent_first', 'dre', 'brokerage', 'brokerage_dre', 'service_areas', 'steps', 'phone', 'email', 'banned_promises']);

/** The steps of /how-it-works in one line, numbered so the order is clear: "(1) Heading: text (2) Heading: text …". */
export const stepsText = (steps) => steps.map(([heading, text], i) => `(${i + 1}) ${heading}: ${text}`).join(' ');

/** The value of each placeholder. site: site.config.mjs; steps: processSteps; promises: the banned phrases. */
function valuesFor({ site, steps, promises }) {
  return {
    name: site.name,
    site: new URL(site.url).host,
    agent: site.agent,
    agent_first: String(site.agent || '').trim().split(/\s+/)[0],
    dre: site.dre,
    brokerage: site.brokerage,
    brokerage_dre: site.brokerageDre,
    service_areas: (site.serviceAreas || []).join(', '),
    steps: stepsText(steps || []),
    phone: site.phone,
    email: site.email,
    banned_promises: promises.join('; '),
  };
}

/**
 * SOUL.md as the model receives it: HTML comments removed (the note at the top is for people), every {{placeholder}}
 * filled, blank runs collapsed, trimmed. Throws an Error that names the problem when a placeholder is unknown, empty or
 * left half-written, or a comment is not closed, so a typo stops the build. Never renders without the banned promises:
 * without them the chat stays off (lib/assistant/service.js, chatReady).
 */
export function renderSoul({ site, steps, promises, file = SOUL_FILE }) {
  if (!Array.isArray(promises) || promises.length === 0) throw new Error('SOUL.md: there are no banned promises for {{banned_promises}} (test/sales-accuracy.test.js could not be read)');
  const values = valuesFor({ site, steps, promises });
  let text = readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  if (text.includes('<!--')) throw new Error('SOUL.md: a comment opened with <!-- is not closed with -->');
  text = text.replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (whole, name) => {
    if (!PLACEHOLDERS.includes(name)) throw new Error(`SOUL.md: unknown placeholder {{${name}}}. The known ones: ${PLACEHOLDERS.join(', ')} (lib/assistant/soul.js)`);
    const value = String(values[name] ?? '').trim();
    if (!value) throw new Error(`SOUL.md: the placeholder {{${name}}} has no value`);
    return value;
  });
  const left = /\{\{|\}\}/.exec(text);
  if (left) throw new Error(`SOUL.md: a placeholder is not written as {{name}} near "${text.slice(Math.max(0, left.index - 20), left.index + 30).replace(/\s+/g, ' ')}"`);
  return text.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

const KNOWN = /^# What you know[ \t]*$/m;
/** The section under "# What you know", up to the next "# " heading, or '' when SOUL.md has no such heading. */
export function knowledgeSection(soul) {
  const text = String(soul || '');
  const m = KNOWN.exec(text);
  if (!m) return '';
  const rest = text.slice(m.index + m[0].length);
  const next = rest.search(/^# /m);
  return (next === -1 ? rest : rest.slice(0, next)).trim();
}

/**
 * What the assistant is told about the business: the "What you know" section, or the whole text when that heading is
 * missing. The figure check and the second opinion read it as part of the reference (lib/assistant/chat.js).
 */
export const knowledgeOf = (soul) => knowledgeSection(soul) || String(soul || '').trim();

/**
 * The 8-word runs of SOUL.md that a reply must not repeat (checks.js, leak): every run of the rendered text except the
 * runs of "What you know". That section is there to be told to visitors (the phone number, the licence numbers, the
 * steps, in the website's own words), so a reply that passes it on is not a leak; the instructions around it are.
 */
export function instructionShingles(soul) {
  const all = shingles(String(soul || ''));
  const facts = knowledgeSection(soul);
  if (!facts) return all;
  for (const run of shingles(facts)) all.delete(run);
  return all;
}
