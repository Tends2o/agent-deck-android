'use strict';
// Diktieren mit Claude Code – Taste, Geste, Sprechlinie und Zustände.
// Der Text entsteht in Claude Code selbst (Server: dictation*.mjs) und kommt als `dict`-Nachricht hierher.
(function (global) {
  const HOLD_MS = 280; // kürzer = Tippen (freihändig), länger = Halten (Loslassen beendet)
  const KNOB_MS = 140;
  const DISCARD_PX = 72;
  const LOCK_PX = 56;
  const QUIET_MS = 90e3; // so lange ohne neues Wort: von selbst fertig
  const LINK_WAIT_MS = 8000;

  const app = () => global.DeckApp || {};
  const motion = () => global.DeckMotion;
  const t = (key, vars) => (app().t ? app().t(key, vars) : key);
  const now = () => (global.performance?.now ? global.performance.now() : Date.now());
  const haptic = kind => {
    if (motion()) motion().haptic(kind);
    else
      try {
        global.Android?.haptic?.();
      } catch {}
  };
  const newId = () => 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

  let run = null; // laufendes Diktat
  let failed = null; // letztes Diktat, dessen Aufnahme noch umgewandelt werden kann
  let press = null; // Finger auf der Sprechtaste
  let askedFor = null; // wartet auf die Mikrofon-Berechtigung
  let queue = []; // Nachrichten, bis die Verbindung steht
  let timer = 0;
  let nativeLevelAt = 0;

  // --- Sprechlinie ---------------------------------------------------------------------------------
  // Der Rand des Eingabefelds wird zur Stimme: Die Welle entsteht an der Taste und läuft den Rand entlang.
  // Helligkeit und Farbe bleiben gleich, nur die Form bewegt sich.
  class VoiceLine {
    constructor() {
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'voice-line';
      this.canvas.setAttribute('aria-hidden', 'true');
      this.legend = document.createElement('span');
      this.legend.className = 'voice-legend';
      this.legend.setAttribute('role', 'status');
      this.hist = new Float32Array(512);
      this.reset();
    }
    reset() {
      this.hist.fill(0);
      this.head = 0;
      this.histT = 0;
      this.level = 0;
      this.goal = 0;
      this.phase = 0;
      this.open = 0;
      this.openGoal = 1;
      this.warn = 0;
      this.warnGoal = 0;
      this.busy = false;
      this.busyPos = 0;
      this.last = 0;
    }
    attach(host, source, inset) {
      if (this.host === host) {
        this.source = source || this.source;
        return;
      }
      this.detach();
      this.reset();
      this.host = host;
      this.source = source;
      this.inset = inset;
      host.classList.add('voice-host');
      host.append(this.canvas, this.legend);
      const css = getComputedStyle(host);
      this.color = css.getPropertyValue('--voice').trim() || '#E08A64';
      this.danger = css.getPropertyValue('--crimson').trim() || '#F43F5E';
      this.quiet = css.getPropertyValue('--hairline-strong').trim() || 'rgba(255,255,255,.15)';
      this.measure();
      this.loop();
    }
    measure() {
      const w = this.host?.clientWidth || 0,
        h = 34,
        dpr = Math.min(global.devicePixelRatio || 1, 3);
      this.w = w;
      this.h = h;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.canvas.style.width = w + 'px';
      this.canvas.style.height = h + 'px';
      this.ctx = this.canvas.getContext('2d');
      this.ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
      const host = this.host?.getBoundingClientRect(),
        src = this.source?.getBoundingClientRect?.();
      this.sx = host && src && src.width ? src.left + src.width / 2 - host.left : w * 0.85;
      this.legendW = this.legend.offsetWidth || 0;
    }
    label(text) {
      if (this.legend.textContent === text) return;
      this.legend.textContent = text;
      this.legendW = this.legend.offsetWidth || 0;
    }
    push(level) {
      this.goal = Math.max(0, Math.min(1, level));
    }
    finish(cb) {
      this.openGoal = 0;
      this.goal = 0;
      this.onClosed = cb;
    }
    detach() {
      if (this.frame) cancelAnimationFrame(this.frame);
      this.frame = 0;
      this.canvas.remove();
      this.legend.remove();
      this.host?.classList.remove('voice-host', 'voice-warn');
      this.host = null;
    }
    loop() {
      this.frame = requestAnimationFrame(ts => {
        if (!this.host) return;
        const dt = Math.min(0.05, this.last ? (ts - this.last) / 1000 : 0.008);
        this.last = ts;
        this.step(dt);
        this.draw();
        if (this.openGoal === 0 && this.open < 0.01) {
          const cb = this.onClosed;
          this.onClosed = null;
          this.detach();
          cb?.();
          return;
        }
        this.loop();
      });
    }
    step(dt) {
      // Schneller Anstieg, langsames Ausklingen: folgt der Stimme, ohne zu zappeln.
      const k = this.goal > this.level ? 11 : 3.4;
      this.level += (this.goal - this.level) * (1 - Math.exp(-k * dt));
      this.open += (this.openGoal - this.open) * (1 - Math.exp(-(this.openGoal ? 9 : 13) * dt));
      this.warn += (this.warnGoal - this.warn) * (1 - Math.exp(-14 * dt));
      this.phase += dt;
      this.histT += dt;
      while (this.histT >= 0.012) {
        this.histT -= 0.012;
        this.head = (this.head + 1) & 511;
        this.hist[this.head] = this.level;
      }
      if (this.busy) this.busyPos = (this.busyPos + dt / 1.7) % 1;
    }
    draw() {
      const c = this.ctx;
      if (!c || !this.w) return;
      const { w, h, sx, inset } = this,
        mid = h / 2,
        speed = 140;
      c.clearRect(0, 0, w, h);
      const from = Math.max(inset, this.legendW ? 18 + this.legendW + 8 : inset),
        to = w - inset;
      const left = sx - (sx - from) * this.open,
        right = sx + (to - sx) * this.open;
      if (right - left < 2) return;
      c.beginPath();
      for (let x = left; ; x = Math.min(x + 2.5, right)) {
        const d = Math.sqrt((x - sx) * (x - sx) + 400) - 20;
        const age = Math.min(500, d / speed / 0.012);
        const i = (this.head - (age | 0)) & 511,
          j = (i - 1) & 511,
          f = age - (age | 0);
        const lv = this.hist[i] * (1 - f) + this.hist[j] * f;
        // Zum Rand hin läuft die Welle aus und schließt bündig an die Rahmenlinie an.
        const edge = Math.min(1, (x - left) / 34) * Math.min(1, (right - x) / 26);
        const amp = 12 * (1 - Math.exp(-2.1 * lv)) * edge * Math.exp(-d / 620);
        const y =
          mid + amp * (0.74 * Math.sin(d * 0.121 - this.phase * 16.9) + 0.26 * Math.sin(d * 0.208 - this.phase * 29.1 + 1.3));
        if (x === left) c.moveTo(x, y);
        else c.lineTo(x, y);
        if (x >= right) break;
      }
      c.lineWidth = 2;
      c.lineJoin = 'round';
      c.lineCap = 'round';
      if (this.busy) {
        // Fertigschreiben: ein ruhiger Abschnitt wandert den Rand entlang.
        c.strokeStyle = this.quiet;
        c.stroke();
        const span = to - from,
          p = from - span * 0.3 + this.busyPos * span * 1.6;
        const g = c.createLinearGradient(p - span * 0.3, 0, p, 0);
        g.addColorStop(0, 'transparent');
        g.addColorStop(0.5, this.color);
        g.addColorStop(1, 'transparent');
        c.strokeStyle = g;
        c.stroke();
        return;
      }
      c.strokeStyle = this.color;
      c.stroke();
      if (this.warn > 0.01) {
        c.globalAlpha = this.warn;
        c.strokeStyle = this.danger;
        c.stroke();
        c.globalAlpha = 1;
      }
    }
  }
  let line = null;

  // --- Knopf unter dem Finger ------------------------------------------------------------------------
  const MIC =
    '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>';
  const LOCK =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
  let knob = null,
    lock = null,
    tip = null,
    knobX = null,
    knobY = null,
    knobS = null,
    knobCx = 0;

  function placeKnob() {
    if (!knob) return;
    const x = knobX.x,
      y = knobY.x,
      s = Math.max(0.001, knobS.x);
    knob.style.transform = `translate3d(${x}px,${y}px,0) scale(${s})`;
    knob.style.opacity = Math.min(1, s * 1.6);
    if (lock) {
      const near = Math.min(1, Math.max(0, -y / LOCK_PX));
      lock.style.transform = `translate3d(0,${-8 * near}px,0) scale(${Math.min(1, s) * (1 + near * 0.15)})`;
      lock.style.opacity = Math.min(1, s * 1.4) * (press && !press.discard ? 1 : 0);
    }
    const half = tip.offsetWidth / 2 + 10;
    tip.style.transform = `translate3d(${Math.max(half, Math.min(global.innerWidth - half, knobCx + x))}px,0,0) translateX(-50%)`;
    tip.style.opacity = press?.discard ? Math.min(1, s) : 0;
  }
  function showKnob(btn) {
    if (!motion()) return;
    if (!knob) {
      knob = document.createElement('div');
      knob.className = 'voice-knob';
      knob.innerHTML = MIC;
      lock = document.createElement('div');
      lock.className = 'voice-lock';
      lock.innerHTML = LOCK;
      tip = document.createElement('div');
      tip.className = 'voice-tip';
      knobX = motion().spring({ onUpdate: placeKnob });
      knobY = motion().spring({ onUpdate: placeKnob });
      knobS = motion().spring({ unit: true, preset: 'return', onUpdate: placeKnob });
    }
    const r = btn.getBoundingClientRect(),
      cx = r.left + r.width / 2,
      cy = r.top + r.height / 2;
    knob.style.left = lock.style.left = cx + 'px';
    knob.style.top = cy + 'px';
    lock.style.top = cy - 82 + 'px';
    tip.style.top = cy - 98 + 'px';
    knobCx = cx;
    tip.textContent = t('dict_release_discard');
    knob.classList.remove('is-discard');
    document.body.append(lock, tip, knob);
    knobX.set(0);
    knobY.set(0);
    knobS.set(0.55);
    placeKnob();
    knobS.to(1, { onRest: null });
  }
  function hideKnob() {
    if (!knob?.isConnected) return;
    knobX.to(0, { preset: 'settle' });
    knobY.to(0, { preset: 'settle' });
    knobS.to(0, {
      preset: 'settle',
      onRest: () => {
        knob.remove();
        lock.remove();
        tip.remove();
      }
    });
  }

  // --- Nachrichten -------------------------------------------------------------------------------------
  function send(msg) {
    if (!queue.length && app().sendWs?.(msg)) return;
    queue.push(msg);
    if (run) run.linkAt ||= now();
  }
  function flush() {
    while (queue.length && app().sendWs?.(queue[0])) queue.shift();
    if (run) run.linkAt = 0;
  }
  const micDone = id => {
    try {
      global.Android?.micDisarm?.(id);
    } catch {}
  };

  // --- Ablauf -------------------------------------------------------------------------------------------
  const cloudReady = () => app().cloudDictation?.() || false;

  /**
   * target: 'composer' – Text in das Eingabefeld des Chats · 'terminal' – in die Eingabe der Sitzung
   *         'callback' – nur zurückgeben (onPartial, onFinal, onError)
   */
  function start(opts = {}) {
    if (run) return false;
    dropFailed(true);
    const id = newId();
    const provider = cloudReady() ? 'cloud' : 'claude';
    if (provider === 'claude' && typeof global.Android?.micArm === 'function') {
      let state = 'none';
      try {
        state = String(global.Android.micArm(id));
      } catch {}
      if (state === 'ask') {
        askedFor = { ...opts, hold: false };
        return false;
      }
      if (state !== 'ok') {
        note('dict_err_mic');
        return false;
      }
    }
    run = {
      id,
      provider,
      target: opts.target || 'composer',
      sessionId: opts.sessionId || null,
      opts,
      phase: 'starting',
      text: '',
      startedAt: now(),
      wordAt: now(),
      hold: !!opts.hold,
      sendAfter: false,
      linkAt: 0
    };
    if (run.target === 'composer') app().composerDictation?.('begin', run.sessionId);
    if (provider === 'claude') {
      send({
        type: 'dict:start',
        id,
        sessionId: run.sessionId || undefined,
        target: run.target === 'terminal' ? 'terminal' : 'composer',
        handsFree: true
      });
    } else {
      try {
        global.Android.startRecording('cloud', app().cloudDictation(true) || '');
      } catch {
        return (fail('mic'), false);
      }
    }
    show();
    return true;
  }

  function finish({ sendAfter = false } = {}) {
    if (!run) return false;
    if (sendAfter) run.sendAfter = true;
    if (run.phase === 'finishing') {
      sync();
      return true;
    }
    run.phase = 'finishing';
    run.hold = false;
    run.finishAt = now();
    if (run.provider === 'claude') send({ type: 'dict:stop', id: run.id });
    else
      try {
        global.Android.stopRecording();
      } catch {}
    app().syncDock?.();
    sync();
    return true;
  }

  function cancel() {
    if (!run) return false;
    const r = run;
    if (r.provider === 'claude') {
      send({ type: 'dict:cancel', id: r.id });
      micDone(r.id);
    } else
      try {
        global.Android.cancelRecording();
      } catch {}
    if (r.target === 'composer') app().composerDictation?.('cancel', r.sessionId);
    r.opts.onCancel?.();
    end();
    return true;
  }

  function fail(code) {
    if (run?.provider === 'claude') app().sendWs?.({ type: 'dict:cancel', id: run.id });
    onMessage({ type: 'dict', id: run?.id, phase: 'error', code, text: run?.text || '' });
  }

  function end() {
    run = null;
    queue = queue.filter(m => m.type === 'dict:cancel' || m.type === 'dict:stop');
    clearInterval(timer);
    timer = 0;
    hideKnob();
    if (press) press.done = true;
    line?.finish();
    line = null;
    app().syncDock?.();
  }

  // Aufnahme eines gescheiterten Diktats: der bisherige Text bleibt stehen, bis klar ist, ob es ein zweites Mal klappt.
  function dropFailed(commit) {
    if (!failed) return;
    const f = failed;
    failed = null;
    clearTimeout(f.timer);
    if (f.target === 'composer') app().composerDictation?.(commit ? 'settle' : 'cancel', f.sessionId);
    micDone(f.id);
  }
  function retry() {
    if (!failed || run) return;
    const f = failed;
    failed = null;
    clearTimeout(f.timer);
    run = {
      ...f,
      phase: 'finishing',
      text: '',
      startedAt: now(),
      wordAt: now(),
      finishAt: now(),
      hold: false,
      linkAt: 0,
      retried: true
    };
    send({
      type: 'dict:retry',
      id: run.id,
      sessionId: run.sessionId || undefined,
      target: run.target === 'terminal' ? 'terminal' : 'composer'
    });
    send({ type: 'dict:stop', id: run.id });
    show();
  }

  function onMessage(msg) {
    if (!run || msg.id !== run.id) return;
    const r = run;
    if (msg.mode) r.mode = msg.mode;
    const text = String(msg.text || '');
    if (text !== r.text && msg.phase !== 'cancelled') {
      r.text = text || r.text;
      r.wordAt = now();
    }
    if (msg.level !== undefined && now() - nativeLevelAt > 400) line?.push(Number(msg.level) / 8);

    if (msg.phase === 'listening' || msg.phase === 'boot' || msg.phase === 'warmup' || msg.phase === 'finishing') {
      if (r.phase !== 'finishing' && msg.phase === 'listening') r.phase = 'listening';
      if (r.text) partial(r);
      sync();
      return;
    }
    if (msg.phase === 'cancelled') {
      if (r.target === 'composer') app().composerDictation?.('cancel', r.sessionId);
      end();
      return;
    }

    if (msg.phase === 'done') {
      const heard = now() - r.startedAt;
      if (r.target === 'composer') app().composerDictation?.('commit', r.sessionId, text);
      else if (r.target === 'callback') r.opts.onFinal?.(text);
      else if (text && !msg.inserted && r.mode !== 'direct') offerInsert(r, text, msg.code);
      micDone(r.id);
      end();
      if (r.sendAfter && r.target === 'composer') app().composerSubmit?.(r.sessionId);
      else if (!text && heard > 1600) note(msg.code === 'silence' || !msg.code ? 'dict_err_silence' : errKey(msg.code));
      else if (msg.degraded && text) note('dict_kept_partial');
      return;
    }

    // Fehler: Text, der schon da ist, geht nie verloren.
    if (r.target === 'callback') r.opts.onError?.(msg.code);
    if (msg.retry && !r.retried) {
      failed = { ...r, text, timer: setTimeout(() => dropFailed(true), 4 * 60e3) };
      end();
      app().toast?.(t(errKey(msg.code)), { action: t('dict_retry'), onAction: retry, sticky: true });
      return;
    }
    if (r.target === 'composer') app().composerDictation?.(text ? 'commit' : 'cancel', r.sessionId, text);
    else if (r.target === 'terminal' && text && r.mode !== 'direct') offerInsert(r, text, msg.code);
    micDone(r.id);
    end();
    if (msg.code !== 'gone' || !text) note(errKey(msg.code));
  }

  const ERR = {
    login: 'dict_err_login',
    missing: 'dict_err_missing',
    permission: 'dict_err_permission',
    mic: 'dict_err_mic',
    recorder: 'dict_err_mic',
    silenced: 'dict_err_mic',
    background: 'dict_err_background',
    network: 'dict_err_network',
    paused: 'dict_err_paused',
    silence: 'dict_err_silence',
    busy: 'dict_err_busy',
    ended: 'dict_err_ended',
    gone: 'dict_err_network',
    nomodel: 'dict_err_nomodel',
    noengine: 'dict_err_nomodel',
    memory: 'lo_e_memory_short',
    killed: 'lo_e_memory_short'
  };
  const errKey = code => ERR[code] || 'dict_err_other';
  const note = (key, vars) => app().toast?.(t(key, vars));

  // Text, der noch nicht in die Eingabe durfte (offene Frage): wartet in der Leiste dieser Sitzung.
  const waiting = new Map(); // sessionId → { text, code, state, busy }
  function offerInsert(r, text, code) {
    const old = waiting.get(r.sessionId);
    waiting.set(r.sessionId, { text: old ? old.text + ' ' + text : text, code: code || 'paste', state: '', busy: false });
    note(code === 'dialog' ? 'dict_dialog_open' : 'dict_waiting');
    app().syncDock?.();
  }
  async function useWaiting(sessionId) {
    const w = waiting.get(sessionId);
    if (!w || w.busy) return;
    w.busy = true;
    const ok = await app().insertIntoSession?.(sessionId, w.text);
    w.busy = false;
    if (ok && waiting.get(sessionId) === w) {
      waiting.delete(sessionId);
      app().syncDock?.();
    }
  }

  function partial(r) {
    if (r.target === 'composer') app().composerDictation?.('partial', r.sessionId, r.text);
    else if (r.target === 'callback') r.opts.onPartial?.(r.text);
  }

  // --- Anzeige ---------------------------------------------------------------------------------------------
  const clock = ms => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  };

  function show() {
    app().syncDock?.();
    mountLine();
    clearInterval(timer);
    timer = setInterval(watch, 250);
    sync();
  }
  function mountLine() {
    if (!run) return;
    const place = run.opts.host
      ? { host: run.opts.host, source: run.opts.source, inset: run.opts.inset ?? 20 }
      : app().voicePlace?.(run);
    if (!place?.host) return;
    if (!line) line = new VoiceLine();
    if (line.host !== place.host) line.attach(place.host, place.source, place.inset ?? 20);
  }
  function watch() {
    if (!run) return;
    const at = now();
    if (run.linkAt && at - run.linkAt > LINK_WAIT_MS) {
      queue = [];
      fail('network');
      return;
    }
    if (run.phase === 'finishing' && at - run.finishAt > 20000) {
      fail('other');
      return;
    }
    if (run.phase !== 'finishing' && at - run.wordAt > QUIET_MS) {
      finish();
      return;
    }
    sync();
  }
  function sync() {
    if (!run) return;
    mountLine();
    if (line) {
      const discard = !!press?.discard,
        holding = run.hold && press && !press.done;
      line.warnGoal = discard ? 1 : 0;
      line.busy = run.phase === 'finishing';
      if (line.busy) line.push(0);
      const time = clock(now() - run.startedAt);
      line.label(
        run.phase === 'finishing'
          ? t(run.sendAfter ? 'dict_sending' : 'dict_finishing')
          : holding && press.shown && !discard
            ? `${time}  ${t('dict_hint_slide')}`
            : now() - run.startedAt > 3500 && run.phase === 'starting'
              ? `${time}  ${t('dict_catching_up')}`
              : time
      );
    }
    app().onDictation?.(run);
  }

  // --- Geste --------------------------------------------------------------------------------------------------
  /** options(): { target, sessionId, host?, source? } oder null, wenn gerade nichts diktiert werden kann. */
  function bind(btn, options) {
    if (!btn || btn.dataset.voiceBound) return;
    btn.dataset.voiceBound = '1';
    btn.style.touchAction = 'none';
    btn.addEventListener('contextmenu', e => e.preventDefault());

    btn.addEventListener('pointerdown', e => {
      if (e.button) return;
      e.preventDefault();
      if (press && !press.done) return;
      try {
        btn.setPointerCapture(e.pointerId);
      } catch {}
      motion()?.claim(e.pointerId, btn);
      if (run) {
        press = { id: e.pointerId, done: true };
        haptic('click');
        finish();
        return;
      }
      const opts = options();
      if (!opts) return;
      haptic('click');
      const p = (press = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        at: now(),
        btn,
        sendRect: opts.sendButton?.getBoundingClientRect?.()
      });
      if (!start({ ...opts, source: opts.source || btn, hold: true })) {
        p.done = true;
        return;
      }
      p.knobTimer = setTimeout(() => {
        if (press === p && !p.done && run) {
          p.shown = true;
          showKnob(btn);
          sync();
        }
      }, KNOB_MS);
    });

    btn.addEventListener('pointermove', e => {
      const p = press;
      if (!p || p.done || e.pointerId !== p.id || !run) return;
      const dx = e.clientX - p.x,
        dy = e.clientY - p.y;
      if (!p.shown && Math.hypot(dx, dy) > 12) {
        clearTimeout(p.knobTimer);
        p.shown = true;
        showKnob(btn);
      }
      if (!p.shown || !motion()) return;
      const M = motion();
      const horizontal = Math.abs(dx) >= Math.abs(dy);
      const x = horizontal && dx < 0 ? (dx < -DISCARD_PX ? -DISCARD_PX + M.rubber(dx + DISCARD_PX, 70) : dx) : M.rubber(dx, 26);
      const y = !horizontal && dy < 0 ? Math.max(dy, -LOCK_PX - 14) : M.rubber(dy, 18);
      knobX.to(x, { preset: 'follow' });
      knobY.to(y, { preset: 'follow' });
      const discard = horizontal && dx <= -DISCARD_PX;
      if (discard !== !!p.discard) {
        p.discard = discard;
        haptic(discard ? 'arm' : 'disarm');
        knob?.classList.toggle('is-discard', discard);
        sync();
      }
      const over = overSend(p, e);
      if (over !== !!p.over) {
        p.over = over;
        if (over) haptic('arm');
        app().hoverSend?.(over);
      }
      if (!horizontal && dy <= -LOCK_PX && !p.discard) {
        haptic('confirm');
        letGo(p);
        run.hold = false;
        hideKnob();
        app().syncDock?.();
        sync();
      }
    });

    const overSend = (p, e) => {
      const r = p.sendRect;
      return (
        !!r &&
        r.width > 0 &&
        e.clientX > r.left - 4 &&
        e.clientX < r.right + 14 &&
        e.clientY > r.top - 22 &&
        e.clientY < r.bottom + 22
      );
    };
    const letGo = p => {
      p.done = true;
      clearTimeout(p.knobTimer);
      if (p.over) app().hoverSend?.(false);
    };

    const up = (e, cancelled) => {
      motion()?.release(e.pointerId, btn);
      const p = press;
      if (!p || e.pointerId !== p.id) return;
      press = null;
      if (p.done) return;
      const held = now() - p.at >= HOLD_MS,
        over = !cancelled && overSend(p, e);
      letGo(p);
      hideKnob();
      if (!run) return;
      if (!cancelled && p.discard) {
        haptic('reject');
        cancel();
        return;
      }
      if (over && held) {
        haptic('click');
        finish({ sendAfter: true });
        return;
      }
      if (!cancelled && held) {
        haptic('click');
        finish();
        return;
      }
      run.hold = false; // kurz getippt oder von Android unterbrochen: freihändig weiter
      app().syncDock?.();
      sync();
    };
    btn.addEventListener('pointerup', e => up(e, false));
    btn.addEventListener('pointercancel', e => up(e, true));
    // Tastatur und Bildschirmleser lösen nur `click` aus.
    btn.addEventListener('click', e => {
      e.preventDefault();
      if (e.detail !== 0) return;
      if (run) finish();
      else {
        const opts = options();
        if (opts) start({ ...opts, source: opts.source || btn });
      }
    });
  }

  // --- Brücke zur App ---------------------------------------------------------------------------------------
  global.deckMic = level => {
    nativeLevelAt = now();
    if (run?.phase !== 'finishing') line?.push(Number(level) || 0);
  };
  global.deckMicPermission = granted => {
    const opts = askedFor;
    askedFor = null;
    if (app().onMicPermission?.(granted)) return;
    if (!granted) {
      note('dict_err_permission');
      return;
    }
    if (opts && !run) start(opts);
  };
  global.deckAppHidden = () => {
    if (run && run.phase !== 'finishing') finish();
  };
  // Eigener Cloud-Anbieter: gleiche Zustände, nur kommt der Text aus der App.
  global.deckVoice = (state, value) => {
    if (state === 'level') {
      global.deckMic(Math.min(1, Number(value) / 12));
      return;
    }
    if (!run || run.provider !== 'cloud') {
      if (state === 'error' && value) app().toast?.(String(value));
      return;
    }
    if (state === 'recording') {
      run.phase = 'listening';
      sync();
      return;
    }
    if (state === 'transcribing') {
      run.phase = 'finishing';
      run.finishAt = now() + 60e3;
      sync();
      return;
    }
    if (state === 'text') {
      const r = run;
      if (r.target === 'terminal') {
        const text = String(value || '').trim();
        if (text)
          app()
            .insertIntoSession?.(r.sessionId, text)
            .then(ok => {
              if (!ok) offerInsert(r, text, 'dialog');
            });
        onMessage({ id: r.id, phase: 'done', text, inserted: true });
      } else onMessage({ id: r.id, phase: 'done', text: String(value || '').trim() });
      return;
    }
    if (state === 'error') {
      const r = run;
      if (r.target === 'composer') app().composerDictation?.('cancel', r.sessionId);
      end();
      if (value) app().toast?.(String(value));
      return;
    }
    if (state === 'idle' && run) {
      if (run.target === 'composer') app().composerDictation?.('cancel', run.sessionId);
      end();
    }
  };

  global.DeckVoice = {
    Line: VoiceLine,
    bind,
    start,
    finish,
    cancel,
    onMessage,
    retry,
    onSocketReady() {
      if (run?.lost) {
        run.lost = false;
        app().sendWs?.({ type: 'dict:resume', id: run.id });
        if (run.phase === 'finishing') app().sendWs?.({ type: 'dict:stop', id: run.id });
      }
      flush();
    },
    // Der Server beendet das Diktat, wenn die Verbindung abreißt, und hebt den Text auf.
    onSocketClosed() {
      if (run && !queue.some(m => m.type === 'dict:start' || m.type === 'dict:retry')) {
        run.lost = true;
        run.linkAt ||= now();
      }
    },
    get active() {
      return !!run;
    },
    get run() {
      return run;
    },
    get holding() {
      return !!(run?.hold && press && !press.done);
    },
    isFor(target, sessionId) {
      return !!run && run.target === target && (!sessionId || run.sessionId === sessionId);
    },
    waitingFor: sessionId => waiting.get(sessionId) || null,
    useWaiting,
    dropWaiting(sessionId) {
      waiting.delete(sessionId);
      app().syncDock?.();
    },
    remeasure() {
      if (line) line.measure();
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
