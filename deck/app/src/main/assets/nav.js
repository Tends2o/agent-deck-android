'use strict';
// Alles folgt dem Finger: Ansichten, Sitzungsliste, Sitzungswechsel im Kopf, Karten, Meldungen.
// Jede Fläche hängt an einer Feder. Sie lässt sich mitten im Lauf greifen und umkehren; erst die Ruhelage ändert den Zustand der App.
(function (global) {
  const M = global.DeckMotion,
    $ = s => document.querySelector(s);
  const EDGE = 24; // der Rand gehört der Zurück-Geste von Android
  const FLICK = 500; // px/s
  let app = null;

  const phone = () => global.innerWidth <= 700;
  const shift = (el, x) => {
    el.style.transform = `translate3d(${x.toFixed(2)}px,0,0)`;
  };
  const selecting = () => {
    const s = global.getSelection?.();
    return !!s && !s.isCollapsed;
  };
  const free = e =>
    app.gestures() && e.isPrimary !== false && e.clientX >= EDGE && e.clientX <= global.innerWidth - EDGE && !selecting();
  /** Lässt sich unter dem Finger selbst etwas seitlich schieben, gehört die Bewegung dorthin. */
  function sideways(node, root) {
    for (; node && node !== root; node = node.parentElement) {
      if (node.matches?.('textarea,input,select,#session-strip,#diff,.dterm-rail,[data-no-pan]')) return true;
      if (node.scrollWidth > node.clientWidth + 8 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return true;
    }
    return false;
  }
  /** Weiter als die Hälfte (mit Schwung gerechnet) oder kurz und schnell geschnippt. */
  const passes = (x, v, size, part = 0.5) => {
    const p = M.project(x, v);
    return (
      (Math.sign(p) === Math.sign(x) && Math.abs(p) > size * part) ||
      (Math.abs(v) > FLICK && Math.abs(x) > 32 && Math.sign(v) === Math.sign(x))
    );
  };

  // --- Ansichten ------------------------------------------------------------------------------------
  const pager = (() => {
    let host,
      tabs,
      ink,
      W = 1,
      from = '',
      goal = '',
      dir = 0,
      base = 0,
      downAt = 0,
      seen = '',
      spots = null;
    const sec = v => $('#' + v + '-view');
    const beside = d => {
      const l = app.views(),
        i = l.indexOf(from);
      return (i >= 0 && l[i + d]) || '';
    };
    const spring = M.spring({ preset: 'settle', onUpdate: place, onRest: rest });

    function begin() {
      if (from) return;
      from = app.view();
      W = host.clientWidth || 1;
      host.classList.add('is-paging');
      tabs.classList.add('is-paging');
      spots = Object.fromEntries(
        [...tabs.querySelectorAll('button')].map(b => [b.dataset.view, [b.offsetLeft + 10, b.offsetWidth - 20]])
      );
      app.layout();
    }
    function reveal(v) {
      if (seen === v) return;
      if (seen) {
        sec(seen).hidden = true;
        sec(seen).style.transform = '';
      }
      seen = v;
      if (v) sec(v).hidden = false;
    }
    function place(raw) {
      if (!from) return;
      const x = M.clamp(raw, -W, W),
        d = dir || (x < 0 ? 1 : x > 0 ? -1 : 0),
        v = goal || (d ? beside(d) : '');
      shift(sec(from), x);
      reveal(v);
      if (v) shift(sec(v), x + d * W);
      const a = spots[from],
        b = spots[v] || a,
        p = v ? Math.abs(x) / W : 0;
      if (a)
        ink.style.transform = `translate3d(${(a[0] + (b[0] - a[0]) * p).toFixed(2)}px,0,0) scaleX(${((a[1] + (b[1] - a[1]) * p) / 100).toFixed(4)})`;
    }
    function clean() {
      if (!from) return;
      sec(from).style.transform = '';
      reveal('');
      host.classList.remove('is-paging');
      tabs.classList.remove('is-paging');
      from = goal = '';
      dir = 0;
    }
    function commit() {
      const v = goal;
      clean();
      app.setView(v);
    }
    function rest(x) {
      if (goal && Math.abs(x) >= W - 1) commit();
      else {
        clean();
        app.markTab(app.view());
        app.layout();
      }
    }
    function finish() {
      if (!from) return;
      spring.stop();
      if (goal) commit();
      else {
        clean();
        app.layout();
      }
    }

    /** Antippen eines Reiters nimmt denselben Weg wie der Finger. */
    function to(v) {
      if (v === (goal || app.view())) return;
      finish();
      const l = app.views(),
        a = l.indexOf(app.view()),
        b = l.indexOf(v);
      if (M.calm() || a < 0 || b < 0 || !host.clientWidth || app.focus()) {
        app.setView(v);
        return;
      }
      begin();
      goal = v;
      dir = Math.sign(b - a);
      app.markTab(v);
      spring.set(0);
      spring.to(-dir * W, { velocity: 0 });
    }

    function init() {
      host = $('#view-content');
      tabs = $('#view-tabs');
      ink = document.createElement('i');
      ink.className = 'tab-ink';
      tabs.append(ink);
      const inTerminal = () => app.view() === 'terminal';
      M.pan(host, {
        axis: 'x',
        slop: () => (inTerminal() ? 14 : 10),
        ratio: () => (inTerminal() ? 1.8 : 1.4),
        canStart: e => {
          downAt = performance.now();
          return free(e) && !!app.current() && !app.focus() && !sideways(e.target, host);
        },
        shouldWin: () => !selecting() && !(inTerminal() && performance.now() - downAt > 450), // lange gehalten: Text markieren
        isMoving: () => spring.moving,
        onStart: () => {
          app.dropTouch();
          base = spring.moving ? spring.grab() : 0;
          if (goal && Math.abs(base) > W / 2) {
            base += dir * W;
            commit();
          }
          goal = '';
          dir = 0;
          begin();
          spring.set(base); // die Ansicht darf beim Greifen nicht springen
        },
        onMove: ({ dx }) => {
          let x = base + dx;
          const open = beside(x < 0 ? 1 : -1);
          if (x > 0 && !open && phone()) {
            if (spring.x) spring.set(0);
            drawer.drag(x);
            return;
          }
          if (drawer.dragging) drawer.drag(0);
          if (!open) x = M.rubber(x, W * 0.45);
          spring.set(M.clamp(x, -W, W));
        },
        onEnd: ({ vx, cancelled }) => {
          if (drawer.dragging) {
            drawer.release(cancelled ? 0 : vx);
            spring.set(0);
            rest(0);
            return;
          }
          const x = spring.x,
            d = x < 0 ? 1 : -1,
            v = x ? beside(d) : '';
          if (!cancelled && v && passes(x, vx, W)) {
            goal = v;
            dir = d;
            M.haptic('click');
            app.markTab(v);
            spring.to(-d * W, { velocity: vx });
          } else spring.to(0, { velocity: cancelled ? 0 : vx });
        }
      });
    }
    return {
      init,
      to,
      finish,
      get busy() {
        return !!from;
      }
    };
  })();

  // --- Sitzungsliste: liegt links unter der Sitzung -------------------------------------------------
  const drawer = (() => {
    let ws,
      side,
      layout,
      W = 1,
      on = false,
      dragging = false;
    const spring = M.spring({ preset: 'settle', onUpdate: place, onRest: rest });
    const isOpen = () => document.body.classList.contains('deck-list');

    function begin(x) {
      if (on) return;
      on = true;
      W = layout.clientWidth || 1;
      document.body.classList.add('list-peek');
      app.renderList();
      app.layout();
      spring.set(x);
    }
    function place(raw) {
      const x = M.clamp(raw, 0, W);
      shift(ws, x);
      shift(side, (x - W) * 0.45 * M.depth);
    }
    function rest(x) {
      if (!on) return;
      on = false;
      const open = x > W / 2;
      if (open !== isOpen()) app.setList(open);
      document.body.classList.remove('list-peek');
      ws.style.transform = side.style.transform = '';
      app.layout();
    }
    function go(open, v = 0) {
      dragging = false;
      if (!phone() || M.calm()) {
        if (on) {
          spring.set(open ? W : 0);
          rest(spring.x);
        } else if (open !== isOpen()) app.setList(open);
        return;
      }
      begin(open ? 0 : W);
      spring.to(open ? W : 0, { velocity: v });
    }
    function init() {
      ws = $('#workspace');
      side = $('#sidebar');
      layout = $('#layout');
      let base = 0;
      M.pan(side, {
        axis: 'x',
        slop: 10,
        ratio: 1.4,
        canStart: e =>
          phone() && isOpen() && free(e) && !!app.current() && !e.target.closest('.swipe-row') && !sideways(e.target, side),
        isMoving: () => spring.moving,
        onStart: () => {
          base = on ? spring.grab() : layout.clientWidth;
          begin(base);
          dragging = true;
        },
        onMove: ({ dx }) => spring.set(M.clamp(base + dx, 0, W)),
        onEnd: ({ vx, cancelled }) => {
          const x = spring.x - W;
          go(cancelled || !passes(x, vx, W), vx);
        }
      });
    }
    return {
      init,
      go,
      /** Nach der Auswahl einer Sitzung: Sie schiebt sich über die Liste. */
      enter() {
        if (!phone() || M.calm()) return;
        begin(W);
        spring.to(0, { velocity: 0 });
      },
      drag(x) {
        dragging = true;
        begin(0);
        spring.set(M.clamp(x, 0, W));
      },
      release(v) {
        const open = passes(spring.x, v, W);
        if (open) M.haptic('click');
        go(open, v);
      },
      get dragging() {
        return dragging;
      },
      get busy() {
        return on;
      }
    };
  })();

  // --- Kopfzeile: laufende Sitzungen wechseln -------------------------------------------------------
  const head = (() => {
    let el,
      parts,
      W = 1,
      base = 0,
      ghost = null,
      shown = null,
      goal = null;
    const spring = M.spring({ preset: 'settle', onUpdate: place, onRest: rest });
    const beside = d => {
      const l = app.running(),
        i = l.findIndex(s => s.id === app.current()?.id);
      return i < 0 || l.length < 2 ? null : l[(i + d + l.length) % l.length];
    };

    function place(raw) {
      const x = M.clamp(raw, -W, W),
        d = x < 0 ? 1 : -1,
        s = goal || (x ? beside(d) : null);
      for (const p of parts) shift(p, x);
      if (s !== shown) {
        shown = s;
        ghost?.remove();
        ghost = null;
        if (s) {
          ghost = document.createElement('div');
          ghost.className = 'head-ghost';
          ghost.style.left = parts[0].offsetLeft + 'px';
          ghost.style.width = W - 24 + 'px';
          ghost.innerHTML = app.headHtml(s);
          el.append(ghost);
        }
      }
      if (ghost) shift(ghost, x + (x < 0 ? W : -W));
    }
    function clean() {
      ghost?.remove();
      ghost = shown = goal = null;
      for (const p of parts) p.style.transform = '';
      el.classList.remove('is-switching');
    }
    function rest(x) {
      const s = goal;
      if (s && Math.abs(x) >= W - 1) {
        app.select(s);
        clean();
        $('#view-content').animate?.([{ opacity: 0.2 }, { opacity: 1 }], { duration: 130, easing: 'ease-out' });
      } else clean();
    }
    function init() {
      el = $('.workspace-head');
      parts = [$('#session-avatar'), el.querySelector('.grow')];
      M.pan(el, {
        axis: 'x',
        slop: 10,
        ratio: 1.3,
        canStart: e => free(e) && !app.focus() && !!beside(1),
        isMoving: () => spring.moving,
        onStart: () => {
          base = spring.moving ? spring.grab() : 0;
          goal = null;
          W = parts[1].offsetLeft + parts[1].offsetWidth - parts[0].offsetLeft + 24;
          el.classList.add('is-switching');
        },
        onMove: ({ dx }) => spring.set(M.clamp(base + dx, -W, W)),
        onEnd: ({ vx, cancelled }) => {
          const x = spring.x;
          if (!cancelled && x && passes(x, vx, W, 0.35)) {
            goal = beside(x < 0 ? 1 : -1);
            M.haptic('click');
            spring.to(Math.sign(x) * W, { velocity: vx });
          } else spring.to(0, { velocity: vx });
        }
      });
    }
    return { init };
  })();

  // --- Karte in der Sitzungsliste: rechts löschen, links verwalten ------------------------------------
  function card(row, el, { onStart, onDone, right, left }) {
    const bgs = { 1: row.querySelector('.swipe-bg-left'), '-1': row.querySelector('.swipe-bg-right') };
    let armed = false,
      base = 0;
    const limit = () => M.clamp(row.offsetWidth * 0.28, 66, 92);
    const spring = M.spring({
      preset: 'return',
      onUpdate: x => {
        shift(el, x);
        const d = x < 0 ? -1 : 1,
          open = Math.max(0, Math.abs(x) - 6),
          w = row.offsetWidth;
        for (const k of [1, -1]) {
          const bg = bgs[k];
          if (!bg) continue;
          const px = k === d ? open : 0,
            cut = Math.max(0, w - px).toFixed(1);
          bg.style.opacity = Math.min(1, px / 44).toFixed(3);
          bg.style.clipPath = k > 0 ? `inset(0 ${cut}px 0 0 round 12px)` : `inset(0 0 0 ${cut}px round 12px)`;
          const chip = bg.firstElementChild;
          if (chip) chip.style.transform = `translate3d(${(((k * (px - 92)) / 2) * 0.4).toFixed(1)}px,0,0)`;
        }
      },
      onRest: () => {
        row.classList.remove('is-swiping', 'swipe-dir-left', 'swipe-dir-right', 'swipe-armed');
        el.style.transform = '';
        onDone();
      }
    });
    M.pan(row, {
      axis: 'x',
      slop: 12,
      ratio: 1.25,
      canStart: e => e.isPrimary !== false,
      isMoving: () => spring.moving,
      onStart: () => {
        base = spring.moving ? spring.grab() : 0;
        armed = false;
        row.classList.add('is-swiping');
        onStart();
      },
      onMove: ({ dx }) => {
        const raw = base + dx,
          x = Math.abs(raw) <= 104 ? raw : Math.sign(raw) * (104 + M.rubber(Math.abs(raw) - 104, 60));
        row.classList.toggle('swipe-dir-right', x > 0);
        row.classList.toggle('swipe-dir-left', x < 0);
        spring.set(x);
        const now = Math.abs(raw) >= limit();
        if (now !== armed) {
          armed = now;
          row.classList.toggle('swipe-armed', armed);
          M.haptic(armed ? 'arm' : 'disarm');
        }
      },
      onEnd: ({ vx, cancelled }) => {
        const x = spring.x,
          act = armed && !cancelled ? (x > 0 ? right : left) : null;
        spring.to(0, { velocity: cancelled ? 0 : vx, preset: 'return' });
        act?.();
      }
    });
  }

  // --- Meldung wegwischen: seitlich oder nach unten ----------------------------------------------------
  function toast(el, hide) {
    let ax = 'x',
      out = false;
    const spring = M.spring({
      preset: 'settle',
      onUpdate: v => {
        el.style.translate = ax === 'x' ? `${v}px 0` : `0 ${v}px`;
        el.style.opacity = Math.max(0, 1 - Math.abs(v) / 260).toFixed(3);
      },
      onRest: () => {
        if (out) hide();
        el.style.translate = el.style.opacity = '';
      }
    });
    M.pan(el, {
      axis: 'both',
      slop: 6,
      canStart: () => el.classList.contains('visible'),
      onStart: ({ dx, dy }) => {
        ax = Math.abs(dx) > dy ? 'x' : 'y';
        out = false;
      },
      onMove: ({ dx, dy }) => spring.set(ax === 'x' ? dx : dy < 0 ? M.rubber(dy, 40) : dy),
      onEnd: ({ vx, vy, cancelled }) => {
        const v = ax === 'x' ? vx : vy,
          x = spring.x;
        out = !cancelled && (Math.abs(x) > 40 || Math.abs(v) > 400) && (ax === 'x' || x > 0);
        spring.to(out ? Math.sign(x) * 280 : 0, { velocity: v });
      }
    });
  }

  global.DeckNav = {
    init(hooks) {
      app = hooks;
      pager.init();
      drawer.init();
      head.init();
    },
    toView: v => pager.to(v),
    finish: () => pager.finish(),
    showList: () => drawer.go(true),
    enter: () => drawer.enter(),
    card,
    toast,
    get busy() {
      return pager.busy || drawer.busy;
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
