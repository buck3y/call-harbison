// "Ask a question" in the pages (the chat window, /ask, the footer link, the privacy paragraph). site.config.mjs reads
// the environment at import, so each build is rendered in its own process (as test/privacy-wording.test.js does).
//   off (ASSISTANT=off) and the default (no provider named): no trace at all, and the same bytes: a model writes every
//     reply, so with no provider there is nothing that could answer and nothing of the chat is built;
//   preview (ASSISTANT_PREVIEW=1, what dev.mjs sets) with no provider: the window is there and says that no model is
//     connected, its field and send button disabled; no privacy paragraph (nothing can leave);
//   a provider named: the chat, the copy, search and branding rules, the privacy paragraph in its chat wording.
// In no build is there a field after the FAQ lists any more.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditPage } from '../lib/csp.js';
import { assistantStyles, finishAssistantBuild, INDEX_DIR, INDEX_FILE } from '../lib/assistant/collect.js';
import { chatCopy } from '../src/content-assistant.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'hbh-ask-pages-'));
const CLEAN = { VERCEL: '', ANALYTICS_DEFAULTS: '', GA_MEASUREMENT_ID: '', METRICOOL_HASH: '', GTM_ID: '', VERCEL_INSIGHTS: '', SITE_URL: '', ASSISTANT: '', ASSISTANT_PROVIDER_NAME: '', ASSISTANT_PREVIEW: '', BUILD_OUT: '' };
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
const none = render('none', {});
const preview = render('preview', { ASSISTANT_PREVIEW: '1' });
const sent = render('sent', { ASSISTANT_PROVIDER_NAME: 'Cloudflare' });
process.on('exit', () => rmSync(work, { recursive: true, force: true }));

const MARKERS = [/data-assistant/, /data-chat/, /assistant\.js/, /href="\/(?:es\/)?ask"/, /“Ask a question”|“Haga una pregunta”/, /class="(?:ask|chat)/];
const NOINDEX = (html) => /<meta name="robots" content="noindex/.test(html);
const chatOf = (html) => html.slice(html.indexOf('<section class="chat'), html.indexOf('</section>', html.indexOf('<section class="chat')));
const main = (html) => html.slice(html.indexOf('<main'), html.indexOf('</main>'));

/** Every file under a folder, as relative path -> bytes. */
function filesOf(dir) {
  const out = new Map();
  const walk = (d) => { for (const name of readdirSync(d)) { const p = join(d, name); if (statSync(p).isDirectory()) walk(p); else out.set(relative(dir, p), readFileSync(p)); } };
  walk(dir);
  return out;
}
const build = (name, env) => { const out = join(work, `build-${name}`); execFileSync(process.execPath, ['build.mjs'], { cwd: repo, env: { ...process.env, ...CLEAN, ...env, BUILD_OUT: out }, stdio: 'pipe' }); return out; };

test('ASSISTANT=off and the default (no provider named): not a trace of the assistant in any page, the same pages, and no /ask', () => {
  assert.ok(Object.keys(off.pages).length > 100);
  for (const build of [off, none]) {
    for (const [file, html] of Object.entries(build.pages)) for (const re of MARKERS) assert.doesNotMatch(html, re, file);
    assert.ok(!('ask.html' in build.pages) && !('es/ask.html' in build.pages));
  }
  assert.deepEqual(none.pages, off.pages, 'with no provider the pages are exactly the pages with the assistant off');
  // The build helper removes the copied static/assistant.js and writes no index, in both.
  for (const env of [{ ASSISTANT: 'off' }, {}, { ASSISTANT: 'on' }]) {
    const out = mkdtempSync(join(work, 'build-off-'));
    cpSync(join(repo, 'static/assistant.js'), join(out, 'assistant.js'));
    finishAssistantBuild({ out, pages: Object.entries(off.pages), env });
    assert.deepEqual(readdirSync(out), [], JSON.stringify(env));
  }
});

test('the default build is byte-for-byte the ASSISTANT=off build: pages, stylesheet, fingerprints, and nothing of the assistant', () => {
  const plain = filesOf(build('default', {}));
  const switchedOff = filesOf(build('off', { ASSISTANT: 'off' }));
  assert.deepEqual([...plain.keys()].sort(), [...switchedOff.keys()].sort());
  for (const [file, bytes] of plain) assert.ok(bytes.equals(switchedOff.get(file)), file);
  const files = [...plain.keys()];
  assert.ok(files.length > 100);
  assert.ok(!files.some((f) => /(?:^|\/)assistant\.|(?:^|\/)\.assistant\/|(?:^|\/)ask\.html$/.test(f)), 'no script, no index, no /ask');
  const css = files.find((f) => /^styles\.[0-9a-f]{10}\.css$/.test(f));
  assert.doesNotMatch(plain.get(css).toString(), /\.chat/);
  // A preview build does have the chat, and its own stylesheet; with a provider, the index too.
  const withPreview = filesOf(build('preview', { ASSISTANT_PREVIEW: '1' }));
  assert.ok([...withPreview.keys()].some((f) => /^assistant\.[0-9a-f]{10}\.js$/.test(f)));
  assert.ok(withPreview.has('ask.html') && withPreview.has(join(INDEX_DIR, INDEX_FILE)));
  assert.equal(JSON.parse(withPreview.get(join(INDEX_DIR, INDEX_FILE))).provider, '');
});

test('the stylesheet the build fingerprints: without the assistant\'s section unless the assistant is on', () => {
  const css = readFileSync(join(repo, 'static/styles.css'), 'utf8');
  const start = css.indexOf('/* ---------- Ask a question (the assistant');
  const endMark = '/* ---------- end Ask a question';
  const end = css.indexOf('*/', css.indexOf(endMark)) + 2;
  assert.ok(start > 0 && end > start, 'both marker comments are in static/styles.css');
  const without = css.slice(0, start).replace(/\n+$/, '') + css.slice(end);
  for (const env of [{ ASSISTANT: 'off' }, {}, { ASSISTANT: 'on' }, { ASSISTANT: 'off', ASSISTANT_PROVIDER_NAME: 'Cloudflare' }]) assert.equal(assistantStyles(css, env), without, JSON.stringify(env));
  assert.doesNotMatch(without, /\.ask\b|\.ask-|\.chat/);
  for (const env of [{ ASSISTANT_PROVIDER_NAME: 'Cloudflare' }, { ASSISTANT_PREVIEW: '1' }]) assert.equal(assistantStyles(css, env), css, JSON.stringify(env));
  assert.doesNotMatch(css, /\.ask\b|\.ask-/, 'the field after the FAQ lists has no styles left');
  assert.doesNotMatch(css.slice(end), /\.chat/, 'every assistant rule is inside the marked section');
});

test('on: every English text on every page has Spanish, in the preview and with a provider', () => {
  for (const build of [preview, sent]) assert.deepEqual(build.missing, []);
});

test('the field after the FAQ lists is gone from every page, in both languages, in every build', () => {
  for (const build of [off, none, preview, sent]) {
    for (const [file, html] of Object.entries(build.pages)) {
      assert.doesNotMatch(html, /data-assistant|data-ask-form|class="ask[" -]|id="ask-q"|Ask your own question|Haga su propia pregunta|automated answers|respuestas automáticas/, file);
    }
  }
  assert.ok(Object.values(sent.pages).some((html) => /<details class="faq"/.test(html)), 'the FAQ lists themselves are still there');
});

test('on: the chat window on every public page, nothing on the pages kept out of search', () => {
  for (const build of [preview, sent]) {
    for (const [file, html] of Object.entries(build.pages)) {
      const scripts = (html.match(/<script src="\/assistant\.js" defer><\/script>/g) || []).length;
      const panels = (html.match(/<section class="chat[^"]*" id="chat(?:-page)?" data-chat/g) || []).length;
      if (file !== '404.html') assert.match(html, /<a href="\/(?:es\/)?ask">(?:Ask a question|Haga una pregunta)<\/a><\/nav>/, `footer link: ${file}`);
      if (NOINDEX(html)) {
        assert.equal(scripts + panels, 0, `nothing on a page kept out of search: ${file}`);
        continue;
      }
      assert.equal(scripts, 1, `the script once: ${file}`);
      assert.equal(panels, 1, `one chat window: ${file}`);
      const isAsk = /(?:^|\/)ask\.html$/.test(file);
      assert.equal(/data-chat-open/.test(html), !isAsk, `a launcher everywhere but /ask: ${file}`);
      const chat = chatOf(html);
      assert.match(chat, /data-chat(?: data-inline)?(?: data-chat-offline)? data-phone="\+16614727499" data-phone-label="\(661\) 472-7499" aria-label="[^"]+" hidden>/, `hidden until the script starts: ${file}`);
      assert.match(chat, /role="log" aria-live="polite"/);
      assert.match(chat, /maxlength="600"/);
      assert.match(chat, /not an offer or advice|no una oferta ni un consejo/, 'the notice under the field');
      if (isAsk) assert.doesNotMatch(chat, /chat-head|data-chat-close/, '/ask: the conversation sits in the page, with no head bar and no close button');
      else assert.match(chat, /<span class="chat-role">(?:Automated assistant|Asistente automático)<\/span>[\s\S]*data-chat-clear[\s\S]*data-chat-close/, 'the floating window says it is automated, and has Clear and close');
      assert.equal((chat.match(/data-chat-clear/g) || []).length, 1, `one Clear button: ${file}`);
      assert.doesNotMatch(chat, /btn-gold|gold/, 'the launcher and the send button are navy, not gold');
    }
    for (const file of ['thank-you.html', 'family-property-guide.html', '404.html']) assert.ok(NOINDEX(build.pages[file]), file);
  }
});

test('the preview with no provider: the window says no model is connected, its field and send button are disabled, and the privacy page says nothing of it', () => {
  const offline = 'No AI model is connected to this chat yet, so it cannot answer. Add a provider’s settings to the .env file and restart the preview. The steps are in docs/ASSISTANT.md.';
  assert.equal(chatCopy.offline, offline);
  for (const [file, html] of Object.entries(preview.pages)) {
    if (NOINDEX(html) || file === '404.html') continue;
    const chat = chatOf(html);
    assert.match(chat, / data-chat-offline /, file);
    const english = !file.startsWith('es/');
    assert.ok(chat.includes(english ? offline : 'Todavía no hay ningún modelo de IA conectado a este chat'), `the notice: ${file}`);
    assert.doesNotMatch(chat, /I’m an automated assistant, not Nathanael|Soy un asistente automático, no Nathanael|data-chat-starter/, `no welcome and no suggested questions: ${file}`);
    assert.match(chat, /<input id="chat(?:-page)?-input" name="message" type="text" maxlength="600"[^>]* disabled>/, `the field is disabled: ${file}`);
    assert.match(chat, /<button class="chat-send" type="submit" disabled>/, `the send button is disabled: ${file}`);
  }
  assert.ok('ask.html' in preview.pages && 'es/ask.html' in preview.pages);
  for (const file of ['privacy.html', 'es/privacy.html']) assert.doesNotMatch(main(preview.pages[file]), /Questions typed into|Preguntas escritas en|language model|modelo de lenguaje/, file);
  // With a provider: the welcome and the suggested questions, the field enabled, nothing offline.
  const live = chatOf(sent.pages['index.html']);
  assert.doesNotMatch(live, /data-chat-offline|disabled|No AI model/);
  assert.match(live, /I’m an automated assistant, not Nathanael, and I answer from this website/);
  assert.equal((live.match(/data-chat-starter>/g) || []).length, 4);
});

test('on: /ask is a page like the others (photo header, canonical, valid structured data, Spanish twin, sitemap path)', () => {
  for (const build of [preview, sent]) {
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
  for (const build of [preview, sent]) {
    for (const [file, html] of Object.entries(build.pages)) {
      for (const re of banned) assert.doesNotMatch(html, re, `${file}: ${re}`);
      assert.deepEqual(auditPage(html).problems, [], `${file}: inline handler or javascript: URL`);
      assert.doesNotMatch(html, /<[a-z][^>]*\son[a-z]+\s*=/i, `${file}: inline event handler`);
    }
    // The assistant's own copy: no arrows, no exclamation marks, one person's voice.
    for (const file of ['ask.html', 'es/ask.html', 'situations/inherited-property.html', 'es/index.html']) {
      const text = chatOf(build.pages[file]).replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ');
      assert.doesNotMatch(text, /→|!|the team|our licensed agent|el equipo/, file);
    }
  }
});

test('with a provider named: the privacy page says what happens to a message, in English and Spanish', () => {
  const cp = main(sent.pages['privacy.html']);
  assert.match(cp, /<h2 class="prose-h">Questions typed into “Ask a question”<\/h2>/);
  assert.match(cp, /its replies are written by a language model that this company runs, using answers published on this website:<\/p>\s*<ul><li>Cloudflare<\/li><\/ul>/);
  assert.match(cp, /With each message, this website’s server sends that company the conversation so far \(up to your last six messages and the assistant’s replies to them\)/);
  assert.match(cp, /removes anything that looks like a phone number, email address, street address or long number, and anything after “my name is”/);
  assert.match(cp, /Every reply is checked on this server before it is shown, and a reply that fails a check is replaced with a short note that points you to Nathanael\./);
  assert.doesNotMatch(cp, /replaced with this website’s own text|matches it to an answer already published|only this website’s own text is shown/);
  assert.match(cp, /This website does not store or log your messages/);
  assert.match(cp, /counts them per internet address in its memory for up to a day/);
  assert.match(cp, /whether you used the “Ask a question” assistant \(never what you asked\)/);
  const es = main(sent.pages['es/privacy.html']);
  assert.match(es, /<ul><li>Cloudflare<\/li><\/ul>/);
  assert.match(es, /sus respuestas las escribe un modelo de lenguaje/);
  assert.match(es, /se reemplaza por una nota breve que le indica que hable con Nathanael/);
  for (const build of [off, none]) assert.doesNotMatch(main(build.pages['privacy.html']), /Ask a question/);
});

test('any of the providers in the docs can be named on the privacy page without English left untranslated', () => {
  for (const name of ['Anthropic', 'Cloudflare', 'OpenAI', 'xAI', 'Google', 'Groq', 'OpenRouter', 'Mistral']) {
    const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', [
      "import site from './site.config.mjs';",
      "import { privacyPage } from './src/templates.mjs';",
      "import { loadDictionary, translatePage } from './src/i18n/translate.mjs';",
      'const html = privacyPage(); const report = { missing: new Set() };',
      "const es = translatePage(html, { dict: loadDictionary().dict, siteUrl: site.url, filePath: 'privacy.html', report });",
      'process.stdout.write(JSON.stringify({ html, es, missing: [...report.missing] }));',
    ].join('\n')], { cwd: repo, env: { ...process.env, ...CLEAN, ASSISTANT_PROVIDER_NAME: name } }).toString());
    assert.ok(out.html.includes(`<ul><li>${name}</li></ul>`), name);
    assert.ok(out.es.includes(`<ul><li>${name}</li></ul>`), name);
    assert.deepEqual(out.missing, [], name);
  }
});

test('the build helper, on: the index goes in a dot-folder the server never serves, carries SOUL.md as built, and the script is fingerprinted', () => {
  const out = mkdtempSync(join(work, 'build-on-'));
  cpSync(join(repo, 'static/assistant.js'), join(out, 'assistant.js'));
  const name = finishAssistantBuild({ out, pages: Object.entries(sent.pages), env: { ASSISTANT_PROVIDER_NAME: 'Cloudflare' } });
  assert.match(name, /^assistant\.[0-9a-f]{10}\.js$/);
  assert.ok(existsSync(join(out, name)) && !existsSync(join(out, 'assistant.js')));
  const index = JSON.parse(readFileSync(join(out, INDEX_DIR, INDEX_FILE), 'utf8'));
  assert.deepEqual(Object.keys(index).sort(), ['answers', 'compliance', 'own', 'provider', 'soul', 'version']);
  assert.equal(index.version, 3);
  assert.equal(index.provider, 'Cloudflare');
  assert.ok(!('mode' in index) && !('facts' in index));
  assert.ok(index.compliance.length >= 2 && index.compliance.every((r) => typeof r.source === 'string'), 'the banned promises, read from the compliance test');
  assert.match(index.soul, /^# Who you are\n/);
  assert.match(index.soul, /DRE #02059393/);
  assert.doesNotMatch(index.soul, /\{\{|\}\}|<!--|-->/);
  assert.deepEqual(Object.keys(index.own).sort(), ['email', 'host', 'phone', 'phoneDigits']);
  const kinds = index.answers.reduce((m, a) => ({ ...m, [`${a.lang} ${a.kind}`]: (m[`${a.lang} ${a.kind}`] || 0) + 1 }), {});
  assert.equal(kinds['en faq'], kinds['es faq']);
  assert.equal(kinds['en page'], kinds['es page']);
  assert.ok(kinds['en faq'] > 50 && kinds['en page'] > 30, JSON.stringify(kinds));
  assert.deepEqual(index.answers.filter((a) => a.kind === 'fixed' && a.lang === 'en').map((a) => a.id).sort(), ['x-conversation-end', 'x-handoff', 'x-language', 'x-limit', 'x-off-topic', 'x-unavailable']);
  assert.ok(index.answers.every((a) => /^\/(?!\/)/.test(a.url) && !('topic' in a)));
  const collected = index.answers.filter((a) => a.kind !== 'fixed');
  assert.ok(collected.every((a) => !/\/(?:thank-you|privacy|terms|accessibility|family-property-guide|ask)\b/.test(a.url)), 'nothing from the pages that are not answers');
  assert.equal(new Set(index.answers.filter((a) => a.lang === 'en').map((a) => a.id)).size, index.answers.filter((a) => a.lang === 'en').length, 'each answer once');
});
