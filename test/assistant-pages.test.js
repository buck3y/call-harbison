// "Ask a question" in the pages (the chat window, the field after each FAQ list, /ask, the privacy paragraph). site.config.mjs reads the environment at import, so each build is rendered in its
// own process (as test/privacy-wording.test.js does), into a temporary file.
//   off (ASSISTANT=off; it is on by default): no trace at all: no block, no /ask, no script, no footer link, no privacy paragraph
//   on: every text has Spanish; the copy, search and branding rules hold for the new page and block; no inline event
//   handler; the privacy paragraph in both wordings; the block only where it belongs; the build helper's output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditPage } from '../lib/csp.js';
import { assistantStyles, finishAssistantBuild, INDEX_DIR, INDEX_FILE } from '../lib/assistant/collect.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'hbh-ask-pages-'));
const CLEAN = { VERCEL: '', ANALYTICS_DEFAULTS: '', GA_MEASUREMENT_ID: '', METRICOOL_HASH: '', GTM_ID: '', VERCEL_INSIGHTS: '', SITE_URL: '', ASSISTANT: '', ASSISTANT_PROVIDER_NAME: '' };
function render(name, env) {
  const out = join(work, `${name}.json`);
  execFileSync(process.execPath, ['--input-type=module', '-e', [
    "import { writeFileSync } from 'node:fs';",
    "import site from './site.config.mjs';",
    "import { buildPages } from './src/pages.mjs';",
    "import { decoratePage, loadDictionary, translatePage } from './src/i18n/translate.mjs';",
    'const { dict } = loadDictionary(); const report = { missing: new Set() }; const pages = {}; const paths = {};',
    'for (const [file, html, path] of buildPages()) {',
    "  paths[file] = path; if (file === '404.html') { pages[file] = html; continue; }",
    "  pages[file] = decoratePage(html, { lang: 'en', filePath: file, siteUrl: site.url });",
    "  pages[`es/${file}`] = decoratePage(translatePage(html, { dict, siteUrl: site.url, filePath: file, report }), { lang: 'es', filePath: file, siteUrl: site.url });",
    '}',
    `writeFileSync(${JSON.stringify(out)}, JSON.stringify({ pages, paths, missing: [...report.missing] }));`,
  ].join('\n')], { cwd: repo, env: { ...process.env, ...CLEAN, ...env }, stdio: 'pipe' });
  return JSON.parse(readFileSync(out, 'utf8'));
}
const off = render('off', { ASSISTANT: 'off' });
// No setting at all: the chat is on by default (the owner asked for it on the site), answering from the site's own text.
const local = render('local', {});
const sent = render('sent', { ASSISTANT: 'on', ASSISTANT_PROVIDER_NAME: 'Cloudflare' });
const answers = render('answers', { ASSISTANT: 'on', ASSISTANT_PROVIDER_NAME: 'Cloudflare', ASSISTANT_MODE: 'answers' });
process.on('exit', () => rmSync(work, { recursive: true, force: true }));

const MARKERS = [/data-assistant/, /data-chat/, /assistant\.js/, /href="\/(?:es\/)?ask"/, /“Ask a question”|“Haga una pregunta”/, /class="(?:ask|chat)/];
const FAQ_PAGES = (pages) => Object.keys(pages).filter((f) => /<details class="faq"/.test(pages[f]));
const NOINDEX = (html) => /<meta name="robots" content="noindex/.test(html);

test('ASSISTANT=off: not a trace of the assistant in any page, and /ask is not built; with no setting it is on', () => {
  assert.ok(Object.keys(off.pages).length > 100);
  for (const [file, html] of Object.entries(off.pages)) for (const re of MARKERS) assert.doesNotMatch(html, re, file);
  assert.ok(!('ask.html' in off.pages) && !('es/ask.html' in off.pages));
  // The build helper removes the copied static/assistant.js and writes no index.
  const out = mkdtempSync(join(work, 'build-off-'));
  cpSync(join(repo, 'static/assistant.js'), join(out, 'assistant.js'));
  finishAssistantBuild({ out, pages: Object.entries(off.pages), env: { ASSISTANT: 'off' } });
  assert.deepEqual(readdirSync(out), []);
  // On by default: the build with no setting has the chat launcher on the home page and the /ask page.
  assert.ok('ask.html' in local.pages && 'es/ask.html' in local.pages);
  assert.match(local.pages['index.html'], /class="chat-launcher"/);
});

test('off: the stylesheet the build fingerprints is the one without the assistant\'s section; on, it is whole', () => {
  const css = readFileSync(join(repo, 'static/styles.css'), 'utf8');
  const start = css.indexOf('/* ---------- Ask a question (the assistant');
  const endMark = '/* ---------- end Ask a question';
  const end = css.indexOf('*/', css.indexOf(endMark)) + 2;
  assert.ok(start > 0 && end > start, 'both marker comments are in static/styles.css');
  const without = css.slice(0, start).replace(/\n+$/, '') + css.slice(end);
  assert.equal(assistantStyles(css, { ASSISTANT: 'off' }), without);
  assert.doesNotMatch(assistantStyles(css, { ASSISTANT: 'off' }), /\.ask\b|\.ask-|\.chat/);
  assert.equal(assistantStyles(css, { ASSISTANT: 'on' }), css);
  assert.equal(assistantStyles(css, {}), css, 'on by default');
  assert.doesNotMatch(css.slice(end), /\.ask|\.chat/, 'every assistant rule is inside the marked section');
});

test('on: every English text on every page has Spanish, in all three wordings', () => {
  for (const build of [local, sent, answers]) assert.deepEqual(build.missing, []);
});

test('on: the chat window on every public page, the field after each FAQ list, nothing on the pages kept out of search', () => {
  for (const build of [local, sent]) {
    for (const [file, html] of Object.entries(build.pages)) {
      const scripts = (html.match(/<script src="\/assistant\.js" defer><\/script>/g) || []).length;
      const panels = (html.match(/<section class="chat[^"]*" id="chat(?:-page)?" data-chat/g) || []).length;
      if (file !== '404.html') assert.match(html, /<a href="\/(?:es\/)?ask">(?:Ask a question|Haga una pregunta)<\/a><\/nav>/, `footer link: ${file}`);
      if (NOINDEX(html)) {
        assert.equal(scripts + panels, 0, `nothing on a page kept out of search: ${file}`);
        assert.doesNotMatch(html, /data-assistant/, file);
        continue;
      }
      assert.equal(scripts, 1, `the script once: ${file}`);
      assert.equal(panels, 1, `one chat window: ${file}`);
      const isAsk = /(?:^|\/)ask\.html$/.test(file);
      assert.equal(/data-chat-open/.test(html), !isAsk, `a launcher everywhere but /ask: ${file}`);
      const chat = html.slice(html.indexOf('<section class="chat'), html.indexOf('</section>', html.indexOf('<section class="chat')));
      assert.match(chat, /data-chat(?: data-inline)? data-phone="\+16614727499" data-phone-label="\(661\) 472-7499" aria-label="[^"]+" hidden>/, `hidden until the script starts: ${file}`);
      assert.match(chat, /role="log" aria-live="polite"/);
      assert.match(chat, /maxlength="600"/);
      assert.match(chat, /I’m an automated assistant, not Nathanael|Soy un asistente automático, no Nathanael/, 'the welcome says who answers');
      assert.match(chat, /not an offer or advice|no una oferta ni un consejo/, 'the notice under the field');
      if (isAsk) assert.doesNotMatch(chat, /chat-head|data-chat-close/, '/ask: the conversation sits in the page, with no head bar and no close button');
      else assert.match(chat, /<span class="chat-role">(?:Automated assistant|Asistente automático)<\/span>[\s\S]*data-chat-clear[\s\S]*data-chat-close/, 'the floating window says it is automated, and has Clear and close');
      assert.equal((chat.match(/data-chat-clear/g) || []).length, 1, `one Clear button: ${file}`);
      assert.doesNotMatch(chat, /btn-gold|gold/, 'the launcher and the send button are navy, not gold');
      const hasBlock = /data-assistant/.test(html);
      assert.equal(hasBlock, FAQ_PAGES(build.pages).includes(file), `the field after the FAQ list, and only there: ${file}`);
      if (!hasBlock) continue;
      assert.ok(html.indexOf('data-assistant') > html.lastIndexOf('<details class="faq"'), `after the FAQ list: ${file}`);
      const block = html.slice(html.indexOf('<div class="ask"'), html.indexOf('</form>', html.indexOf('<div class="ask"')));
      assert.match(block, /^<div class="ask" data-assistant hidden>/);
      assert.doesNotMatch(block, /btn-gold/, 'one gold button per screen: the block\'s button is the outline');
      assert.match(block, /class="btn btn-outline" type="submit"/);
      assert.match(block, /\((?:automated answers|respuestas automáticas)\)/, 'the label says the answers are automated');
      assert.match(block, /<input id="ask-q" name="q" type="text" maxlength="600"/);
    }
    for (const file of ['thank-you.html', 'family-property-guide.html', '404.html']) assert.ok(NOINDEX(build.pages[file]), file);
  }
});

test('on: /ask is a page like the others (photo header, canonical, valid structured data, Spanish twin, sitemap path)', () => {
  for (const build of [local, sent]) {
    assert.equal(build.paths['ask.html'], '/ask');
    for (const [file, url] of [['ask.html', 'https://www.callharbison.com/ask'], ['es/ask.html', 'https://www.callharbison.com/es/ask']]) {
      const html = build.pages[file];
      assert.match(html, /<section class="hero image-header">/);
      assert.ok(html.includes(`<link rel="canonical" href="${url}">`), file);
      assert.doesNotMatch(html, /content="noindex/);
      for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) JSON.parse(m[1]);
      assert.equal((html.match(/<h1\b/g) || []).length, 1);
      assert.match(html, /<h1 class="page-title">(?:Ask a question|Haga una pregunta)<\/h1>/);
      assert.match(html, /call-harbison-reverse\.svg/);
      const footer = html.match(/<footer[\s\S]*?<\/footer>/)[0];
      assert.match(footer, /02059393/);
      assert.match(footer, /02227690/);
      assert.match(html, /<noscript>/);
      assert.match(html, /<section class="chat chat-inline" id="chat-page" data-chat data-inline /, 'the conversation in the page');
    }
    assert.match(build.pages['es/ask.html'], /<html lang="es-US"/);
    assert.match(build.pages['es/ask.html'], /<title>Haga una pregunta sobre la venta de su casa \| Call Harbison<\/title>/);
  }
});

// The compliance tests' own banned phrases, read from their source (as in assistant-security.test.js): every one in
// sales-accuracy.test.js, and the old brand from branding-release.test.js (its other checks are about one page each).
const patternsIn = (f) => [...readFileSync(new URL(f, import.meta.url), 'utf8')
  .matchAll(/assert\.doesNotMatch\([^,]+,\s*\/((?:\\.|[^/\\\n])+)\/([a-z]*)/g)].map((m) => new RegExp(m[1], m[2]));
const banned = [...patternsIn('sales-accuracy.test.js'), ...patternsIn('branding-release.test.js').filter((re) => re.test('Harbison Buys Homes'))];

test('on: the copy, branding and content-security rules hold on every page, the new page and window included', () => {
  assert.ok(banned.length >= 4);
  for (const build of [local, sent]) {
    for (const [file, html] of Object.entries(build.pages)) {
      for (const re of banned) assert.doesNotMatch(html, re, `${file}: ${re}`);
      assert.deepEqual(auditPage(html).problems, [], `${file}: inline handler or javascript: URL`);
      assert.doesNotMatch(html, /<[a-z][^>]*\son[a-z]+\s*=/i, `${file}: inline event handler`);
    }
    // The assistant's own copy: no arrows, no exclamation marks, one person's voice.
    for (const file of ['ask.html', 'es/ask.html', 'situations/inherited-property.html', 'es/index.html']) {
      const html = build.pages[file];
      const text = (part) => part.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ');
      const chat = html.slice(html.indexOf('<section class="chat'), html.indexOf('</section>', html.indexOf('<section class="chat')));
      const block = html.includes('<div class="ask"') ? html.slice(html.indexOf('<div class="ask"'), html.indexOf('</form>', html.indexOf('<div class="ask"'))) : '';
      for (const part of [chat, block]) assert.doesNotMatch(text(part), /→|!|the team|our licensed agent|el equipo/, file);
    }
  }
});

test('on: the privacy page says what happens to a question, in the wording for each mode', () => {
  const main = (html) => html.slice(html.indexOf('<main'), html.indexOf('</main>'));
  const lp = main(local.pages['privacy.html']);
  assert.match(lp, /<h2 class="prose-h">Questions typed into “Ask a question”<\/h2>/);
  assert.match(lp, /this website’s own server matches it to an answer already published here/);
  assert.match(lp, /Your question is not sent to any other company, and the server does not store or log it\./);
  assert.doesNotMatch(lp, /language model/);
  const cp = main(sent.pages['privacy.html']);
  assert.match(cp, /its replies are written by a language model that this company runs, using answers published on this website:<\/p>\s*<ul><li>Cloudflare<\/li><\/ul>/);
  assert.match(cp, /With each message, this website’s server sends that company the conversation so far \(up to your last six messages and the assistant’s replies to them\)/);
  assert.match(cp, /Every reply is checked on this server before it is shown, and a reply that fails a check is replaced with this website’s own text\./);
  assert.match(cp, /This website does not store or log your messages/);
  const ap = main(answers.pages['privacy.html']);
  assert.match(ap, /may send your question, with up to six of your earlier questions from this visit, to this company, which runs a language model:<\/p>\s*<ul><li>Cloudflare<\/li><\/ul>/);
  assert.match(ap, /only this website’s own text is shown to you in reply/);
  for (const p of [cp, ap]) {
    assert.match(p, /removes anything that looks like a phone number, email address, street address or long number, and anything after “my name is”/);
    assert.doesNotMatch(p, /not sent to any other company/);
  }
  for (const p of [lp, cp, ap]) assert.match(p, /counts them per internet address in its memory for up to a day/);
  assert.match(main(sent.pages['es/privacy.html']), /<ul><li>Cloudflare<\/li><\/ul>/);
  assert.match(main(sent.pages['es/privacy.html']), /sus respuestas las escribe un modelo de lenguaje/);
  assert.match(main(local.pages['es/privacy.html']), /Su pregunta no se envía a ninguna otra empresa/);
  assert.doesNotMatch(main(off.pages['privacy.html']), /Ask a question/);
});

test('the build helper, on: the index goes in a dot-folder the server never serves, and the script is fingerprinted', () => {
  const out = mkdtempSync(join(work, 'build-on-'));
  cpSync(join(repo, 'static/assistant.js'), join(out, 'assistant.js'));
  const name = finishAssistantBuild({ out, pages: Object.entries(sent.pages), env: { ASSISTANT: 'on', ASSISTANT_PROVIDER_NAME: 'Cloudflare' } });
  assert.match(name, /^assistant\.[0-9a-f]{10}\.js$/);
  assert.ok(existsSync(join(out, name)) && !existsSync(join(out, 'assistant.js')));
  const index = JSON.parse(readFileSync(join(out, INDEX_DIR, INDEX_FILE), 'utf8'));
  assert.equal(index.provider, 'Cloudflare');
  assert.equal(index.mode, 'chat');
  assert.ok(index.compliance.length >= 2 && index.compliance.every((r) => typeof r.source === 'string'), 'the banned promises, read from the compliance test');
  assert.match(index.facts, /DRE #02059393/);
  assert.deepEqual(Object.keys(index.own).sort(), ['email', 'host', 'phone', 'phoneDigits']);
  const kinds = index.answers.reduce((m, a) => ({ ...m, [`${a.lang} ${a.kind}`]: (m[`${a.lang} ${a.kind}`] || 0) + 1 }), {});
  assert.equal(kinds['en faq'], kinds['es faq']);
  assert.equal(kinds['en page'], kinds['es page']);
  assert.ok(kinds['en faq'] > 50 && kinds['en page'] > 30, JSON.stringify(kinds));
  assert.ok(index.answers.every((a) => /^\/(?!\/)/.test(a.url)));
  const collected = index.answers.filter((a) => a.kind !== 'fixed');
  assert.ok(collected.every((a) => !/\/(?:thank-you|privacy|terms|accessibility|family-property-guide|ask)\b/.test(a.url)), 'nothing from the pages that are not answers');
  assert.equal(new Set(index.answers.filter((a) => a.lang === 'en').map((a) => a.id)).size, index.answers.filter((a) => a.lang === 'en').length, 'each answer once');
});
