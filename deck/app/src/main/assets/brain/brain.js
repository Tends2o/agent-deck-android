'use strict';
// Zweites Gehirn: Ansicht, Gesten und alles, was man damit tut. Wird erst beim ersten Öffnen geladen.
(function (global) {
  const app = () => global.DeckApp,
    chat = () => global.DeckChat,
    M = global.DeckMotion,
    G = global.DeckBrainGL;
  const { depthOf, ageOf, view: makeView, project, unproject, frame, pick, route, tiltOf } = G.pure;
  const t = (k, v) => {
    let s = app().t(k);
    for (const [a, b] of Object.entries(v || {})) s = s.replaceAll(`{${a}}`, b);
    return s;
  };
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const btn = (cls, text, on) => {
    const b = el('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', on);
    return b;
  };
  const icon = d =>
    `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICON = {
    back: '<path d="M15 5l-7 7 7 7"/>',
    list: '<path d="M8 6h12M8 12h12M8 18h12"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
    map: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    cube: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    find: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>'
  };
  const AGENT = {
    claude: '--amber',
    codex: '--teal',
    antigravity: '--cobalt',
    grok: '--crimson',
    opencode: '--gold',
    hermes: '--gold',
    shell: '--muted',
    local: '--sky'
  };
  const HOUR = 3.6e6,
    DAY = 24 * HOUR;
  const TIMES = [
    [0, 'brain_today'],
    [DAY, 'brain_day'],
    [7 * DAY, 'brain_week'],
    [30 * DAY, 'brain_month'],
    [365 * DAY, 'brain_year']
  ];

  let root,
    ui,
    gl = null,
    shown = false,
    releaseTimer = 0;
  let D = null,
    idx = new Map(),
    n = 0,
    X,
    Y,
    Zc,
    Zt,
    Ec,
    Et,
    last,
    first,
    born,
    adj = [],
    groups = [],
    beads = [],
    colors = [],
    hollow,
    halfs;
  let rev = 0,
    W = 1,
    H = 1,
    raf = 0,
    lastTs = 0,
    dirtyTiles = true,
    dirtyLines = true,
    settling = false,
    bornAt = 0;
  let focus = -1,
    hits = [],
    hitAt = -1,
    query = '',
    connectFrom = null,
    asList = false,
    stack = [];
  const tray = new Set();
  let timeShift = 0,
    live = [],
    theme = null,
    V = null,
    shafts = [];
  const cam = { x: 0, y: 0, h: 40, az: 0, pi: 0 };

  /* ---------- Kamera ---------- */
  const spr = {};
  for (const k of ['x', 'y', 'h', 'az', 'pi'])
    spr[k] = M.spring({
      preset: 'soft',
      unit: true,
      onUpdate: v => {
        cam[k] = k === 'h' ? Math.exp(v) : v;
        draw();
      }
    });
  spr.h.set(Math.log(40));
  const put = c => {
    for (const k in c) spr[k].set(k === 'h' ? Math.log(c[k]) : c[k]);
  };
  const fly = (c, o) => {
    for (const k in c) spr[k].to(k === 'h' ? Math.log(c[k]) : c[k], { velocity: o?.[k], preset: 'soft' });
  };
  const halt = () => {
    for (const k in spr) spr[k].grab();
  };
  const insets = () => ({
    top: (ui?.head.offsetHeight || 60) + 14,
    bottom: (cardOpen() ? cardVisible() : 0) || (ui?.dock.offsetHeight || 80) + 6
  });
  function boxOf(list) {
    let b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const i of list) b = [Math.min(b[0], X[i]), Math.min(b[1], Y[i]), Math.max(b[2], X[i]), Math.max(b[3], Y[i])];
    return b;
  }
  function fit(list, { min = 9, margin = 1.8, jump = false } = {}) {
    if (!list.length) return;
    const angle = { az: spr.az.target, pi: spr.pi.target },
      c = frame(boxOf(list), W, H, {
        ...insets(),
        margin,
        min,
        max: 160,
        ...angle,
        back: tiltOf(angle.az, angle.pi) > 0.05 ? Math.max(-15, Math.min(...list.map(i => Zt[i]))) : 0
      });
    if (jump) put(c);
    else fly(c);
  }
  const everything = () => Array.from({ length: n }, (_, i) => i);
  const scopeOf = i => [i, ...adj[i].map(a => a[0])];
  /** Was zusammen ins Bild soll: die Auswahl und ihre nahen Verbindungen. Ein Ausreißer darf nicht alles klein machen. */
  function nearOf(i) {
    const far = scopeOf(i)
      .map(j => [j, Math.hypot(X[j] - X[i], (Y[j] - Y[i]) * 0.6)])
      .sort((a, b) => a[1] - b[1]);
    return far
      .slice(0, Math.max(Math.min(6, far.length), Math.ceil(far.length * 0.75)))
      .filter(f => f[1] < 26)
      .map(f => f[0]);
  }

  /* ---------- Farben ---------- */
  const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  function rgb(v) {
    probe.fillStyle = '#000';
    probe.fillStyle = v;
    probe.fillRect(0, 0, 1, 1);
    return [...probe.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }
  function readTheme() {
    const css = getComputedStyle(document.documentElement),
      v = k => rgb(css.getPropertyValue(k).trim());
    const light = document.documentElement.dataset.theme === 'light';
    theme = {
      light,
      bg: v('--bg'),
      ink: v('--ink'),
      agents: Object.fromEntries(Object.entries(AGENT).map(([a, k]) => [a, v(k)]))
    };
    gl?.theme({
      bg: theme.bg.map(x => x / 255),
      ink: light ? [0, 0, 0] : [1, 1, 1],
      side: light ? 0.62 : 0.42,
      floor: light ? 0.2 : 0.17
    });
    const soft = theme.ink.map((x, k) => Math.round(x * 0.86 + theme.bg[k] * 0.14));
    colors = Array.from(
      { length: n },
      (_, i) => theme.agents[D.nodes.agent[i]] || (D.nodes.type[i] === 'note' ? theme.ink : soft)
    );
    dirtyTiles = dirtyLines = true;
  }

  /* ---------- Daten ---------- */
  function take(d) {
    const old = D ? { idx, Zc, Ec } : null,
      now = Date.now();
    D = d;
    rev = d.rev;
    n = d.nodes.id.length;
    idx = new Map(d.nodes.id.map((id, i) => [id, i]));
    X = Float32Array.from(d.nodes.x);
    Y = Float32Array.from(d.nodes.y);
    last = Float64Array.from(d.nodes.last, m => m * 60000);
    first = Float64Array.from(d.nodes.first, m => m * 60000);
    Zc = new Float32Array(n);
    Zt = new Float32Array(n);
    Ec = new Float32Array(n);
    Et = new Float32Array(n).fill(1);
    born = new Float32Array(n);
    hollow = d.nodes.type.map(x => x === 'file' || x === 'doc' || x === 'skill');
    halfs = d.nodes.type.map(x => (x === 'session' || x === 'note' || x === 'plan' ? 0.42 : 0.37));
    adj = Array.from({ length: n }, () => []);
    for (const [s, f, w, a, b, wr] of d.touch) {
      adj[s].push([f, w, a * 60000, b * 60000, wr]);
      adj[f].push([s, w, a * 60000, b * 60000, wr]);
    }
    for (const [a, b] of d.links) {
      adj[a].push([b, 9, 0, 0, 0]);
      adj[b].push([a, 9, 0, 0, 0]);
    }
    beads = [];
    for (const [i, ...ts] of d.beads) for (const m of ts) beads.push([i, m * 60000]);
    const g = new Map();
    for (let i = 0; i < n; i++) {
      const p = d.nodes.proj[i];
      if (!g.has(p)) g.set(p, []);
      g.get(p).push(i);
    }
    groups = [...g]
      .map(([id, list]) => ({
        id,
        list,
        box: boxOf(list),
        name: id === '_general' ? t('brain_general') : id === '_env' ? t('brain_env') : id
      }))
      .sort((a, b) => b.list.length - a.list.length);
    const mid = [0, 0];
    for (let i = 0; i < n; i++) {
      mid[0] += X[i] / n;
      mid[1] += Y[i] / n;
    }
    for (let i = 0; i < n; i++) {
      Zt[i] = depthOf(now - last[i]);
      const o = old?.idx.get(d.nodes.id[i]);
      if (o !== undefined) {
        Zc[i] = old.Zc[o];
        Ec[i] = old.Ec[o];
      } else {
        Zc[i] = Zt[i];
        Ec[i] = 0;
        born[i] = old ? 0 : Math.min(260, Math.hypot(X[i] - mid[0], Y[i] - mid[1]) * 11);
      }
    }
    bornAt = performance.now();
    readTheme();
    retime();
    emphasise();
    ui.sub.textContent = t('brain_count', { n: n.toLocaleString(), p: groups.filter(x => !x.id.startsWith('_')).length });
  }

  /** Tiefe jeder Kachel zum gewählten Zeitpunkt. Was es da noch nicht gab, verschwindet. */
  function retime() {
    const now = Date.now() - timeShift;
    for (let i = 0; i < n; i++) {
      let at = last[i];
      if (timeShift && at > now) {
        at = first[i] <= now ? first[i] : 0;
        for (const a of adj[i]) {
          if (a[3] && a[3] <= now) at = Math.max(at, a[3]);
          else if (a[2] && a[2] <= now) at = Math.max(at, a[2] + (now - a[2]) * 0.5);
        }
      }
      Zt[i] = at ? depthOf(now - at) : -20;
      born[i] = at ? born[i] : -1;
      if (at && born[i] < 0) born[i] = 0;
    }
    shafts = groups
      .filter(g => g.list.length > 4)
      .map(g => {
        let back = 0;
        for (const i of g.list) if (born[i] >= 0) back = Math.min(back, Zt[i]);
        return { box: [g.box[0] - 0.7, g.box[1] - 0.7, g.box[2] + 0.7, g.box[3] + 0.7], back: back - 0.8, g };
      });
    settling = true;
    dirtyLines = true;
    draw();
  }

  /** Was hervorgehoben ist: Auswahl vor Treffern vor allem. */
  function emphasise() {
    const on = focus >= 0 ? new Set(scopeOf(focus)) : hits.length ? new Set(hits.map(h => h.i)) : null;
    for (let i = 0; i < n; i++) Et[i] = !on ? 1 : on.has(i) || tray.has(D.nodes.id[i]) ? 1 : query && !hits.length ? 0.22 : 0.2;
    if (query && !hits.length && focus < 0) Et.fill(0.22);
    settling = true;
    dirtyLines = true;
    draw();
  }

  /* ---------- Zeichnen ---------- */
  function draw() {
    if (shown && !raf && !asList) raf = requestAnimationFrame(frameTick);
  }
  function frameTick(ts) {
    raf = 0;
    if (!shown || !gl || !D) return;
    const t0 = performance.now(),
      dt = Math.min(64, lastTs ? ts - lastTs : 8) / 1000;
    lastTs = ts;
    let more = false;
    if (settling) {
      const ke = M.calm() ? 1 : 1 - Math.exp(-dt * 16),
        kz = M.calm() ? 1 : 1 - Math.exp(-dt * 9),
        since = performance.now() - bornAt;
      for (let i = 0; i < n; i++) {
        const want = born[i] < 0 ? 0 : Et[i];
        if (born[i] > since) {
          more = true;
          continue;
        }
        const e = want - Ec[i],
          z = Zt[i] - Zc[i];
        if (Math.abs(e) > 0.004) {
          Ec[i] += e * ke;
          more = true;
        } else Ec[i] = want;
        if (Math.abs(z) > 0.01) {
          Zc[i] += z * kz;
          more = true;
        } else Zc[i] = Zt[i];
      }
      settling = more;
      dirtyTiles = true;
      if (focus >= 0) dirtyLines = true;
    }
    if (live.length) {
      const now = performance.now();
      live = live.filter(l => now - l.at < 4600);
      dirtyLines = true;
      more = true;
    }
    if (grow.at) {
      dirtyLines = true;
      if (performance.now() - grow.at < 300) more = true;
      else grow.at = 0;
    }
    V = makeView(cam, W, H);
    const wantBeads = V.tilt > 0.02;
    if (wantBeads !== frameTick.beads) {
      frameTick.beads = wantBeads;
      dirtyTiles = true;
    }
    if (dirtyTiles) tiles(wantBeads);
    if (dirtyLines || V.tilt !== frameTick.tilt) {
      gl.lines(lines());
      dirtyLines = false;
      frameTick.tilt = V.tilt;
    }
    gl.draw(V, dirtyTiles);
    dirtyTiles = false;
    labels();
    stat.push(performance.now() - t0);
    if (stat.length > 240) stat.shift();
    stat.draws++;
    if (more) draw();
    else if (!raf) lastTs = 0;
  }
  const stat = [];
  stat.draws = 0;

  function tiles(withBeads) {
    const s = gl.solid,
      f = gl.frame,
      near = V.depth;
    s.reserve(n + (withBeads ? beads.length : 0));
    f.reserve(n);
    let a = 0,
      b = 0;
    const hot = hitAt >= 0 ? hits[hitAt]?.i : -1;
    for (let i = 0; i < n; i++) {
      if (Ec[i] < 0.01) continue;
      const lift = i === focus || i === hot ? 1 : 0,
        lit = lift || tray.has(D.nodes.id[i]) ? 0.5 : 0;
      if (hollow[i]) f.put(b++, X[i], Y[i], Zc[i], halfs[i] * (lift ? 1.12 : 1), colors[i], Ec[i], 0.3, lift, lit);
      else s.put(a++, X[i], Y[i], Zc[i], halfs[i] * (lift ? 1.12 : 1), colors[i], Ec[i], 0.3, lift, lit);
    }
    if (withBeads) {
      const now = Date.now() - timeShift,
        k = Math.min(1, near * 1.4);
      for (const [i, at] of beads) {
        if (at > now || Ec[i] < 0.01) continue;
        s.put(a++, X[i], Y[i], depthOf(now - at) - 0.05, 0.19 * k, colors[i], Ec[i], 0.12, 0, 0);
      }
    }
    s.count = a;
    f.count = b;
  }

  const grow = { at: 0 };
  function lines() {
    const out = [],
      ink = theme.ink.map(x => x / 255),
      now = Date.now() - timeShift;
    const T = V.depth;
    if (T > 0.01) {
      const dim = focus >= 0 || hits.length ? 0.4 : 1;
      for (const s of shafts) {
        const [x0, y0, x1, y1] = s.box,
          c = [
            [x0, y0],
            [x1, y0],
            [x1, y1],
            [x0, y1]
          ];
        for (const p of c) out.push([[...p, 0], [...p, s.back], ink, 0.2 * T * dim, 1]);
        for (const z of [0, depthOf(DAY), depthOf(7 * DAY), depthOf(30 * DAY)]) {
          if (z < s.back) continue;
          for (let i = 0; i < 4; i++) out.push([[...c[i], z], [...c[(i + 1) % 4], z], ink, (z ? 0.11 : 0.3) * T * dim, 1]);
        }
      }
      // Faden einer Sitzung: von der ersten bis zur letzten Frage.
      for (let i = 0; i < n; i++)
        if (D.nodes.type[i] === 'session' && Ec[i] > 0.1 && first[i] < now)
          out.push([
            [X[i], Y[i], depthOf(now - first[i])],
            [X[i], Y[i], Zc[i]],
            colors[i].map(x => x / 255),
            0.5 * T * Ec[i],
            1.5
          ]);
    }
    if (focus >= 0) {
      const p = grow.at && !M.calm() ? Math.min(1, (performance.now() - grow.at) / 260) : 1,
        e = 1 - (1 - p) ** 3;
      const c = colors[focus].map(x => x / 255),
        list = adj[focus]
          .slice()
          .sort((a, b) => b[1] - a[1])
          .slice(0, 120);
      for (const [j, , , , wr] of list) path([X[focus], Y[focus], Zc[focus]], [X[j], Y[j], Zc[j]], c, wr ? 0.72 : 0.42, e, out);
    }
    for (const l of live) {
      const age = performance.now() - l.at,
        e = Math.min(1, age / 320),
        o = age > 4000 ? 1 - (age - 4000) / 600 : 1;
      path(
        [X[l.s], Y[l.s], Zc[l.s]],
        [X[l.f], Y[l.f], Zc[l.f]],
        colors[l.s].map(x => x / 255),
        0.9 * o,
        1 - (1 - e) ** 3,
        out,
        1.8
      );
    }
    return out;
  }
  function path(a, b, c, alpha, upTo, out, width) {
    const r = route(a, b),
      len = r.slice(1).map((p, i) => Math.abs(p[0] - r[i][0]) + Math.abs(p[1] - r[i][1]) + Math.abs(p[2] - r[i][2]) * 0.4);
    let left = len.reduce((x, y) => x + y, 0) * upTo;
    for (let i = 0; i < len.length && left > 0; i++) {
      if (!len[i]) continue;
      const k = Math.min(1, left / len[i]),
        p = r[i],
        q = r[i + 1];
      out.push([p, p.map((v, d) => v + (q[d] - v) * k), c, alpha, width]);
      left -= len[i];
    }
  }

  /* ---------- Beschriftung ---------- */
  const pool = [],
    held = new Map();
  function labels() {
    const want = [],
      s = V.scale,
      used = [];
    const add = (key, text, x, y, z, cls, dx, dy, pri) => {
      const p = project(V, x, y, z * V.depth);
      if (p[2] > 0 && p[0] > -160 && p[0] < W + 40 && p[1] > 30 && p[1] < H)
        want.push({ key, text, dx, x: p[0] + dx, y: p[1] + dy, cls, pri });
    };
    const name = i => D.nodes.label[i] || '…';
    const cell = i => project(V, X[i], Y[i], Zc[i] * V.depth)[3];
    if (focus >= 0) {
      add('t' + focus, name(focus), X[focus], Y[focus], Zc[focus], 'is-focus', cell(focus) * 0.6, -13, 0);
      adj[focus]
        .slice()
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20)
        .forEach(([j], k) => add('t' + j, name(j), X[j], Y[j], Zc[j], '', cell(j) * 0.55, -11, 2 + k));
    } else if (hits.length)
      hits
        .slice(0, 16)
        .forEach((h, k) =>
          add(
            't' + h.i,
            name(h.i),
            X[h.i],
            Y[h.i],
            Zc[h.i],
            k === hitAt ? 'is-focus' : '',
            cell(h.i) * 0.55,
            -11,
            k === hitAt ? 0 : 2 + k
          )
        );
    else if (s >= 40) {
      const near = [];
      for (let i = 0; i < n; i++) {
        const p = project(V, X[i], Y[i], Zc[i] * V.depth);
        if (p[0] > 0 && p[0] < W && p[1] > 60 && p[1] < H - 90)
          near.push([
            i,
            Math.hypot(p[0] - W / 2, (p[1] - H / 2) * 0.6) -
              (D.nodes.type[i] === 'session' || D.nodes.type[i] === 'note' ? 60 : 0),
            p[3]
          ]);
      }
      near.sort((a, b) => a[1] - b[1]);
      near.slice(0, 26).forEach(([i, , c], k) => add('t' + i, name(i), X[i], Y[i], Zc[i], 'is-under', 0, c * 0.44, 20 + k));
    }
    groups.forEach((g, k) =>
      add(
        'p' + g.id,
        g.name + (g.list.length > 4 ? `  ${g.list.length}` : ''),
        g.box[0] - 0.42,
        g.box[1] - 0.62,
        0,
        'is-proj' + (focus >= 0 && !g.list.includes(focus) ? ' is-dim' : ''),
        0,
        -17,
        focus >= 0 || hits.length ? 40 + k : 1
      )
    );
    want.sort((a, b) => a.pri - b.pri);
    const keep = new Set();
    let k = 0;
    for (const w of want) {
      if (k >= 40) break;
      const proj = w.cls.startsWith('is-proj'),
        wide = Math.min(proj ? 260 : w.cls === 'is-under' ? s * 0.96 : 190, w.text.length * (proj ? 7.4 : 7) + 12);
      let x = w.cls === 'is-under' ? w.x - wide / 2 : w.x;
      if (!proj && w.cls !== 'is-under' && x + wide > W - 6) x = Math.max(6, w.x - wide - 2 * w.dx); // kein Platz rechts: links neben die Kachel
      const r = [x, w.y, x + wide, w.y + (proj ? 16 : 22)];
      if (used.some(u => r[0] < u[2] && r[2] > u[0] && r[1] < u[3] && r[3] > u[1])) continue;
      used.push(r);
      keep.add(w.key);
      k++;
      let e = held.get(w.key);
      if (!e) {
        e = pool.pop() || ui.labels.appendChild(el('span'));
        held.set(w.key, e);
        e._t = null;
      }
      if (e._t !== w.text) {
        e.textContent = w.text;
        e._t = w.text;
      }
      const cls = 'br-label ' + w.cls;
      if (e._c !== cls) {
        e.className = cls;
        e._c = cls;
      }
      e.style.maxWidth = w.cls === 'is-under' ? Math.round(wide) + 'px' : '';
      e.style.transform = `translate3d(${(w.cls === 'is-under' ? w.x : x).toFixed(1)}px,${w.y.toFixed(1)}px,0)${w.cls === 'is-under' ? ' translateX(-50%)' : ''}`;
    }
    for (const [key, e] of held)
      if (!keep.has(key)) {
        held.delete(key);
        e.className = 'br-label is-off';
        e._c = null;
        pool.push(e);
      }
  }

  /* ---------- Gesten auf der Karte ---------- */
  function gestures(canvas) {
    const pts = new Map();
    let mode = '',
      start = null,
      track = null,
      lastTap = null,
      hold = 0;
    const at = e => ({ x: e.clientX, y: e.clientY });
    const two = () => {
      const [a, b] = [...pts.values()];
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y), a: { ...a }, b: { ...b } };
    };
    const keepUnder = (px, py, world) => {
      const now = unproject(makeView(cam, W, H), px, py, 0);
      put({ x: cam.x + world[0] - now[0], y: cam.y + world[1] - now[1] });
    };
    const bounds = () => {
      const b = [
        Math.min(...groups.map(g => g.box[0])),
        Math.min(...groups.map(g => g.box[1])),
        Math.max(...groups.map(g => g.box[2])),
        Math.max(...groups.map(g => g.box[3]))
      ];
      return b;
    };
    canvas.addEventListener('pointerdown', e => {
      moved = true;
      if (pts.size >= 2) return;
      halt();
      canvas.setPointerCapture?.(e.pointerId);
      pts.set(e.pointerId, at(e));
      clearTimeout(hold);
      if (pts.size === 1) {
        const v = makeView(cam, W, H),
          dbl = lastTap && e.timeStamp - lastTap.t < 300 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 34;
        start = { ...at(e), world: unproject(v, e.clientX, e.clientY, 0), h: cam.h, t: e.timeStamp, dbl };
        track = new M.Tracker();
        track.add(performance.now(), e.clientX, e.clientY);
        mode = 'tap';
        hold = setTimeout(() => {
          if (mode !== 'tap') return;
          const i = hitTest(start.x, start.y);
          if (i >= 0) {
            mode = '';
            M.haptic('arm');
            toggleTray(D.nodes.id[i]);
          }
        }, 480);
      } else {
        const c = two();
        start = { c, h: cam.h, az: cam.az, pi: cam.pi, world: unproject(makeView(cam, W, H), c.x, c.y, 0) };
        mode = 'two';
      }
    });
    canvas.addEventListener('pointermove', e => {
      const p = pts.get(e.pointerId);
      if (!p) return;
      Object.assign(p, at(e));
      if (mode === 'tap' && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 9) {
        clearTimeout(hold);
        mode = start.dbl ? 'zoom' : 'pan';
        start.x0 = e.clientX;
        start.y0 = e.clientY;
        start.world = unproject(makeView(cam, W, H), e.clientX, e.clientY, 0);
      }
      if (mode === 'pan') {
        track.add(performance.now(), e.clientX, e.clientY);
        keepUnder(e.clientX, e.clientY, start.world);
      } else if (mode === 'zoom') {
        put({ h: M.clamp(start.h * Math.exp((start.y0 - e.clientY) / 190), 5, 170) });
        keepUnder(start.x, start.y, unproject(makeView({ ...cam, h: start.h }, W, H), start.x, start.y, 0));
      } else if (mode === 'two' && pts.size === 2) {
        const c = two(),
          s = start.c,
          da = [c.a.x - s.a.x, c.a.y - s.a.y],
          db = [c.b.x - s.b.x, c.b.y - s.b.y],
          pinch = Math.abs(c.d - s.d),
          slide = Math.hypot(c.x - s.x, c.y - s.y);
        if (pinch > 14 && pinch > slide * 0.7) mode = 'pinch';
        else if (slide > 14 && da[0] * db[0] + da[1] * db[1] > 0) {
          mode = 'tilt';
          start.c = c;
          M.haptic('tick');
        }
      }
      if (mode === 'pinch' && pts.size === 2) {
        const c = two();
        put({ h: M.clamp((start.h * start.c.d) / Math.max(20, c.d), 5, 170) });
        keepUnder(c.x, c.y, start.world);
      } else if (mode === 'tilt' && pts.size === 2) {
        const c = two(),
          soft = (v, a, b) => (v < a ? a - M.rubber(a - v, 0.5) : v > b ? b + M.rubber(v - b, 0.5) : v);
        put({
          az: soft(start.az + (c.x - start.c.x) / 260, -G.AZ_MAX, G.AZ_MAX),
          pi: soft(start.pi + (c.y - start.c.y) / 340, G.PI_MIN, G.PI_MAX)
        });
        syncTime();
      }
    });
    const end = e => {
      if (!pts.delete(e.pointerId)) return;
      clearTimeout(hold);
      if (mode === 'tap' && e.type === 'pointerup') {
        const double = start.dbl;
        lastTap = double ? null : { x: e.clientX, y: e.clientY, t: e.timeStamp };
        mode = '';
        if (double) doubleTap(e.clientX, e.clientY);
        else tapAt(e.clientX, e.clientY);
      } else if (mode === 'pan') {
        const v = e.type === 'pointerup' ? track.velocity() : { x: 0, y: 0 },
          view = makeView(cam, W, H);
        const from = unproject(view, W / 2, H / 2, 0),
          to = unproject(view, W / 2 + v.x * 0.3, H / 2 + v.y * 0.3, 0),
          b = bounds(),
          m = 0.2 * cam.h;
        const c = {
          x: M.clamp(cam.x - (to[0] - from[0]), b[0] - (m * W) / H, b[2] + (m * W) / H),
          y: M.clamp(cam.y - (to[1] - from[1]), b[1] - m, b[3] + m)
        };
        const w0 = 13 * (M.prefs.speed || 1);
        fly(c, { x: (c.x - cam.x) * w0, y: (c.y - cam.y) * w0 });
        mode = '';
      } else if (mode === 'tilt') {
        const flat = tiltOf(cam.az, cam.pi) < 0.16;
        fly(flat ? { az: 0, pi: 0 } : { az: M.clamp(cam.az, -G.AZ_MAX, G.AZ_MAX), pi: M.clamp(cam.pi, G.PI_MIN, G.PI_MAX) });
        syncTime();
        mode = '';
      } else if (mode === 'pinch') {
        const max = Math.max(60, ...[frame(bounds(), W, H, insets()).h * 1.25]);
        if (cam.h > max) fly({ h: max });
        mode = '';
      }
      if (pts.size === 1 && !mode) {
        const p = [...pts.values()][0];
        start = { ...p, world: unproject(makeView(cam, W, H), p.x, p.y, 0), h: cam.h };
        track = new M.Tracker();
        mode = 'pan';
      }
      if (!pts.size) mode = '';
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener(
      'wheel',
      e => {
        e.preventDefault();
        const w = unproject(makeView(cam, W, H), e.clientX, e.clientY, 0);
        put({ h: M.clamp(cam.h * Math.exp(e.deltaY / 500), 5, 170) });
        keepUnder(e.clientX, e.clientY, w);
      },
      { passive: false }
    );
  }
  function hitTest(x, y) {
    const v = makeView(cam, W, H),
      i = pick(v, { length: n, x: X, y: Y, z: Zc }, x, y);
    return i >= 0 && born[i] >= 0 && Ec[i] > 0.05 ? i : -1;
  }
  function tapAt(x, y) {
    const i = hitTest(x, y);
    if (i < 0) {
      if (focus >= 0 || hits.length) {
        M.haptic('tick');
        back();
      }
      return;
    }
    M.haptic('click');
    if (connectFrom) return finishConnect(D.nodes.id[i]);
    select(i);
  }
  function doubleTap(x, y) {
    const w = unproject(makeView(cam, W, H), x, y, 0);
    const g = groups.find(g => w[0] > g.box[0] - 1 && w[0] < g.box[2] + 1 && w[1] > g.box[1] - 1.5 && w[1] < g.box[3] + 1);
    M.haptic('click');
    closeCard(true);
    focus = -1;
    emphasise();
    fit(g && doubleTap.last !== g.id ? g.list : everything(), { min: 7, margin: 1.1 });
    doubleTap.last = g && doubleTap.last !== g.id ? g.id : null;
  }

  /* ---------- Auswahl und Karte ---------- */
  function select(i, { from = null, keepCard = false } = {}) {
    if (i < 0 || i >= n) return;
    if (focus >= 0 && focus !== i && !from) stack.push(D.nodes.id[focus]);
    if (stack.length > 20) stack.shift();
    focus = i;
    grow.at = performance.now();
    emphasise();
    openCard(D.nodes.id[i], keepCard);
    if (!asList) fit(nearOf(i), { min: 13, margin: 2 });
  }
  function unselect() {
    if (focus < 0) return;
    focus = -1;
    stack = [];
    emphasise();
    if (hits.length)
      fit(
        hits.map(h => h.i),
        { min: 14, margin: 2 }
      );
  }

  const card = { h: 0, id: '', data: null, detent: 0 };
  const cardOpen = () => !!card.id;
  const DET = () => [Math.min(214, H * 0.32), H * 0.52, H * 0.9];
  const cardVisible = () => (card.id ? DET()[card.detent] : 0);
  let cardY;
  function cardSetup() {
    const e = ui.card;
    cardY = M.spring({
      preset: 'settle',
      x: 2000,
      onUpdate: v => {
        e.style.transform = `translate3d(0,${v.toFixed(1)}px,0)`;
      }
    });
    let from = 0;
    const o = {
      axis: 'y',
      slop: 8,
      ratio: 1.1,
      isMoving: () => cardY.moving,
      canStart: ev => cardOpen() && !ev.target.closest('input,textarea,select'),
      onStart: () => {
        from = cardY.grab();
      },
      onMove: ({ dy }) => {
        const min = H * 0.1,
          y = from + dy;
        cardY.set(y < min ? min - M.rubber(min - y, 60) : y);
      },
      onEnd: ({ vy, cancelled }) => {
        const p = H - M.project(cardY.x, cancelled ? 0 : vy),
          d = DET();
        if (!cancelled && p < d[0] * 0.55) {
          closeCard();
          unselect();
          return;
        }
        let k = 0;
        d.forEach((v, i) => {
          if (Math.abs(v - p) < Math.abs(d[k] - p)) k = i;
        });
        setDetent(k, vy);
      }
    };
    M.pan(ui.cardHead, o);
    M.pan(ui.cardBody, { ...o, shouldWin: ({ dy }) => (card.detent < 2 && dy < 0) || (dy > 0 && ui.cardBody.scrollTop <= 0) });
  }
  function setDetent(k, velocity) {
    const was = card.detent;
    card.detent = k;
    ui.cardBody.style.height = Math.max(60, DET()[k] - ui.cardHead.offsetHeight) + 'px';
    ui.cardBody.style.overflowY = k ? 'auto' : 'hidden';
    if (!k) ui.cardBody.scrollTop = 0;
    if (was !== k) M.haptic('tick');
    cardY.to(H - DET()[k], { velocity, onRest: null });
    if (was !== k && k < 2 && focus >= 0 && !asList) fit(nearOf(focus), { min: 13, margin: 2 });
  }
  function closeCard(quiet) {
    if (!card.id) return;
    card.id = '';
    card.data = null;
    ui.dock.classList.remove('is-under');
    cardY.to(H + 20, {
      onRest: () => {
        if (!card.id) ui.card.hidden = true;
      }
    });
    if (!quiet) M.haptic('tick');
  }
  const ago = ms => {
    const d = Date.now() - ms,
      f = new Intl.RelativeTimeFormat(document.documentElement.lang || undefined, { numeric: 'auto' });
    if (d < 45 * 60000) return f.format(-Math.max(1, Math.round(d / 60000)), 'minute');
    if (d < 20 * HOUR) return f.format(-Math.round(d / HOUR), 'hour');
    if (d < 26 * DAY) return f.format(-Math.max(1, Math.round(d / DAY)), 'day');
    if (d < 330 * DAY) return f.format(-Math.round(d / DAY / 30.4), 'month');
    return f.format(-Math.max(1, Math.round(d / DAY / 365)), 'year');
  };
  const kindName = d => (d.type === 'session' ? app().getAgents()[d.agent]?.name || d.agent : t('brain_kind_' + d.type));

  async function openCard(id, keep) {
    const fresh = !card.id;
    card.id = id;
    if (fresh || !keep) card.detent = keep ? card.detent : 0;
    ui.card.hidden = false;
    ui.dock.classList.add('is-under');
    const i = idx.get(id);
    ui.cardTitle.textContent = D.nodes.label[i];
    ui.cardMeta.textContent = `${kindName({ type: D.nodes.type[i], agent: D.nodes.agent[i] })} · ${ago(last[i])}`;
    ui.cardDot.style.background = `rgb(${colors[i].join()})`;
    ui.cardDot.classList.toggle('is-frame', hollow[i]);
    ui.cardDot.style.color = `rgb(${colors[i].join()})`;
    ui.cardActs.replaceChildren();
    ui.cardBody.replaceChildren();
    if (fresh) cardY.set(H + 10);
    setDetent(card.detent);
    try {
      const d = await app().data('/brain/node?id=' + encodeURIComponent(id));
      if (card.id !== id) return;
      card.data = d;
      fillCard(d);
    } catch (e) {
      if (card.id === id) ui.cardBody.append(el('p', 'br-p', e.message));
    }
  }
  function jumpChip(x) {
    const b = btn('br-row', undefined, () => {
      const i = idx.get(x.id);
      if (i !== undefined) {
        M.haptic('click');
        select(i, { keepCard: true });
      }
    });
    const dot = el('i', 'br-dot'),
      i = idx.get(x.id);
    if (i !== undefined) {
      dot.style.cssText = `background:rgb(${colors[i].join()});color:rgb(${colors[i].join()})`;
      dot.classList.toggle('is-frame', hollow[i]);
    }
    b.append(dot, el('span', 'br-row-t', x.label));
    if (x.written) b.append(el('small', '', t('brain_changed')));
    else if (x.last) b.append(el('small', '', ago(x.last)));
    return b;
  }
  function fillCard(d) {
    const acts = ui.cardActs,
      body = ui.cardBody,
      mark = d.type === 'note' || d.type === 'doc' || d.type === 'plan' || d.type === 'skill';
    if (d.type === 'session')
      acts.append(btn('btn accent', d.session ? t('brain_open_session') : t('brain_resume'), () => openSession(d)));
    else if (d.note) acts.append(btn('btn accent', t('brain_edit'), () => editNote(d)));
    else if (d.path && !d.gone) acts.append(btn('btn accent', t('brain_open_file'), () => openFile(d)));
    if (!d.gone)
      acts.append(
        btn('btn' + (tray.has(d.id) ? ' is-on' : ''), tray.has(d.id) ? t('brain_taken') : t('brain_take'), e => {
          toggleTray(d.id);
          e.target.textContent = tray.has(d.id) ? t('brain_taken') : t('brain_take');
          e.target.classList.toggle('is-on', tray.has(d.id));
        })
      );
    acts.append(
      btn('btn br-more', t('brain_connect'), () => {
        connectFrom = d.id;
        closeCard();
        hint(t('brain_connect_hint'));
      })
    );
    if (d.path) body.append(el('p', 'br-path', d.short));
    if (d.gone) body.append(el('p', 'br-p', t('brain_gone')));
    if (d.sub) body.append(el('p', 'br-lead', d.sub));
    if (d.type === 'session') {
      const list = el('div', 'br-turns'),
        rows = d.prompts.slice().reverse();
      const more = from => {
        for (const p of rows.slice(from, from + 40)) {
          const b = btn('br-turn', undefined, () => openSession(d, p.uuid));
          b.append(
            el(
              'time',
              '',
              new Date(p.time).toLocaleString(document.documentElement.lang || undefined, {
                day: 'numeric',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit'
              })
            ),
            el('span', 'br-q', p.text)
          );
          if (p.answer) b.append(el('span', 'br-a', p.answer));
          list.append(b);
        }
        if (rows.length > from + 40)
          list.append(
            btn('br-all', t('brain_more', { n: rows.length - from - 40 }), e => {
              e.target.remove();
              more(from + 40);
            })
          );
      };
      more(0);
      body.append(list);
      if (d.files.length) {
        body.append(el('h4', 'br-h', t('brain_files')));
        for (const f of d.files.slice(0, 40)) body.append(jumpChip(f));
      }
    }
    if (mark && d.text) {
      const md = el('div', 'markdown br-md');
      md.innerHTML = app().markdown(
        d.text
          .slice(0, 60000)
          .replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_, a, b) => `[${b || a}](#note-${encodeURIComponent(a)})`)
      );
      md.addEventListener('click', e => {
        const a = e.target.closest('a');
        if (!a) return;
        e.preventDefault();
        const href = a.getAttribute('href') || '';
        if (href.startsWith('#note-')) {
          const want = '/' + decodeURIComponent(href.slice(6)) + '.md',
            i = D.nodes.id.findIndex(id => id.startsWith('n:') && id.endsWith(want));
          if (i >= 0) select(i, { keepCard: true });
        } else if (/^https?:/.test(href)) global.open(href, '_blank');
      });
      body.append(md);
    }
    if (d.sessions?.length) {
      body.append(el('h4', 'br-h', t('brain_in_sessions', { n: d.sessions.length })));
      for (const s of d.sessions) body.append(jumpChip(s));
    }
    const links = (d.links || []).filter(id => idx.has(id));
    if (links.length) {
      body.append(el('h4', 'br-h', t('brain_connected')));
      for (const id of links) {
        const row = el('div', 'br-linkrow');
        row.append(
          jumpChip({ id, label: D.nodes.label[idx.get(id)] }),
          Object.assign(
            btn('br-x', '×', async () => {
              try {
                await app().data('/brain/link', { method: 'DELETE', body: JSON.stringify({ a: d.id, b: id }) });
                row.remove();
              } catch (e) {
                app().error(e);
              }
            }),
            { ariaLabel: t('brain_disconnect') }
          )
        );
        body.append(row);
      }
    }
    setDetent(card.detent);
  }

  /* ---------- Hin und zurück ---------- */
  async function openSession(d, uuid) {
    if (d.session) {
      close();
      await app().openSession(d.session.id, { preferChat: true });
      if (uuid) chat()?.jumpTo?.(d.session.id, uuid);
      return;
    }
    close();
    app().newSession(d.agent, { id: d.nativeId, title: d.label, cwd: d.cwd });
  }
  function openFile(d) {
    app().openFile({ path: d.path, name: d.label, size: d.size, modified: d.mtime });
  }

  /* ---------- Mitnehmen ---------- */
  function toggleTray(id) {
    if (tray.has(id)) tray.delete(id);
    else tray.add(id);
    M.haptic('click');
    dirtyTiles = true;
    emphasise();
    drawTray();
  }
  function drawTray() {
    ui.tray.hidden = !tray.size;
    ui.trayText.textContent = t('brain_tray', { n: tray.size });
    ui.intoChat.hidden = !app().getCurrent?.() || app().getCurrent().state === 'ended';
    drawUnder();
  }
  async function useTray(fresh) {
    try {
      const r = await app().post('/brain/context', { ids: [...tray] });
      const at = agent => r.paths.map(p => (agent === 'claude' ? '@' : '') + p + ' ').join('');
      tray.clear();
      drawTray();
      close();
      if (fresh) app().newSession(app().getCurrent?.()?.agent || 'claude', null, { cwd: r.cwd, draft: at });
      else {
        const s = app().getCurrent();
        app().setView('chat');
        chat().composer.insertText(at(s.agent));
      }
    } catch (e) {
      app().error(e);
    }
  }

  /* ---------- Notizen ---------- */
  function editNote(d) {
    app().modal(d ? t('brain_edit') : t('brain_note_new'), '');
    const body = document.querySelector('#modal-body'),
      f = el('form', 'br-note');
    const title = Object.assign(el('input'), {
      value: d?.title || '',
      placeholder: t('brain_note_title'),
      maxLength: 120,
      required: true
    });
    const desc = Object.assign(el('input'), {
      value: d?.note?.description || '',
      placeholder: t('brain_note_desc'),
      maxLength: 240
    });
    const text = Object.assign(el('textarea'), {
      value: d?.text || '',
      placeholder: t('brain_note_text'),
      rows: 9,
      required: true
    });
    const save = el('button', 'btn accent wide', t('brain_note_save'));
    save.type = 'submit';
    const mic = micButton(part => {
      text.value += (text.value && !/\s$/.test(text.value) ? ' ' : '') + part;
    });
    const wrap = el('div', 'br-note-text');
    wrap.append(text, ...(mic ? [mic] : []));
    f.append(title, wrap, desc, save);
    f.addEventListener('submit', async e => {
      e.preventDefault();
      save.disabled = true;
      try {
        const r = await app().data('/brain/note', {
          method: 'PUT',
          body: JSON.stringify({ id: d?.id, title: title.value, description: desc.value, body: text.value, baseMtime: d?.mtime })
        });
        app().closeModal();
        app().toast(t('brain_note_saved'));
        M.haptic('confirm');
        await reload();
        const i = idx.get(r.id);
        if (i !== undefined) select(i);
      } catch (err) {
        save.disabled = false;
        app().toast(err.status === 409 ? t('brain_note_conflict') : err.message);
        M.haptic('reject');
      }
    });
    body.replaceChildren(f);
  }
  async function finishConnect(id) {
    const a = connectFrom;
    connectFrom = null;
    hint('');
    if (a === id) return;
    try {
      await app().post('/brain/link', { a, b: id });
      M.haptic('confirm');
      await reload();
      select(idx.get(a));
    } catch (e) {
      M.haptic('reject');
      app().error(e);
    }
  }

  /* ---------- Suchen ---------- */
  let searchTimer = 0,
    searchSeq = 0;
  function onQuery(text) {
    query = text.trim();
    ui.clear.hidden = !text;
    clearTimeout(searchTimer);
    if (query.length < 2) {
      searchSeq++;
      hits = [];
      hitAt = -1;
      drawHits();
      if (focus < 0) emphasise();
      if (asList) drawList();
      return;
    }
    searchTimer = setTimeout(async () => {
      const seq = ++searchSeq;
      try {
        const r = await app().data('/brain/search?q=' + encodeURIComponent(query));
        if (seq !== searchSeq) return;
        hits = r.hits.filter(h => idx.has(h.id)).map(h => ({ ...h, i: idx.get(h.id) }));
        hitAt = hits.length ? 0 : -1;
        closeCard(true);
        focus = -1;
        drawHits();
        emphasise();
        if (asList) drawList();
        else if (hits.length)
          fit(
            hits.slice(0, 12).map(h => h.i),
            { min: 16, margin: 2.4 }
          );
      } catch (e) {
        if (seq === searchSeq) app().error(e);
      }
    }, 120);
  }
  function drawHits() {
    ui.hits.hidden = query.length < 2 || asList;
    if (ui.hits.hidden) {
      drawUnder();
      return;
    }
    ui.hits.replaceChildren(
      ...(hits.length
        ? hits.slice(0, 30).map((h, k) => {
            const b = btn('br-hit', undefined, () => {
              M.haptic('click');
              hitAt = k;
              h.uuid && D.nodes.type[h.i] === 'session' ? select(h.i) : select(h.i);
            });
            const s = el('span', 'br-snip');
            s.append(h.snippet[0], el('mark', '', h.snippet[1]), h.snippet[2]);
            const head = el('span', 'br-hit-t'),
              dot = el('i', 'br-dot' + (hollow[h.i] ? ' is-frame' : ''));
            dot.style.cssText = `background:rgb(${colors[h.i].join()});color:rgb(${colors[h.i].join()})`;
            head.append(dot, el('b', '', D.nodes.label[h.i]));
            b.append(head, s);
            return b;
          })
        : [el('p', 'br-none', t('brain_no_hits'))])
    );
    ui.hits.scrollLeft = 0;
    drawUnder();
  }
  function micButton(onText) {
    if (!global.DeckVoice?.start) return null;
    const b = btn('br-mic', undefined, () => {
      if (global.DeckVoice.active) {
        global.DeckVoice.finish();
        return;
      }
      b.classList.add('is-on');
      global.DeckVoice.start({
        target: 'callback',
        host: b.parentElement,
        onPartial: () => {},
        onFinal: s => {
          b.classList.remove('is-on');
          if (s) onText(s);
        },
        onError: () => b.classList.remove('is-on')
      });
    });
    b.innerHTML = icon(ICON.mic);
    b.setAttribute('aria-label', t('composer_dict_aria'));
    return b;
  }

  /* ---------- Zeit ---------- */
  const railMax = () => {
    let lo = Date.now();
    for (let i = 0; i < n; i++) if (first[i]) lo = Math.min(lo, first[i]);
    return Math.max(8 * DAY, Date.now() - lo);
  };
  const railPos = shift => depthOf(shift) / depthOf(railMax());
  function syncTime() {
    const on = tiltOf(spr.az.target, spr.pi.target) > 0.05 || timeShift > 0;
    ui.cube.classList.toggle('is-on', on);
    ui.cube.setAttribute('aria-pressed', String(on));
    if (ui.rail.hidden === !on) return;
    ui.rail.hidden = !on;
    if (on) drawRail();
    drawUnder();
  }
  function drawRail() {
    const max = railMax();
    ui.marks.replaceChildren(
      ...TIMES.filter(([a]) => a <= max * 0.98).map(([a, k]) => {
        const m = el('span', 'br-mark', t(k));
        m.style.right = (railPos(a) * 100).toFixed(2) + '%';
        return m;
      })
    );
    ui.thumb.style.right = (railPos(timeShift) * 100).toFixed(2) + '%';
    ui.when.textContent =
      timeShift < 0.5 * HOUR
        ? ''
        : new Date(Date.now() - timeShift).toLocaleDateString(document.documentElement.lang || undefined, {
            day: 'numeric',
            month: 'long',
            ...(timeShift < 2 * DAY ? { hour: '2-digit', minute: '2-digit' } : {})
          });
  }
  function setTime(shift) {
    const was = timeShift;
    timeShift = shift < 0.25 * HOUR ? 0 : shift;
    for (const [a] of TIMES) if (a && was < a !== timeShift < a) M.haptic('tick');
    drawRail();
    retime();
  }
  function railSetup() {
    const pos = x => {
      const r = ui.marks.getBoundingClientRect();
      return M.clamp((r.right - x) / r.width, 0, 1);
    };
    const go = x => setTime(ageOf(depthOf(railMax()) * pos(x)));
    M.pan(ui.rail, {
      axis: 'x',
      slop: 3,
      onStart: ({ x }) => {
        if (tiltOf(spr.az.target, spr.pi.target) < 0.05) lean(true);
        go(x);
      },
      onMove: ({ x }) => go(x)
    });
    ui.rail.addEventListener('click', e => {
      if (e.target.closest('.br-mark') || e.target === ui.rail || e.target === ui.marks) {
        M.haptic('tick');
        go(e.clientX);
      }
    });
  }
  function lean(on) {
    fly(on ? { az: G.AZ_TIME, pi: G.PI_TIME } : { az: 0, pi: 0 });
    if (!on && timeShift) {
      timeShift = 0;
      retime();
    }
    syncTime();
    setTimeout(() => {
      if (shown) focus >= 0 ? fit(nearOf(focus), { min: 13, margin: 2 }) : hits.length ? 0 : fit(everything());
    }, 0);
  }

  /* ---------- Liste ---------- */
  function drawList() {
    const box = ui.list,
      only = query.length >= 2 ? hits.map(h => h.i) : null;
    const row = i => {
      const b = jumpChip({ id: D.nodes.id[i], label: D.nodes.label[i], last: last[i] });
      b.dataset.i = i;
      return b;
    };
    if (only) {
      box.replaceChildren(...(only.length ? only.map(row) : [el('p', 'br-none', t('brain_no_hits'))]));
      return;
    }
    box.replaceChildren(
      ...groups.map(g => {
        const d = el('details', 'br-group'),
          s = el('summary');
        s.append(el('span', '', g.name), el('small', '', String(g.list.length)));
        d.append(s);
        d.addEventListener('toggle', () => {
          if (d.open && d.children.length === 1)
            d.append(
              ...g.list
                .slice()
                .sort((a, b) => last[b] - last[a])
                .slice(0, 200)
                .map(row)
            );
        });
        return d;
      })
    );
    if (box.firstElementChild) box.firstElementChild.open = true;
  }
  function setList(on) {
    asList = on;
    ui.list.hidden = !on;
    root.classList.toggle('is-list', on);
    ui.toggle.innerHTML = icon(on ? ICON.map : ICON.list);
    ui.toggle.setAttribute('aria-label', t(on ? 'brain_map' : 'brain_list'));
    if (on) drawList();
    else {
      resize();
      draw();
    }
    drawHits();
  }

  /* ---------- Aufbau ---------- */
  function hint(text) {
    ui.hint.textContent = text;
    ui.hint.hidden = !text;
  }
  function drawUnder() {
    root.style.setProperty('--br-dock', ui.dock.offsetHeight + 'px');
  }
  function build() {
    root = el('section', 'br');
    root.id = 'brain';
    root.hidden = true;
    root.setAttribute('aria-label', t('brain_title'));
    const canvas = el('canvas', 'br-canvas'),
      named = (b, k, d) => {
        b.innerHTML = icon(d);
        b.setAttribute('aria-label', t(k));
        return b;
      };
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', t('brain_map'));
    ui = {
      canvas,
      labels: el('div', 'br-labels'),
      head: el('header', 'br-head'),
      sub: el('p', 'br-sub'),
      dock: el('div', 'br-dock'),
      hits: el('div', 'br-hits'),
      list: el('div', 'br-list'),
      rail: el('div', 'br-rail'),
      marks: el('div', 'br-marks'),
      thumb: el('i', 'br-thumb'),
      when: el('b', 'br-when'),
      tray: el('div', 'br-tray'),
      trayText: el('span'),
      hint: el('p', 'br-hint'),
      card: el('div', 'br-card'),
      cardHead: el('div', 'br-card-head'),
      cardBody: el('div', 'br-card-body'),
      cardTitle: el('h3'),
      cardMeta: el('p'),
      cardDot: el('i', 'br-dot'),
      cardActs: el('div', 'br-acts')
    };
    ui.labels.setAttribute('aria-hidden', 'true');
    ui.toggle = named(
      btn('br-ic', '', () => {
        M.haptic('click');
        setList(!asList);
      }),
      'brain_list',
      ICON.list
    );
    const name = el('div', 'br-name');
    name.append(el('h2', '', t('brain_title')), ui.sub);
    ui.head.append(
      named(
        btn('br-ic', '', () => close()),
        'brain_close',
        ICON.back
      ),
      name,
      ui.toggle,
      named(
        btn('br-ic', '', () => editNote(null)),
        'brain_note_new',
        ICON.plus
      )
    );
    ui.marks.append(ui.thumb);
    const line = el('div', 'br-line');
    line.append(ui.marks);
    ui.rail.append(ui.when, line, ui.thumb);
    line.append(ui.thumb);
    ui.intoChat = btn('btn small', t('brain_into_chat'), () => useTray(false));
    ui.tray.append(
      ui.trayText,
      ui.intoChat,
      btn('btn small accent', t('brain_start_with'), () => useTray(true)),
      Object.assign(
        btn('br-x', '×', () => {
          tray.clear();
          drawTray();
          emphasise();
        }),
        { ariaLabel: t('btn_cancel') }
      )
    );
    const bar = el('div', 'br-bar'),
      field = el('label', 'br-field'),
      glyph = el('span', 'br-find');
    glyph.innerHTML = icon(ICON.find);
    ui.input = Object.assign(el('input'), {
      type: 'search',
      placeholder: t('brain_search_ph'),
      enterKeyHint: 'search',
      autocomplete: 'off'
    });
    ui.input.addEventListener('input', () => onQuery(ui.input.value));
    ui.input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        ui.input.blur();
        if (hits.length) select(hits[Math.max(0, hitAt)].i);
      }
    });
    ui.clear = named(
      btn('br-mic', '', e => {
        e.preventDefault();
        ui.input.value = '';
        onQuery('');
        fit(everything());
      }),
      'btn_cancel',
      ICON.x
    );
    ui.clear.hidden = true;
    const mic = micButton(s => {
      ui.input.value = s.replace(/[.!?…]+$/, '');
      onQuery(ui.input.value);
    });
    field.append(glyph, ui.input, ui.clear, ...(mic ? [mic] : []));
    ui.cube = named(
      btn('br-ic br-cube', '', () => {
        M.haptic('click');
        lean(!ui.cube.classList.contains('is-on'));
      }),
      'brain_depth',
      ICON.cube
    );
    bar.append(field, ui.cube);
    ui.dock.append(ui.hint, ui.hits, ui.tray, ui.rail, bar);
    const grip = el('span', 'br-grip'),
      top = el('div', 'br-card-top'),
      words = el('div', 'br-card-words');
    words.append(ui.cardTitle, ui.cardMeta);
    top.append(
      ui.cardDot,
      words,
      named(
        btn('br-ic', '', () => {
          closeCard();
          unselect();
        }),
        'popup_close',
        ICON.x
      )
    );
    ui.cardHead.append(grip, top, ui.cardActs);
    ui.card.append(ui.cardHead, ui.cardBody);
    for (const x of [ui.hits, ui.list, ui.rail, ui.tray, ui.hint, ui.card]) x.hidden = true;
    root.append(canvas, ui.labels, ui.list, ui.head, ui.dock, ui.card);
    document.body.append(root);
    let settle = 0;
    ui.hits.addEventListener(
      'scroll',
      () => {
        clearTimeout(settle);
        settle = setTimeout(() => {
          const w = ui.hits.firstElementChild?.offsetWidth + 8 || 1,
            k = M.clamp(Math.round(ui.hits.scrollLeft / w), 0, hits.length - 1);
          if (k === hitAt || k < 0) return;
          hitAt = k;
          dirtyTiles = true;
          M.haptic('tick');
          fly(
            frame(boxOf([hits[k].i]), W, H, {
              ...insets(),
              min: Math.min(cam.h, 26),
              max: 60,
              margin: 6,
              az: spr.az.target,
              pi: spr.pi.target
            })
          );
          draw();
        }, 90);
      },
      { passive: true }
    );
    cardSetup();
    railSetup();
    gestures(canvas);
    new ResizeObserver(resize).observe(root);
    new MutationObserver(() => {
      if (D) {
        readTheme();
        draw();
      }
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        cancelAnimationFrame(raf);
        raf = 0;
        subscribe(false);
      } else if (shown) {
        subscribe(true);
        reload();
        draw();
      }
    });
  }
  function resize() {
    if (!shown) return;
    const w = root.clientWidth,
      h = root.clientHeight;
    if (!w || !h) return;
    const change = Math.abs(h - H) > 2 || Math.abs(w - W) > 2;
    W = w;
    H = h;
    if (gl) gl.resize(W, H);
    drawUnder();
    if (card.id) setDetent(card.detent);
    dirtyTiles = true;
    if (change) {
      cancelAnimationFrame(raf);
      raf = 0;
      frameTick(performance.now());
    }
  }
  const subscribe = on => app().sendWs({ type: on ? 'brain:subscribe' : 'brain:unsubscribe' });

  async function load(fresh) {
    const d = await app().data('/brain?rev=' + rev + (fresh ? '&fresh=1' : ''));
    if (d.off) {
      hint(t('brain_off'));
      return false;
    }
    if (d.same) return true;
    if (!d.rev || !d.nodes) {
      hint(t('brain_indexing', { n: d.progress || 0 }));
      if (shown) setTimeout(() => shown && !D && load(false).then(ok => ok && D && enter()), 500);
      return false;
    }
    hint('');
    if (!d.nodes.id.length) {
      hint(t('brain_empty'));
      return false;
    }
    take(d);
    return true;
  }
  /** Nichts ausgewählt und Karte nicht bewegt: Dann soll alles im Bild bleiben, auch was neu dazukommt. */
  let moved = false;
  const reload = () =>
    load(false)
      .then(ok => {
        if (ok && D && gl && !moved && focus < 0 && !query && !asList) fit(everything());
      })
      .catch(() => {});
  function enter() {
    if (!gl || !D) return;
    const c = frame(boxOf(everything()), W, H, { ...insets(), margin: 1.8, max: 160 });
    put({ x: c.x, y: c.y, h: c.h * 1.07, az: 0, pi: 0 });
    fly(c);
    moved = false;
    settling = true;
    draw();
  }

  async function open({ node = '' } = {}) {
    if (!root) build();
    clearTimeout(releaseTimer);
    if (!shown) {
      shown = true;
      root.hidden = false;
      document.body.classList.add('brain-open');
      app().onBrain?.(true);
      W = root.clientWidth;
      H = root.clientHeight;
      if (!gl) {
        try {
          gl = G.createRenderer(ui.canvas);
        } catch (e) {
          console.warn('[brain]', e);
        }
        if (gl) {
          let lostAt = 0;
          gl.onRestored = () => {
            if (Date.now() - lostAt < 30000) {
              setList(true);
              return;
            }
            lostAt = Date.now();
            readTheme();
            gl.resize(W, H);
            dirtyTiles = dirtyLines = true;
            draw();
          };
        } else setList(true);
      }
      gl?.resize(W, H);
      if (!M.calm()) root.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
    }
    subscribe(true);
    if (D) {
      readTheme();
      Ec.fill(0);
      bornAt = performance.now();
      retime();
      enter();
    }
    drawTray();
    syncTime();
    drawUnder();
    try {
      const had = !!D;
      const ok = await load(true);
      if (ok && D && !had) enter();
      if (asList && D) drawList();
    } catch (e) {
      app().error(e);
    }
    if (node && idx.has(node)) select(idx.get(node));
  }
  function close() {
    if (!shown) return;
    shown = false;
    cancelAnimationFrame(raf);
    raf = 0;
    ui.input.blur();
    if (global.DeckVoice?.run?.opts?.target === 'callback') global.DeckVoice.finish();
    closeCard(true);
    focus = -1;
    stack = [];
    connectFrom = null;
    hint('');
    if (query) {
      ui.input.value = '';
      onQuery('');
    }
    timeShift = 0;
    subscribe(false);
    document.body.classList.remove('brain-open');
    app().onBrain?.(false);
    root.hidden = true;
    // Grafikspeicher erst nach einer Minute freigeben: Wer gleich zurückkommt, soll nicht warten.
    releaseTimer = setTimeout(() => {
      if (shown || !gl) return;
      gl.release();
      gl = null;
      const c = el('canvas', 'br-canvas');
      ui.canvas.replaceWith(c);
      ui.canvas = c;
      gestures(c);
    }, 60000);
  }
  /** Zurück: Karte, Auswahl, Suche, Kippen, dann das Gehirn selbst. */
  function back() {
    if (!shown) return false;
    if (connectFrom) {
      connectFrom = null;
      hint('');
      return true;
    }
    if (focus >= 0 && stack.length) {
      const i = idx.get(stack.pop());
      if (i !== undefined) {
        select(i, { from: true, keepCard: true });
        return true;
      }
    }
    if (cardOpen()) {
      closeCard();
      unselect();
      return true;
    }
    if (focus >= 0) {
      unselect();
      return true;
    }
    if (query) {
      ui.input.value = '';
      onQuery('');
      fit(everything());
      return true;
    }
    if (ui.cube.classList.contains('is-on')) {
      lean(false);
      return true;
    }
    if (asList && gl) {
      setList(false);
      return true;
    }
    if (doubleTap.last) {
      doubleTap.last = null;
      moved = false;
      fit(everything());
      return true;
    }
    close();
    return true;
  }

  function onMessage(m) {
    if (!shown) return;
    if (m.type === 'brain:rev') {
      if (m.rev !== rev) reload();
      return;
    }
    if (m.type !== 'brain:live' || !D) return;
    const now = Date.now();
    for (const l of m.live) {
      const s = idx.get(l.s),
        f = idx.get(l.f);
      if (s === undefined || f === undefined) continue;
      last[f] = Math.max(last[f], Math.min(l.t, now));
      last[s] = Math.max(last[s], Math.min(l.t, now));
      live = live.filter(x => x.f !== f || x.s !== s);
      live.push({ s, f, at: performance.now() });
      ui.sub.textContent = t('brain_live', { name: app().getAgents()[D.nodes.agent[s]]?.name || '', file: D.nodes.label[f] });
      clearTimeout(onMessage.t);
      onMessage.t = setTimeout(() => {
        if (D)
          ui.sub.textContent = t('brain_count', { n: n.toLocaleString(), p: groups.filter(x => !x.id.startsWith('_')).length });
      }, 6000);
    }
    if (live.length > 40) live.splice(0, live.length - 40);
    if (!timeShift) retime();
    else draw();
  }

  global.DeckBrain = {
    open,
    close,
    back,
    onMessage,
    get isOpen() {
      return shown;
    },
    // nur für Messungen
    debug: {
      stat,
      cam,
      get data() {
        return D;
      },
      get focus() {
        return focus;
      },
      get tilt() {
        return V?.tilt;
      },
      at: i => {
        const v = makeView(cam, W, H);
        return project(v, X[i], Y[i], Zc[i] * v.depth);
      },
      lean,
      redraw: () => {
        dirtyTiles = dirtyLines = true;
        cancelAnimationFrame(raf);
        raf = 0;
        frameTick(performance.now());
      },
      feed: d => {
        take(d);
        enter();
      }
    }
  };
})(window);
