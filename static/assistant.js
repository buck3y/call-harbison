// "Ask a question": the chat window (docs/ASSISTANT.md). Loaded, deferred, on the public pages of a build with the
// assistant on. It talks to /api/assistant and shows what comes back: a model's reply that passed every check on the
// server, or one of the server's fixed notes (the hand-off to Nathanael, "not available", the limits).
// In the local preview with no model connected the window carries data-chat-offline: it opens and closes, says so, and
// sends nothing.
// Rules kept here: every string reaches the page through textContent; every link is built here, from a path that
// starts with one "/" or from the site's own phone number; no inline handlers; the conversation is kept in
// sessionStorage only, until the tab closes or the visitor chooses Clear; analytics get event names, never text.
// The server signs the conversation; this script stores its own message exactly as sent, then the reply's `turn`, and
// the newest `tag`, and sends them back with the next message (api/assistant.js).
(() => {
  const panel = document.querySelector('[data-chat]');
  if (!panel) return;
  const log = panel.querySelector('[data-chat-log]');
  const form = panel.querySelector('[data-chat-form]');
  const input = form && form.querySelector('input[name="message"]');
  const send = form && form.querySelector('button[type="submit"]');
  if (!log || !form || !input || !send) return;
  const inline = panel.hasAttribute('data-inline');
  const launcher = document.querySelector('[data-chat-open]');
  const clear = panel.querySelector('[data-chat-clear]');
  const close = panel.querySelector('[data-chat-close]');
  const starters = panel.querySelector('[data-chat-starters]');
  const offline = panel.hasAttribute('data-chat-offline');

  const spanish = document.documentElement.lang.toLowerCase().startsWith('es');
  const say = (english, es) => (spanish ? es : english);
  const phone = /^\+\d{8,15}$/.test(panel.dataset.phone || '') ? panel.dataset.phone : '';
  const phoneLabel = panel.dataset.phoneLabel || '';
  const KEY = 'hbh-chat';
  const MAX_VIEW = 80;
  const push = (event) => { try { (window.dataLayer = window.dataLayer || []).push({ event }); } catch {} };
  const sitePath = (url) => typeof url === 'string' && url.length < 300 && /^\/(?![/\\])[^\s\\]*$/.test(url);
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

  // ---------- What is kept: this tab's conversation, in sessionStorage only ----------
  const cleanParts = (parts) => (Array.isArray(parts) ? parts : []).slice(0, 3).filter((p) => p && typeof p.text === 'string').map((p) => ({
    text: str(p.text, 4000),
    sources: (Array.isArray(p.sources) ? p.sources : []).slice(0, 3).filter((s) => s && sitePath(s.url) && typeof s.question === 'string').map((s) => ({ question: str(s.question, 300), url: s.url })),
  }));
  const cleanTurn = (t) => (t && (t.role === 'user' || t.role === 'assistant') && typeof t.text === 'string'
    ? { role: t.role, text: t.text, ids: Array.isArray(t.ids) ? t.ids.filter((id) => typeof id === 'string').slice(0, 3) : [] } : null);
  let state = { transcript: [], tag: '', view: [] };
  // A conversation kept from earlier in this tab (none in the preview with no model connected).
  if (!offline) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(KEY) || 'null');
      if (saved && Array.isArray(saved.view)) {
        state = {
          transcript: Array.isArray(saved.transcript) ? saved.transcript.map(cleanTurn).filter(Boolean) : [],
          tag: typeof saved.tag === 'string' ? saved.tag : '',
          view: saved.view.slice(-MAX_VIEW).map((v) => (v && v.who === 'you' && typeof v.text === 'string' ? { who: 'you', text: str(v.text, 600) }
            : v && v.who === 'bot' ? { who: 'bot', parts: cleanParts(v.parts), handoff: v.handoff === true } : null)).filter(Boolean),
        };
      }
    } catch {}
  }
  const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify({ ...state, view: state.view.slice(-MAX_VIEW) })); } catch {} };

  // ---------- Drawing ----------
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const link = (href, label) => { const a = el('a', '', label); a.href = href; return a; };
  // The floating window scrolls its log; on /ask the conversation is part of the page, so the page keeps the field in view.
  const scrollDown = () => {
    if (!inline) { log.scrollTop = log.scrollHeight; return; }
    try { if (typeof form.scrollIntoView === 'function') form.scrollIntoView({ block: 'nearest' }); } catch {}
  };
  function youBubble(text) {
    const div = el('div', 'chat-msg chat-you');
    div.append(el('p', '', text));
    return div;
  }
  function botBubble(parts, handoff) {
    const div = el('div', 'chat-msg chat-bot');
    for (const part of parts) {
      div.append(el('p', '', part.text));
      const named = part.sources.filter((s) => s.question);
      if (named.length) {
        const from = el('p', 'chat-from', say('From: ', 'De: '));
        named.forEach((s, i) => { if (i) from.append(', '); from.append(link(s.url, s.question)); });
        div.append(from);
      }
    }
    if (handoff) {
      const actions = el('div', 'chat-actions');
      if (phone) {
        actions.append(link(`tel:${phone}`, say(`Call ${phoneLabel}`, `Llamar al ${phoneLabel}`)));
        actions.append(link(`sms:${phone}`, say('Text Nathanael', 'Enviar un texto a Nathanael')));
      }
      const formHere = document.querySelector('#lead-form');
      actions.append(link(formHere ? '#lead-form' : (spanish ? '/es#lead-form' : '/#lead-form'), say('Send the address', 'Enviar la dirección')));
      div.append(actions);
    }
    return div;
  }
  const showStarters = () => {
    const empty = state.view.length === 0;
    if (starters) starters.hidden = !empty;
    if (clear) clear.hidden = empty;
  };
  for (const v of state.view) log.append(v.who === 'you' ? youBubble(v.text) : botBubble(v.parts, v.handoff));
  showStarters();

  // ---------- Opening and closing ----------
  let opened = false;
  function open() {
    if (!inline) {
      panel.hidden = false;
      document.body.classList.add('chat-open');
      if (launcher) launcher.setAttribute('aria-expanded', 'true');
    }
    if (!opened) { opened = true; push('assistant_open'); }
    scrollDown();
    // Offline the field is disabled and cannot take the focus; the close button can.
    if (offline) close?.focus();
    else input.focus({ preventScroll: inline });
  }
  function shut() {
    if (inline) return;
    panel.hidden = true;
    document.body.classList.remove('chat-open');
    if (launcher) { launcher.setAttribute('aria-expanded', 'false'); launcher.focus(); }
  }
  if (inline) panel.hidden = false;
  else if (launcher) launcher.hidden = false;
  launcher?.addEventListener('click', open);
  close?.addEventListener('click', shut);
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); shut(); } });
  input.addEventListener('focus', () => { if (!opened) { opened = true; push('assistant_open'); } });

  // ---------- Asking ----------
  const unavailable = () => [{ text: say(`The assistant isn’t available right now. Call or text Nathanael at ${phoneLabel}.`, `El asistente no está disponible en este momento. Llame o envíe un mensaje de texto a Nathanael al ${phoneLabel}.`), sources: [] }];
  let busy = false;
  async function ask(raw) {
    if (offline) return; // no model is connected: nothing to send it to
    const message = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (busy || message.length < 2) { input.focus(); return; }
    busy = true;
    send.disabled = true;
    push('assistant_question');
    state.view.push({ who: 'you', text: message });
    log.append(youBubble(message));
    showStarters();
    const typing = el('div', 'chat-msg chat-bot chat-typing');
    typing.append(el('span', 'sr-only', say('The assistant is writing.', 'El asistente está escribiendo.')));
    for (let i = 0; i < 3; i += 1) { const dot = el('span'); dot.setAttribute('aria-hidden', 'true'); typing.append(dot); }
    log.append(typing);
    scrollDown();
    input.value = '';
    let parts = null;
    let handoff = true;
    try {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 25000) : 0;
      const res = await fetch('/api/assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'omit',
        cache: 'no-store',
        body: JSON.stringify({ message, lang: spanish ? 'es' : 'en', transcript: state.transcript, tag: state.tag }),
        signal: controller ? controller.signal : undefined,
      });
      clearTimeout(timer);
      const data = await res.json();
      const got = cleanParts(data && data.parts);
      if (got.length) {
        parts = got;
        handoff = data.handoff === true;
        const turn = data && data.turn;
        if (turn && typeof turn.text === 'string' && typeof data.tag === 'string') {
          if (data.restarted) state.transcript = [];
          state.transcript.push({ role: 'user', text: message, ids: [] }, { role: 'assistant', text: turn.text, ids: Array.isArray(turn.ids) ? turn.ids.slice(0, 3) : [] });
          state.tag = data.tag;
        }
      }
    } catch {}
    typing.remove();
    const shown = parts || unavailable();
    state.view.push({ who: 'bot', parts: shown, handoff });
    log.append(botBubble(shown, handoff));
    push(handoff ? 'assistant_handoff' : 'assistant_answer');
    save();
    showStarters();
    scrollDown();
    send.disabled = false;
    busy = false;
    input.focus({ preventScroll: true });
  }
  form.addEventListener('submit', (e) => { e.preventDefault(); ask(input.value); });
  starters?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-chat-starter]');
    if (b) ask(b.textContent);
  });
  clear?.addEventListener('click', () => {
    state = { transcript: [], tag: '', view: [] };
    try { sessionStorage.removeItem(KEY); } catch {}
    for (const node of [...log.querySelectorAll('.chat-you, .chat-bot:not(.chat-welcome)')]) node.remove();
    showStarters();
    input.focus();
  });

})();
