'use strict';
// Bewegungskern: Federn, Wischerkennung, Vibration. Eine gemeinsame Uhr, die stehen bleibt, sobald nichts läuft.
(function (global) {
  const PRESETS = {
    follow: { w: 38, z: 1 }, // holt den Finger ein
    settle: { w: 22, z: 1 }, // Ansichten, Blätter, Seitenleiste
    soft: { w: 13, z: 1 }, // Kamera, Kacheln
    return: { w: 26, z: 0.82 } // Karte federt zurück, minimal darüber hinaus
  };
  const prefs = { speed: 1, depth: 0.6, calm: false, haptics: 'full' };

  const nowMs = () => (global.performance?.now ? global.performance.now() : Date.now());
  const raf = cb => (global.requestAnimationFrame ? global.requestAnimationFrame(cb) : setTimeout(() => cb(nowMs()), 8));
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  const systemCalm = (() => {
    try {
      return global.matchMedia?.('(prefers-reduced-motion: reduce)') || null;
    } catch {
      return null;
    }
  })();
  const calm = () => prefs.calm || !!systemCalm?.matches;

  // --- Uhr ---------------------------------------------------------------------------------------
  const active = new Set();
  let ticking = false,
    last = 0;

  function tick(ts) {
    const dt = clamp(last ? ts - last : 8, 1, 64) / 1000;
    last = ts;
    for (const s of [...active]) s._step(dt);
    if (active.size) raf(tick);
    else {
      ticking = false;
      last = 0;
    }
  }
  function wake(s) {
    active.add(s);
    if (!ticking) {
      ticking = true;
      last = 0;
      raf(tick);
    }
  }

  // --- Feder: geschlossene Lösung, deshalb bei 60 und 120 Hz derselbe Weg ---------------------------
  function advance(x, v, to, w, z, dt) {
    const d = x - to;
    if (z >= 1) {
      const c = (v + w * d) * dt,
        e = Math.exp(-w * dt);
      return [to + (d + c) * e, (v - w * c) * e];
    }
    const wd = w * Math.sqrt(1 - z * z),
      e = Math.exp(-z * w * dt),
      cos = Math.cos(wd * dt),
      sin = Math.sin(wd * dt);
    return [to + e * (d * cos + ((v + z * w * d) / wd) * sin), e * (v * cos - ((z * w * v + w * w * d) / wd) * sin)];
  }

  class Spring {
    constructor({ x = 0, preset = 'settle', onUpdate, onRest, eps = 0.4, unit = false } = {}) {
      this.x = x;
      this.v = 0;
      this.target = x;
      this.preset = preset;
      this.onUpdate = onUpdate;
      this.onRest = onRest;
      this.eps = unit ? eps / 200 : eps; // unit: Werte um 0…1 statt Pixel
    }
    get moving() {
      return active.has(this);
    }
    to(target, { velocity, preset, onRest } = {}) {
      this.target = target;
      if (preset) this.preset = preset;
      if (onRest !== undefined) this.onRest = onRest;
      if (velocity !== undefined) this.v = velocity; // Einheiten pro Sekunde
      if (calm()) {
        active.delete(this);
        this.x = target;
        this.v = 0;
        this.onUpdate?.(target, 0);
        const rest = this.onRest;
        if (rest)
          queueMicrotask(() => {
            if (!this.moving && this.x === target) rest(target);
          });
        return this;
      }
      if (this.x === target && Math.abs(this.v) < this.eps * 20) {
        this.v = 0;
        const rest = this.onRest;
        if (rest)
          queueMicrotask(() => {
            if (!this.moving && this.x === target) rest(target);
          });
        return this;
      }
      wake(this);
      return this;
    }
    set(x) {
      active.delete(this);
      this.x = x;
      this.v = 0;
      this.target = x;
      this.onUpdate?.(x, 0);
      return this;
    }
    grab() {
      active.delete(this);
      this.v = 0;
      this.target = this.x;
      return this.x;
    }
    stop() {
      active.delete(this);
    }
    _step(dt) {
      const p = PRESETS[this.preset] || PRESETS.settle;
      const w = p.w * clamp(prefs.speed, 0.4, 2);
      [this.x, this.v] = advance(this.x, this.v, this.target, w, p.z, dt);
      if (Math.abs(this.x - this.target) < this.eps && Math.abs(this.v) < this.eps * 20) {
        this.x = this.target;
        this.v = 0;
        active.delete(this);
        this.onUpdate?.(this.x, 0);
        this.onRest?.(this.x);
      } else this.onUpdate?.(this.x, this.v);
    }
  }

  // --- Hilfen ------------------------------------------------------------------------------------
  // Wohin eine losgelassene Bewegung weiterlaufen würde (v in Einheiten pro Sekunde).
  const project = (x, v, ms = 180) => x + (v * ms) / 1000;
  // Gummiband jenseits einer Grenze: steigt immer langsamer, erreicht size nie.
  const rubber = (d, size) => Math.sign(d) * (1 - 1 / ((Math.abs(d) * 0.55) / size + 1)) * size;

  class Tracker {
    constructor() {
      this.s = [];
    }
    add(t, x, y) {
      this.s.push([t, x, y]);
      while (this.s.length > 2 && t - this.s[0][0] > 120) this.s.shift();
    }
    // Kleinste Quadrate über die letzten 80 ms; steht der Finger seit 50 ms, ist es kein Schwung.
    velocity(t = nowMs()) {
      const s = this.s,
        end = s[s.length - 1];
      if (!end || t - end[0] > 50) return { x: 0, y: 0 };
      const pts = s.filter(p => end[0] - p[0] <= 80);
      if (pts.length < 2) return { x: 0, y: 0 };
      let mt = 0,
        mx = 0,
        my = 0;
      for (const p of pts) {
        mt += p[0];
        mx += p[1];
        my += p[2];
      }
      mt /= pts.length;
      mx /= pts.length;
      my /= pts.length;
      let tt = 0,
        tx = 0,
        ty = 0;
      for (const p of pts) {
        const d = p[0] - mt;
        tt += d * d;
        tx += d * (p[1] - mx);
        ty += d * (p[2] - my);
      }
      return tt > 0 ? { x: (tx / tt) * 1000, y: (ty / tt) * 1000 } : { x: 0, y: 0 };
    }
  }

  // --- Wischen: höchstens ein Besitzer je Finger -----------------------------------------------------
  const owners = new Map(); // pointerId → Erkenner
  let swallowUntil = 0;
  if (global.addEventListener) {
    global.addEventListener(
      'click',
      e => {
        if (nowMs() < swallowUntil) {
          swallowUntil = 0;
          e.preventDefault();
          e.stopPropagation();
        }
      },
      true
    );
  }
  const swallowClick = (ms = 350) => {
    swallowUntil = nowMs() + ms;
  };

  const stamp = e => e.timeStamp || nowMs();

  function pan(el, opts) {
    const o = { axis: 'x', slop: 10, ratio: 1.3, ...opts };
    let g = null;
    const self = {
      get active() {
        return !!g?.won;
      },
      cancel: () => end(null, true),
      destroy
    };
    const opt = (k, e) => (typeof o[k] === 'function' ? o[k](e) : o[k]);

    function down(e) {
      if (g) {
        if (!g.won) g = null;
        return;
      } // zweiter Finger: keine Wischgeste
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (owners.has(e.pointerId)) return;
      if (o.canStart && o.canStart(e) === false) return;
      const catching = !!o.isMoving?.();
      g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, won: false, tracker: new Tracker(), target: e.target };
      g.tracker.add(stamp(e), e.clientX, e.clientY);
      if (catching) win(e, 0, 0);
    }
    function win(e, dx, dy) {
      const holder = owners.get(e.pointerId);
      if (holder && holder !== self) {
        g = null;
        return false;
      }
      owners.set(e.pointerId, self);
      g.won = true;
      // Ab hier zählt die Strecke seit der Schwelle, sonst springt das Element um die Schwelle.
      g.ox = g.x0 + (o.axis !== 'y' ? Math.sign(dx) * Math.min(Math.abs(dx), opt('slop', e)) : dx);
      g.oy = g.y0 + (o.axis !== 'x' ? Math.sign(dy) * Math.min(Math.abs(dy), opt('slop', e)) : dy);
      try {
        el.setPointerCapture(e.pointerId);
      } catch {}
      o.onStart?.({ x: e.clientX, y: e.clientY, dx, dy, event: e, target: g.target });
      return true;
    }
    function move(e) {
      if (!g || e.pointerId !== g.id) return;
      const dx = e.clientX - g.x0,
        dy = e.clientY - g.y0;
      // Alle Zwischenpunkte mit ihrer echten Zeit: Ein Ruckler im Hauptfaden darf keinen Schwung verschlucken.
      const all = e.getCoalescedEvents?.() || [];
      for (const c of all.length ? all : [e]) g.tracker.add(stamp(c), c.clientX, c.clientY);
      if (!g.won) {
        const holder = owners.get(e.pointerId);
        if (holder && holder !== self) {
          g = null;
          o.onLost?.();
          return;
        }
        const along = o.axis === 'y' ? Math.abs(dy) : o.axis === 'x' ? Math.abs(dx) : Math.hypot(dx, dy);
        const across = o.axis === 'y' ? Math.abs(dx) : o.axis === 'x' ? Math.abs(dy) : 0;
        const slop = opt('slop', e),
          ratio = opt('ratio', e);
        if (across > slop && across * ratio > along) {
          g = null;
          return;
        }
        if (along < slop || (o.axis !== 'both' && along < across * ratio)) return;
        if (o.shouldWin && o.shouldWin({ dx, dy, event: e, target: g.target }) === false) {
          g = null;
          return;
        }
        if (!win(e, dx, dy)) return;
      }
      if (e.cancelable) e.preventDefault();
      o.onMove?.({ dx: e.clientX - g.ox, dy: e.clientY - g.oy, x: e.clientX, y: e.clientY, event: e });
    }
    function end(e, cancelled) {
      if (!g || (e && e.pointerId !== g.id)) return;
      const cur = g;
      g = null;
      if (owners.get(cur.id) === self) owners.delete(cur.id);
      if (!cur.won) return;
      const v = cancelled ? { x: 0, y: 0 } : cur.tracker.velocity(stamp(e));
      const at = e || { clientX: cur.ox, clientY: cur.oy };
      const info = { dx: at.clientX - cur.ox, dy: at.clientY - cur.oy, vx: v.x, vy: v.y };
      if (cancelled) (o.onCancel || o.onEnd)?.({ ...info, vx: 0, vy: 0, cancelled: true });
      else {
        swallowClick();
        o.onEnd?.(info);
      }
    }
    const up = e => end(e, false),
      cancel = e => end(e, true);
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', cancel);
    function destroy() {
      end(null, true);
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', cancel);
    }
    return self;
  }
  // Andere Gesten (z. B. die Sprechtaste) können einen Finger für sich beanspruchen.
  const claim = (pointerId, owner) => {
    if (!owners.has(pointerId)) owners.set(pointerId, owner);
    return owners.get(pointerId) === owner;
  };
  const release = (pointerId, owner) => {
    if (owners.get(pointerId) === owner) owners.delete(pointerId);
  };

  // --- Vibration ------------------------------------------------------------------------------------
  let lastTick = 0;
  function haptic(kind = 'click') {
    if (prefs.haptics === 'off') return;
    if (kind === 'tick') {
      if (prefs.haptics === 'light') return;
      const t = nowMs();
      if (t - lastTick < 45) return;
      lastTick = t;
    }
    const a = global.Android;
    if (!a) return;
    try {
      if (typeof a.hapticKind === 'function') a.hapticKind(kind);
      else if (kind !== 'tick') a.haptic?.();
    } catch {}
  }

  global.DeckMotion = {
    PRESETS,
    spring: opts => new Spring(opts),
    pan,
    claim,
    release,
    swallowClick,
    haptic,
    project,
    rubber,
    clamp,
    calm,
    Tracker,
    advance,
    get prefs() {
      return { ...prefs };
    },
    get depth() {
      return calm() ? 0 : prefs.depth;
    },
    get busy() {
      return active.size > 0;
    },
    configure(next = {}) {
      if (Number.isFinite(next.speed)) prefs.speed = clamp(next.speed, 0.4, 2);
      if (Number.isFinite(next.depth)) prefs.depth = clamp(next.depth, 0, 1);
      if (typeof next.calm === 'boolean') prefs.calm = next.calm;
      if (['off', 'light', 'full'].includes(next.haptics)) prefs.haptics = next.haptics;
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
