'use strict';
// Gespräch mit einem Modell auf diesem Handy. Der Server hört zu, denkt und spricht (local/talk.mjs);
// hier entstehen Bild und Ton.
(function (global) {
  const app = () => global.DeckApp,
    M = global.DeckMotion,
    t = (k, v) => app().t(k, v);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  let root,
    ui,
    line = null,
    run = null,
    ctx = null,
    meter = null,
    lock = null,
    frame = 0;

  function build() {
    root = el('section', 'lt');
    root.hidden = true;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', t('lt_title'));
    const head = el('header', 'lo-head'),
      words = el('div', 'lo-name'),
      back = el('button', 'lo-ic');
    back.type = 'button';
    back.setAttribute('aria-label', t('lo_back'));
    back.innerHTML =
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';
    back.onclick = close;
    ui = {
      words: el('div', 'lt-words'),
      line: el('div', 'lt-line'),
      state: el('p', 'lt-state'),
      main: el('button', 'btn accent'),
      end: el('button', 'btn')
    };
    ui.state.setAttribute('role', 'status');
    ui.main.type = ui.end.type = 'button';
    ui.end.textContent = t('lt_end');
    ui.end.onclick = close;
    ui.main.onclick = press;
    words.append(el('h2', '', t('lt_title')), el('p', '', t('lt_private')));
    head.append(back, words);
    const foot = el('div', 'lt-foot');
    foot.append(ui.end, ui.main);
    root.append(head, ui.words, ui.line, ui.state, foot);
    document.body.append(root);
  }

  /* ---------- Ton ---------- */
  function sound() {
    if (ctx) return ctx;
    ctx = new (global.AudioContext || global.webkitAudioContext)();
    meter = ctx.createAnalyser();
    meter.fftSize = 512;
    meter.connect(ctx.destination);
    return ctx;
  }
  async function play(r, m) {
    const bytes = Uint8Array.from(atob(m.wav), c => c.charCodeAt(0));
    r.chain = r.chain
      .then(async () => {
        if (r !== run || r.cut > m.turn) return;
        const buffer = await sound().decodeAudioData(bytes.buffer),
          src = ctx.createBufferSource();
        if (r !== run || r.cut > m.turn) return;
        src.buffer = buffer;
        src.connect(meter);
        r.playing.add(src);
        const at = Math.max(ctx.currentTime + 0.02, r.until || 0);
        r.until = at + buffer.duration + 0.09;
        src.start(at);
        src.onended = () => {
          r.playing.delete(src);
          if (r === run && r.cut <= m.turn) app().sendWs({ type: 'talk:played', id: r.id, n: m.n });
        };
        const wait = Math.max(0, (at - ctx.currentTime) * 1000);
        setTimeout(() => {
          if (r === run && r.cut <= m.turn) say(r, m.text);
        }, wait);
      })
      .catch(() => {
        app().sendWs({ type: 'talk:played', id: r.id, n: m.n });
      });
  }
  function hush(r) {
    r.cut = r.turn + 1;
    for (const s of r.playing) {
      s.onended = null;
      try {
        s.stop();
      } catch {}
    }
    r.playing.clear();
    r.until = 0;
  }

  /* ---------- Bild ---------- */
  const down = () => {
    ui.words.scrollTop = ui.words.scrollHeight;
  };
  function heard(r, text) {
    if (!text) return;
    if (!r.me) {
      r.me = el('p', 'lt-me');
      ui.words.append(r.me);
      while (ui.words.childElementCount > 40) ui.words.firstChild.remove();
    }
    if (r.me.textContent !== text) {
      r.me.textContent = text;
      down();
    }
  }
  function say(r, text) {
    if (!r.it) {
      r.it = el('p', 'lt-it');
      ui.words.append(r.it);
    }
    r.it.textContent += (r.it.textContent ? ' ' : '') + text;
    down();
  }
  function state(text, bad = false) {
    ui.state.textContent = text;
    ui.state.classList.toggle('is-bad', bad);
  }
  function buttons(key, on = true) {
    ui.main.textContent = key ? t(key) : '';
    ui.main.hidden = !key;
    ui.main.disabled = !on;
  }
  // Beim Sprechen folgt die Linie der Stimme des Handys, beim Zuhören der eigenen.
  function follow() {
    frame = requestAnimationFrame(follow);
    if (!run || run.phase !== 'speaking' || !line) return;
    const b = new Uint8Array(meter.fftSize);
    meter.getByteTimeDomainData(b);
    let e = 0;
    for (const x of b) e += ((x - 128) / 128) ** 2;
    line.push(Math.min(1, Math.sqrt(e / b.length) * 4));
  }

  const ERR = {
    permission: 'dict_err_permission',
    mic: 'dict_err_mic',
    memory: 'lo_e_memory_short',
    killed: 'lo_e_memory_short',
    nomodel: 'lt_need',
    noengine: 'lt_need'
  };
  function onMessage(m) {
    const r = run;
    if (!r || m.id !== r.id) return;
    if (m.type === 'talk:level') {
      if (r.phase === 'listening') line?.push(m.level);
      return;
    }
    if (m.type === 'talk:audio') {
      play(r, { ...m, turn: r.turn });
      return;
    }
    const before = r.phase;
    r.phase = m.phase;
    if (line) line.busy = m.phase === 'loading' || m.phase === 'thinking';
    if (m.phase === 'loading') {
      state(t('lt_loading'));
      buttons(null);
    }
    if (m.phase === 'listening') {
      if (before !== 'listening') {
        r.me = null;
        r.it = null;
        r.turn++;
        if (before !== 'loading') M.haptic('tick');
      }
      heard(r, m.said);
      state(t(m.said ? 'lt_hearing' : 'lt_listening'));
      buttons('lt_answer', !!m.said);
    }
    if (m.phase === 'thinking') {
      heard(r, m.said);
      state(t('lt_thinking'));
      buttons('lt_cut');
    }
    if (m.phase === 'speaking') {
      state(t('lt_speaking'));
      buttons('lt_cut');
    }
    if (m.phase === 'ended') {
      stop();
      state(t(m.code === 'idle' ? 'lt_idle' : 'lt_over'));
      buttons('lt_again');
    }
    if (m.phase === 'error') {
      stop();
      state(t(ERR[m.code] || 'lo_e_other'), true);
      r.fix =
        m.code === 'permission'
          ? () => {
              try {
                global.Android?.micPermission?.();
              } catch {}
              begin();
            }
          : m.code === 'nomodel' || m.code === 'noengine'
            ? () => {
                const need = m.need?.[0];
                close();
                app().openLocal({ task: need });
              }
            : begin;
      buttons(m.code === 'nomodel' || m.code === 'noengine' ? 'lt_models' : 'lt_again');
    }
  }
  function press() {
    M.haptic('click');
    const r = run;
    if (!r || r.over) {
      (r?.fix || begin)();
      return;
    }
    if (r.phase === 'speaking' || r.phase === 'thinking') hush(r);
    app().sendWs({ type: 'talk:tap', id: r.id });
  }
  function stop() {
    if (!run) return;
    run.over = true;
    hush(run);
    cancelAnimationFrame(frame);
    line?.finish(() => {});
    line = null;
    lock?.release?.().catch?.(() => {});
    lock = null;
  }
  function begin() {
    if (global.DeckVoice?.run) global.DeckVoice.cancel();
    const r = (run = {
      id: 't' + Date.now().toString(36),
      phase: 'loading',
      turn: 0,
      cut: 0,
      chain: Promise.resolve(),
      playing: new Set(),
      until: 0,
      me: null,
      it: null
    });
    sound().resume?.();
    line?.detach();
    line = new global.DeckVoice.Line();
    line.attach(ui.line, ui.line, 0);
    line.busy = true;
    cancelAnimationFrame(frame);
    follow();
    state(t('lt_loading'));
    buttons(null);
    if (!app().sendWs({ type: 'talk:start', id: r.id, lang: app().talkLang?.() || 'auto' })) {
      stop();
      state(t('dict_err_network'), true);
      r.fix = begin;
      buttons('lt_again');
      return;
    }
    navigator.wakeLock?.request?.('screen').then(
      l => {
        if (run === r && !r.over) lock = l;
        else l.release();
      },
      () => {}
    );
  }
  function open() {
    if (!root) build();
    if (!root.hidden) return;
    root.hidden = false;
    ui.words.replaceChildren();
    document.body.classList.add('talk-open');
    app().onBrain?.(true);
    begin();
  }
  function close() {
    if (!root || root.hidden) return false;
    if (run && !run.over) {
      app().sendWs({ type: 'talk:stop', id: run.id });
      stop();
    }
    run = null;
    root.hidden = true;
    ctx?.suspend?.();
    document.body.classList.remove('talk-open');
    app().onBrain?.(false);
    return true;
  }
  function onSocketClosed() {
    if (run && !run.over) {
      stop();
      state(t('dict_err_network'), true);
      run.fix = begin;
      buttons('lt_again');
    }
  }
  global.DeckTalk = {
    open,
    close,
    back: close,
    onMessage,
    onSocketClosed,
    get isOpen() {
      return !!root && !root.hidden;
    }
  };
})(window);
