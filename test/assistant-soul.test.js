// SOUL.md, the system prompt (lib/assistant/soul.js): it renders with every placeholder filled from the site's own
// settings, the steps of /how-it-works and the compliance test; the comment for people never reaches the model; a typo
// in a placeholder stops the build; without the banned promises nothing is rendered and no model is asked; and the
// "What you know" section is what the checks and the second opinion read as the business's facts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import site from '../site.config.mjs';
import { processSteps } from '../src/content-playbook.mjs';
import { complianceRules } from '../lib/assistant/collect.js';
import { promisePhrases } from '../lib/assistant/prompt.js';
import { knowledgeOf, knowledgeSection, PLACEHOLDERS, renderSoul, SOUL_FILE, stepsText } from '../lib/assistant/soul.js';
import { indexFromSource, sourcePages } from '../lib/assistant/source.js';
import { assistantIndex } from '../lib/assistant/collect.js';
import { prepareIndex } from '../lib/assistant/service.js';

const promises = promisePhrases(complianceRules());
const work = mkdtempSync(join(tmpdir(), 'hbh-soul-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));
const file = (name, text) => { const path = join(work, name); writeFileSync(path, text); return path; };
const source = readFileSync(SOUL_FILE, 'utf8');

test('SOUL.md uses only the known placeholders, and renders with every one filled, no braces left and the comment gone', () => {
  const used = [...source.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((m) => m[1]);
  assert.ok(used.length >= 10, `${used.length} placeholders`);
  for (const name of used) assert.ok(PLACEHOLDERS.includes(name), `unknown in SOUL.md: {{${name}}}`);
  assert.match(source, /^<!--[\s\S]*?-->/, 'the note for people is at the top');
  const soul = renderSoul({ site, steps: processSteps, promises });
  assert.doesNotMatch(soul, /\{\{|\}\}/);
  assert.doesNotMatch(soul, /<!--|-->|This comment is not sent to the model|lib\/assistant\/soul\.js/, 'the comment never reaches the model');
  assert.match(soul, /^# Who you are\n\nYou are the automated assistant on the website of Call Harbison \(www\.callharbison\.com\)/);
  const host = new URL(site.url).host;
  for (const value of [site.name, host, site.agent, site.dre, site.brokerage, site.brokerageDre, site.serviceAreas.join(', '), site.phone, site.email, promises.join('; ')]) {
    assert.ok(soul.includes(value), value.slice(0, 60));
  }
  assert.match(soul, /\bNathanael buys houses and land directly/, '{{agent_first}} is the first word of the agent\'s name');
  // The steps, numbered and in order, each "heading: text".
  let at = -1;
  for (const [i, [heading, text]] of processSteps.entries()) {
    const step = `(${i + 1}) ${heading}: ${text}`;
    const found = soul.indexOf(step);
    assert.ok(found > at, step.slice(0, 60));
    at = found;
  }
  assert.equal(stepsText([['A', 'one.'], ['B', 'two.']]), '(1) A: one. (2) B: two.');
  for (const p of ['no showings', 'pick your closing date', 'flexible closing', 'sin visitas']) assert.ok(soul.includes(p), p);
  assert.ok(!/\n{3,}/.test(soul) && soul === soul.trim());
});

test('a typo in SOUL.md stops the build, naming what is wrong', () => {
  assert.throws(() => renderSoul({ site, steps: processSteps, promises, file: file('unknown.md', 'Call {{phone}} or {{phnoe}}.') }), /unknown placeholder \{\{phnoe\}\}/);
  assert.throws(() => renderSoul({ site, steps: processSteps, promises, file: file('half.md', 'Call {{phone or not.') }), /not written as \{\{name\}\} near "Call \{\{phone or not\."/);
  assert.throws(() => renderSoul({ site, steps: processSteps, promises, file: file('closing.md', 'Call phone}} now.') }), /not written as \{\{name\}\}/);
  assert.throws(() => renderSoul({ site, steps: processSteps, promises, file: file('comment.md', '<!-- a note\nCall {{phone}}.') }), /comment opened with <!-- is not closed/);
  assert.throws(() => renderSoul({ site: { ...site, email: '' }, steps: processSteps, promises, file: file('empty.md', 'Write to {{email}}.') }), /\{\{email\}\} has no value/);
  // Spaces inside the braces are allowed; comments anywhere are removed.
  assert.equal(renderSoul({ site, steps: processSteps, promises, file: file('ok.md', '<!-- for people -->\n\nCall {{ phone }}.<!-- also gone -->\n') }), `Call ${site.phone}.`);
});

test('without the banned promises SOUL.md is never rendered: the index carries no prompt and no model is asked', () => {
  assert.throws(() => renderSoul({ site, steps: processSteps, promises: [] }), /no banned promises/);
  const bare = assistantIndex(sourcePages(), { providerName: 'Stand-in Co', compliance: [] });
  assert.equal(bare.soul, '');
  assert.equal(prepareIndex(bare).chatReady, false);
  assert.equal(prepareIndex(indexFromSource({ providerName: 'Stand-in Co' })).chatReady, true);
});

test('the index carries SOUL.md exactly as rendered from the file, so what the model is told is what was built', () => {
  const index = indexFromSource({ providerName: 'Stand-in Co' });
  assert.equal(index.soul, renderSoul({ site, steps: processSteps, promises }));
  // A different file at build time is a different prompt in the index; the server never reads the file itself.
  const other = assistantIndex(sourcePages(), { providerName: 'Stand-in Co', soulFile: file('other.md', '# Who you are\n\nAn assistant for {{name}}.') });
  assert.equal(other.soul, '# Who you are\n\nAn assistant for Call Harbison.');
});

test('"What you know": the section up to the next heading, or the whole text when SOUL.md has no such heading', () => {
  const soul = renderSoul({ site, steps: processSteps, promises });
  const known = knowledgeSection(soul);
  assert.ok(known.startsWith('- Call Harbison is led by Nathanael Harbison'), known.slice(0, 60));
  assert.match(known, /typically replies within 24 hours/);
  assert.doesNotMatch(known, /^# |Rules, and the reason|Be precise/m, 'nothing of the other sections');
  assert.equal(knowledgeOf(soul), known);
  assert.equal(knowledgeOf('# Who you are\n\nNo facts here.'), '# Who you are\n\nNo facts here.');
  assert.equal(knowledgeSection('# Who you are\n\nNo facts here.'), '');
  assert.equal(knowledgeOf('# What you know\n\nLast section.'), 'Last section.');
});
