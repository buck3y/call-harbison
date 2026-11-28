// Cookie and privacy choices: the notice every new visitor sees. Analytics and marketing measurement tools load only
// after the visitor accepts. A browser that sends Global Privacy Control or Do Not Track is treated as having
// declined, and its notice says the signal was honored (one button, nothing to choose).
// The choice is stored in this browser only (localStorage) and expires after 12 months.
(() => {
  const KEY = 'hbh-consent';
  const MAX_AGE = 365 * 24 * 60 * 60 * 1000;
  const spanish = (document.documentElement.lang || '').toLowerCase().startsWith('es');
  const say = (english, es) => (spanish ? es : english);
  // <html data-trackers> lists the third-party tools this page can load after consent ("ga gtm metricool"); empty
  // means none. A page without the attribute keeps the general wording.
  const trackers = document.documentElement?.dataset?.trackers;
  const NAMES = { ga: 'Google Analytics', gtm: 'Google Tag Manager', metricool: 'Metricool' };
  const named = String(trackers || '').split(/\s+/).map((key) => NAMES[key]).filter(Boolean);
  const listOf = (items, and) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${and} ${items[items.length - 1]}`);
  const usageText = () => {
    if (trackers === undefined) {
      return say(
        'We collect website usage data, such as pages visited and device type, with Google Analytics and similar tools to understand what helps visitors and improve this site. Accept to allow it, or decline and we will use only what the site needs to work. Details are in our ',
        'Recopilamos datos de uso del sitio, como las páginas visitadas y el tipo de dispositivo, con Google Analytics y herramientas similares para entender qué ayuda a los visitantes y mejorar este sitio. Acepte para permitirlo, o rechace y usaremos solo lo que el sitio necesita para funcionar. Los detalles están en nuestra '
      );
    }
    if (!named.length) {
      return say(
        'We count visits to this site ourselves, noting things such as the pages visited and the type of device, to understand what helps visitors and improve the site. We use no cookies or third-party tools for this. Accept to allow it, or decline and we will stop counting your visits. Details are in our ',
        'Contamos nosotros mismos las visitas a este sitio, anotando datos como las páginas visitadas y el tipo de dispositivo, para entender qué ayuda a los visitantes y mejorar el sitio. No usamos cookies ni herramientas de terceros para esto. Acepte para permitirlo, o rechace y dejaremos de contar sus visitas. Los detalles están en nuestra '
      );
    }
    return say(
      `We collect website usage data, such as pages visited and device type, with ${listOf(['our own statistics', ...named], 'and')} to understand what helps visitors and improve this site. Accept to allow it, or decline and we will use only what the site needs to work. Details are in our `,
      `Recopilamos datos de uso del sitio, como las páginas visitadas y el tipo de dispositivo, con ${listOf(['nuestras propias estadísticas', ...named], 'y')} para entender qué ayuda a los visitantes y mejorar este sitio. Acepte para permitirlo, o rechace y usaremos solo lo que el sitio necesita para funcionar. Los detalles están en nuestra `
    );
  };

  // The browser's own privacy signals. Either one counts as a decline.
  const signals = () => [
    navigator.globalPrivacyControl === true && say('Global Privacy Control', 'Control Global de Privacidad (Global Privacy Control)'),
    navigator.doNotTrack === '1' && say('Do Not Track', 'No rastrear (Do Not Track)'),
  ].filter(Boolean);
  // The stored choice: { value: 'granted' | 'denied', seen, signal } or null.
  //   seen: true once the visitor pressed a button; false for a decline recorded for a browser signal whose notice is
  //   still up; missing on a choice stored before that notice existed.
  //   signal: true on an Accept given while the browser was already sending a signal (the footer's "Privacy choices"
  //   link). Only such an Accept stands against the signal; the check in the page head (hbhOk) reads the same field.
  const read = () => {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (saved && (saved.value === 'granted' || saved.value === 'denied') && Date.now() - saved.at < MAX_AGE) return { value: saved.value, seen: saved.seen, signal: saved.signal === true };
    } catch {}
    return null;
  };
  const write = (value, seen = true) => {
    try { localStorage.setItem(KEY, JSON.stringify({ value, at: Date.now(), seen, ...(value === 'granted' && signals().length ? { signal: true } : {}) })); } catch {}
  };
  // What the signal switches off, said for this build: our own counting, and the tools the banner would ask about.
  const signalText = (names) => {
    const tools = trackers === undefined
      ? say(', and we do not load analytics tools that need your consent', ' ni cargamos herramientas de análisis que requieran su consentimiento')
      : named.length ? say(`, and we do not load ${listOf(named, 'or')}`, ` ni cargamos ${listOf(named, 'ni')}`) : '';
    return say(
      `Your browser sends a ${listOf(names, 'and')} signal, and this site honors it. Opt-out request honored: we do not count your visits${tools}. Details are in our `,
      `Su navegador envía una señal de ${listOf(names, 'y')}, y este sitio la respeta. Solicitud de exclusión respetada: no contamos sus visitas${tools}. Los detalles están en nuestra `
    );
  };

  const apply = (value) => {
    if (value === 'granted') {
      for (const name of ['hbhLoadAnalytics', 'hbhLoadMetricool', 'hbhLoadTagManager']) {
        try { if (typeof window[name] === 'function') window[name](); } catch {}
      }
    }
  };

  let banner = null;
  const close = () => { if (banner) { banner.remove(); banner = null; } };
  const choose = (value) => { write(value); close(); apply(value); };

  // honored: the names of the browser signals that were honored (then there is nothing to choose, only to read).
  const open = (honored = []) => {
    if (banner) return;
    banner = document.createElement('div');
    banner.className = 'consent';
    banner.setAttribute('role', 'dialog');
    banner.setAttribute('aria-label', say('Cookie and privacy choices', 'Opciones de cookies y privacidad'));
    const title = document.createElement('p');
    title.className = 'consent-title';
    title.textContent = say('Cookies and your privacy', 'Cookies y su privacidad');
    const text = document.createElement('p');
    text.className = 'consent-text';
    text.append(honored.length ? signalText(honored) : usageText());
    const link = document.createElement('a');
    link.href = spanish ? '/es/privacy' : '/privacy';
    link.textContent = say('Privacy Policy', 'Política de privacidad');
    text.append(link, '.');
    const actions = document.createElement('div');
    actions.className = 'consent-actions';
    const button = (label, onClick, extra = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn ${extra || 'btn-ghost-dark'} consent-btn`;
      b.textContent = label;
      b.addEventListener('click', onClick);
      return b;
    };
    if (honored.length) actions.append(button(say('OK', 'Entendido'), () => choose('denied')));
    else actions.append(button(say('Decline', 'Rechazar'), () => choose('denied')), button(say('Accept', 'Aceptar'), () => choose('granted'), 'btn-gold'));
    banner.append(title, text, actions);
    document.body.append(banner);
  };

  // The footer's "Privacy choices" link always offers the choice itself.
  document.querySelectorAll('[data-consent-open]').forEach((el) => el.addEventListener('click', (event) => { event.preventDefault(); close(); open(); }));

  const saved = read();
  const honored = signals();
  if (saved) {
    // A signal the browser started sending after an Accept wins over that Accept.
    if (saved.value === 'granted' && honored.length && !saved.signal) { write('denied', false); open(honored); return; }
    apply(saved.value);
    // Declined for a browser signal, and the visitor has not yet dismissed the notice that says so (a decline stored
    // before the notice existed counts too: with a signal on, no banner was ever shown).
    if (saved.value === 'denied' && saved.seen !== true && honored.length) open(honored);
    return;
  }
  if (honored.length) { write('denied', false); open(honored); return; }
  open();
})();
