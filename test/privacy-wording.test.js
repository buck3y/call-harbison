// The privacy page and the cookie banner name only the third-party tools the build actually loads.
// site.config.mjs reads the environment when it is imported, so each build is rendered in its own process
// (as in test/analytics-defaults.test.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const render = (env) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', [
  "import site from './site.config.mjs';",
  "import { privacyPage } from './src/templates.mjs';",
  "import { loadDictionary, translatePage } from './src/i18n/translate.mjs';",
  'const html = privacyPage();',
  'const report = { missing: new Set() };',
  "translatePage(html, { dict: loadDictionary().dict, siteUrl: site.url, filePath: 'privacy.html', report });",
  'process.stdout.write(JSON.stringify({ html, missing: [...report.missing] }));',
].join('\n')], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  env: { ...process.env, VERCEL: '', ANALYTICS_DEFAULTS: '', GA_MEASUREMENT_ID: '', METRICOOL_HASH: '', GTM_ID: '', VERCEL_INSIGHTS: '', ...env },
}).toString());

const main = (html) => html.slice(html.indexOf('<main'), html.indexOf('</main>'));
// What lib/analytics-store.js, static/analytics.js, api/leads.js (the visit kept with a request), deploy/Caddyfile
// (the access log) and the [security] lines of api/hq.js, api/mcp.js, api/intake.js and api/leads.js do. "Raw IP
// addresses are not retained" was true of the statistics but not of those two logs, so it now names the statistics.
const firstParty = [
  /Our own website statistics record the pages you view/,
  /how far down it was read/,
  /the campaign labels in the link you followed; and whether that link carried an advertising click code \(only that it did, never the code\)/,
  /your browser’s language and time zone/,
  /whether this browser has visited before/,
  /the ZIP code, if you enter one/,
  /how quickly each page loaded, and how many script errors it had/,
  /when you send a form, a summary of that visit is kept with your request/,
  /your browser keeps its own count of visits and the date of the first one in its local storage, and sends only a range/,
  /The statistics do not keep IP addresses\./,
  /The web server’s access log keeps a line for each request for up to 30 days/,
  /with your IP address cut to its network \(the last part removed\)/,
  /The site’s security log records the IP address/,
  /Daily visitor hashes rotate, and browser Do Not Track and Global Privacy Control choices are honored for this first-party tracking\./,
  /data-analytics-optout/,
];
const retired = [/Raw IP addresses are not retained/, /They are kept separately from your form details\.</];

test('Vercel build (built-in IDs): the privacy page names the tools that load after consent', () => {
  const { html, missing } = render({ VERCEL: '1' });
  assert.match(html, /<html [^>]*data-trackers="ga metricool"/);
  assert.match(main(html), /<li>Google Analytics<\/li>/);
  assert.match(main(html), /<li>Metricool<\/li>/);
  assert.match(main(html), /They load only if you accept\./);
  for (const re of firstParty) assert.match(html, re);
  for (const re of retired) assert.doesNotMatch(html, re);
  assert.deepEqual(missing, [], 'every sentence has Spanish');
});

test('no IDs (the server default, or ANALYTICS_DEFAULTS=off): no third-party tracker named, no analytics cookies implied', () => {
  for (const env of [{}, { VERCEL: '1', ANALYTICS_DEFAULTS: 'off' }, { VERCEL: '1', ANALYTICS_DEFAULTS: 'off', VERCEL_INSIGHTS: 'off' }]) {
    const { html, missing } = render(env);
    assert.match(html, /<html [^>]*data-trackers=""/);
    assert.doesNotMatch(html, /Google Analytics|Google Tag Manager|Metricool|googletagmanager/i);
    assert.doesNotMatch(main(html), /through cookies/);
    assert.match(main(html), /this site uses no third-party analytics or advertising tools\./i);
    for (const re of firstParty) assert.match(html, re);
    for (const re of retired) assert.doesNotMatch(html, re);
    assert.deepEqual(missing, [], 'every sentence has Spanish');
    if (!env.VERCEL || env.VERCEL_INSIGHTS === 'off') assert.doesNotMatch(main(html), /Vercel/);
    else assert.match(main(html), /Vercel Web Analytics and Speed Insights/);
  }
});

// The banner script, run in a minimal fake DOM (the APIs consent.js already uses).
const source = readFileSync(new URL('../static/consent.js', import.meta.url), 'utf8');
// navigator: what the browser reports (globalPrivacyControl, doNotTrack). stored: what localStorage already holds
// under "hbh-consent". Returns what is on the page and in storage afterwards, and click(label) to press a button.
function banner({ trackers, lang = 'en-US', navigator = {}, stored } = {}) {
  const el = () => ({
    children: [], attrs: {}, text: '', handlers: {}, removed: false,
    setAttribute(k, v) { this.attrs[k] = v; },
    append(...nodes) { this.children.push(...nodes); },
    addEventListener(type, fn) { this.handlers[type] = fn; },
    remove() { this.removed = true; },
    set textContent(v) { this.text = v; }, get textContent() { return this.text; },
  });
  const body = el();
  const document = { documentElement: { lang, dataset: trackers === undefined ? {} : { trackers } }, body, createElement: el, querySelectorAll: () => [] };
  const storage = new Map(stored === undefined ? [] : [['hbh-consent', JSON.stringify(stored)]]);
  const loaded = [];
  const window = { hbhLoadAnalytics: () => loaded.push('analytics') };
  vm.runInNewContext(source, { document, window, navigator, localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) } });
  const flat = (n) => (typeof n === 'string' ? n : [n.text, ...n.children.map(flat)].join(''));
  const shown = body.children.find((n) => !n.removed);
  const buttons = shown ? shown.children.at(-1).children : [];
  return {
    shown: Boolean(shown),
    label: shown?.attrs['aria-label'],
    title: shown?.children[0].text,
    text: shown ? flat(shown) : '',
    buttons: buttons.map((b) => b.text),
    click(name) { buttons.find((b) => b.text === name).handlers.click(); return { removed: shown.removed, saved: JSON.parse(storage.get('hbh-consent')), loaded }; },
    saved: () => (storage.has('hbh-consent') ? JSON.parse(storage.get('hbh-consent')) : null),
    loaded,
  };
}

test('the banner follows <html data-trackers>', () => {
  const legacy = banner();
  assert.match(legacy.text, /with Google Analytics and similar tools/);
  const defaults = banner({ trackers: 'ga metricool' });
  assert.match(defaults.text, /with our own statistics, Google Analytics and Metricool to understand/);
  assert.equal(defaults.label, 'Cookie and privacy choices');
  const none = banner({ trackers: '' });
  assert.doesNotMatch(none.text, /Google|Metricool|similar tools/);
  assert.match(none.text, /We use no cookies or third-party tools for this\./);
  assert.match(none.text, /decline and we will stop counting your visits/);
  assert.equal(none.label, 'Cookie and privacy choices');
  const spanish = banner({ trackers: '', lang: 'es-US' });
  assert.match(spanish.text, /No usamos cookies ni herramientas de terceros/);
  assert.match(banner({ trackers: 'ga', lang: 'es-US' }).text, /con nuestras propias estadísticas y Google Analytics para/);
});

test('every new visitor sees the cookie notice once: a choice without a browser signal, "honored" with one', () => {
  // No signal, nothing stored: the choice, with two buttons of the same weight.
  const first = banner({ trackers: '' });
  assert.equal(first.title, 'Cookies and your privacy');
  assert.deepEqual(first.buttons, ['Decline', 'Accept']);
  assert.equal(first.saved(), null, 'nothing is stored until a button is pressed');
  const accepted = first.click('Accept');
  assert.deepEqual([accepted.removed, accepted.saved.value, accepted.saved.seen], [true, 'granted', true]);
  assert.deepEqual(accepted.loaded, ['analytics'], 'accepting loads the measurement tools');
  assert.equal(banner({ trackers: '', stored: accepted.saved }).shown, false, 'and the notice does not come back');
  assert.equal(banner({ trackers: '' }).click('Decline').saved.value, 'denied');

  // Global Privacy Control or Do Not Track: declined at once, and the notice says the signal was honored.
  for (const [navigator, names] of [[{ globalPrivacyControl: true }, 'Global Privacy Control'], [{ doNotTrack: '1' }, 'Do Not Track'], [{ globalPrivacyControl: true, doNotTrack: '1' }, 'Global Privacy Control and Do Not Track']]) {
    const signal = banner({ trackers: 'ga', navigator });
    assert.equal(signal.shown, true, names);
    assert.equal(signal.title, 'Cookies and your privacy');
    assert.ok(signal.text.includes(`Your browser sends a ${names} signal, and this site honors it. Opt-out request honored:`), signal.text);
    assert.ok(signal.text.includes("Details are in our Privacy Policy."), signal.text);
    assert.deepEqual(signal.buttons, ['OK'], 'nothing to choose');
    assert.deepEqual([signal.saved().value, signal.saved().seen], ['denied', false], 'declined before any button is pressed');
    assert.deepEqual(signal.loaded, [], 'no measurement tool loads');
    // Until it is dismissed it shows on the next page too; after OK it does not come back.
    assert.equal(banner({ trackers: 'ga', navigator, stored: signal.saved() }).shown, true);
    const ok = signal.click('OK');
    assert.deepEqual([ok.removed, ok.saved.value, ok.saved.seen], [true, 'denied', true]);
    assert.equal(banner({ trackers: 'ga', navigator, stored: ok.saved }).shown, false);
  }
  const spanish = banner({ trackers: '', lang: 'es', navigator: { globalPrivacyControl: true } });
  assert.match(spanish.text, /Su navegador envía una señal de Control Global de Privacidad \(Global Privacy Control\), y este sitio la respeta\. Solicitud de exclusión respetada:/);
  assert.deepEqual(spanish.buttons, ['Entendido']);
  // What it says is switched off follows the build, like the rest of the banner: only the tools this build has.
  const gpc = { globalPrivacyControl: true };
  assert.match(banner({ trackers: '', navigator: gpc }).text, /Opt-out request honored: we do not count your visits\. Details are in our Privacy Policy\./);
  assert.match(banner({ trackers: 'ga metricool', navigator: gpc }).text, /we do not count your visits, and we do not load Google Analytics or Metricool\. Details/);
  assert.match(banner({ navigator: gpc }).text, /we do not count your visits, and we do not load analytics tools that need your consent\. Details/);
  assert.match(banner({ trackers: 'ga gtm', lang: 'es', navigator: gpc }).text, /no contamos sus visitas ni cargamos Google Analytics ni Google Tag Manager\. Los detalles/);
  assert.doesNotMatch(banner({ trackers: '', navigator: gpc }).text, /Google|Metricool|tools/);

  // A decline stored before this notice existed. With a signal on, no banner was ever shown: show it once.
  const old = { value: 'denied', at: Date.now() };
  assert.equal(banner({ trackers: '', navigator: { globalPrivacyControl: true }, stored: old }).shown, true);
  assert.equal(banner({ trackers: '', stored: old }).shown, false, 'without a signal, the visitor pressed Decline: nothing more to say');
  // A signal the browser starts sending after an Accept wins over it: declined, nothing loads, and the notice says so.
  const later = banner({ trackers: 'ga', navigator: { doNotTrack: '1' }, stored: { value: 'granted', at: Date.now(), seen: true } });
  assert.deepEqual([later.shown, later.buttons, later.loaded, later.saved().value], [true, ['OK'], [], 'denied']);
  // An Accept given while the signal was already on (through the footer's "Privacy choices" link) stands.
  const withSignal = banner({ trackers: 'ga', navigator: { doNotTrack: '1' } });
  assert.equal(banner({ trackers: 'ga', navigator: { doNotTrack: '1' }, stored: { value: 'granted', at: Date.now(), seen: true, signal: true } }).shown, false);
  assert.equal(withSignal.click('OK').saved.signal, undefined);
});

test('the check in the page head agrees: a browser signal beats a stored Accept, unless the Accept was given with the signal on', () => {
  const head = /<script>(function hbhOk\(\)\{[\s\S]*?)<\/script>/.exec(readFileSync(new URL('../src/templates.mjs', import.meta.url), 'utf8'))[1];
  const ok = (stored, navigator = {}) => vm.runInNewContext(`${head}; hbhOk()`, { navigator, localStorage: { getItem: () => (stored ? JSON.stringify(stored) : null) }, Date });
  const at = Date.now();
  assert.equal(ok(null), false);
  assert.equal(ok({ value: 'denied', at }), false);
  assert.equal(ok({ value: 'granted', at }), true);
  assert.equal(ok({ value: 'granted', at: at - 366 * 24 * 60 * 60 * 1000 }), false, 'a choice lasts twelve months');
  assert.equal(ok({ value: 'granted', at }, { globalPrivacyControl: true }), false);
  assert.equal(ok({ value: 'granted', at }, { doNotTrack: '1' }), false);
  assert.equal(ok({ value: 'granted', at, signal: true }, { globalPrivacyControl: true, doNotTrack: '1' }), true);
});
