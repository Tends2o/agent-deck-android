'use strict';
// Lokale Modelle: laden, wählen, aktuell halten. Wird erst beim ersten Öffnen geladen.
(function (global) {
  const app = () => global.DeckApp,
    M = global.DeckMotion;
  const t = (k, v) => app().t(k, v);
  const api = (p, o) => app().data('/local' + p, o),
    send = (method, p, b) => api(p, { method, ...(b === undefined ? {} : { body: JSON.stringify(b) }) });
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
  const icon = (d, s = 20) =>
    `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICON = {
    back: '<path d="M15 5l-7 7 7 7"/>',
    check: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 3.5V8h-4.5"/>',
    find: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>',
    wave: '<path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 10.5v3"/>'
  };
  const TABS = [
    ['chat', 'lo_t_chat'],
    ['listen', 'lo_t_listen'],
    ['speak', 'lo_t_speak'],
    ['embed', 'lo_t_embed']
  ];
  const STARTER = ['lfm3-1.7b', 'parakeet-v3', 'supertonic-3'];
  const num = (n, d = 1) => n.toLocaleString(global.DeckI18n?.getLocale?.() || undefined, { maximumFractionDigits: d });
  const words = tokens => num(tokens * 0.7, 0); // ein Wort sind im Schnitt anderthalb Bausteine
  const size = b => (b >= 1e9 ? `${num(b / 1e9)} GB` : `${num(Math.max(1, b / 1e6), 0)} MB`);
  const name = m => m.name || m.title || m.id;

  let root,
    ui,
    shown = false,
    V = null,
    tab = 'chat',
    hits = null,
    query = '',
    asking = 0,
    soon = 0,
    checked = 0,
    openSheet = null;

  /* ---------- Aufbau ---------- */
  function build() {
    root = el('section', 'lo');
    root.hidden = true;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', t('lo_title'));
    const head = el('header', 'lo-head'),
      words = el('div', 'lo-name');
    ui = {
      back: btn('lo-ic', undefined, () => back()),
      check: btn('lo-ic', undefined, () => look(true)),
      sub: el('p', '', ''),
      body: el('div', 'lo-body'),
      col: el('div', 'lo-col')
    };
    ui.back.innerHTML = icon(ICON.back);
    ui.back.setAttribute('aria-label', t('lo_back'));
    ui.check.innerHTML = icon(ICON.check);
    ui.check.setAttribute('aria-label', t('lo_check'));
    ui.check.title = t('lo_check');
    words.append(el('h2', '', t('lo_title')), ui.sub);
    head.append(ui.back, words, ui.check);
    ui.top = el('div');
    ui.mine = el('div');
    ui.seg = el('div', 'lo-seg');
    ui.seg.setAttribute('role', 'tablist');
    ui.find = el('label', 'lo-find');
    ui.find.innerHTML = icon(ICON.find, 18);
    ui.input = Object.assign(el('input'), { type: 'search', autocomplete: 'off', spellcheck: false, enterKeyHint: 'search' });
    ui.find.append(ui.input);
    let wait = 0;
    ui.input.addEventListener('input', () => {
      clearTimeout(wait);
      wait = setTimeout(search, 420);
    });
    ui.input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        clearTimeout(wait);
        search();
        ui.input.blur();
      }
    });
    ui.list = el('div');
    ui.engines = el('div');
    ui.others = el('div');
    ui.col.append(ui.top, ui.mine, heading('lo_get_h'), ui.seg, ui.find, ui.list, ui.engines, ui.others);
    ui.body.append(ui.col);
    root.append(head, ui.body);
    document.body.append(root);
  }
  const heading = (key, action, on) => {
    const h = el('div', 'lo-h');
    h.append(el('span', '', t(key)));
    if (action) h.append(btn('', t(action), on));
    return h;
  };
  function row({ title, sub, bad, warn, side, bar, get, on, stop }) {
    const r = on ? btn('lo-row', undefined, on) : el('div', 'lo-row'),
      words = el('span', 'lo-t');
    words.append(el('b', '', title));
    if (sub) words.append(el('small', bad ? 'is-bad' : warn ? 'is-warn' : '', sub));
    if (bar !== undefined) {
      const b = el('span', 'lo-bar'),
        i = el('i');
      i.style.transform = `scaleX(${bar})`;
      b.append(i);
      words.append(b);
      r.bar = i;
      r.words = words.querySelector('small');
    }
    r.append(words);
    if (side) r.append(el('span', 'lo-side', side));
    // Ein Knopf in einem Knopf ist nicht erlaubt: Dann ist die Zeile ein einfacher Kasten.
    if (get) {
      const g = btn('lo-get' + (stop ? ' is-stop' : ''), get[0], e => {
        e.stopPropagation();
        M.haptic('click');
        get[1](g);
      });
      if (on) {
        const box = el('div', 'lo-row');
        r.className = '';
        r.style.cssText = 'flex:1;min-width:0;text-align:left;padding:0;min-height:44px;display:flex;align-items:center';
        box.append(r, g);
        box.bar = r.bar;
        box.words = r.words;
        return box;
      }
      r.append(g);
    }
    return r;
  }

  /* ---------- Texte ---------- */
  const taskWord = k =>
    t({ chat: 'lo_t_chat', listen: 'lo_t_listen', speak: 'lo_t_speak', embed: 'lo_t_embed', rerank: 'lo_t_embed' }[k]);
  const noteOf = m => (m.note ? t('lo_n_' + m.note) : '');
  const ERR = {
    memory: 'lo_e_memory',
    killed: 'lo_e_memory',
    space: 'lo_e_space',
    offline: 'lo_e_network',
    busy: 'lo_e_network',
    network: 'lo_e_network',
    checksum: 'lo_e_network',
    nomodel: 'lo_e_nomodel',
    gated: 'lo_e_gated',
    kind: 'lo_e_kind',
    arch: 'lo_unsupported_long',
    failed: 'lo_e_other'
  };
  const errText = e =>
    ERR[e?.code] ? t(ERR[e.code], { need: size(e.need || 0), free: size(e.free || 0) }) : e?.message || t('lo_e_other');
  function stageText(j) {
    if (j.state === 'waiting') return t('lo_s_wait');
    if (j.state === 'paused') return t('lo_s_paused');
    if (j.state === 'failed') return errText(j.error);
    const s = j.stage.replace('engine-', ''),
      load = s === 'download' && j.total ? `${size(j.done)} / ${size(j.total)}` : '';
    if (j.stage.startsWith('engine-')) return [t('lo_s_engine', { name: j.note || '' }), load].filter(Boolean).join(' · ');
    return (
      load ||
      t({ unpack: 'lo_s_unpack', check: 'lo_s_try', try: 'lo_s_try', models: 'lo_s_models' }[s] || 'lo_s_look', {
        name: j.note || ''
      })
    );
  }
  const part = j =>
    (j.stage.endsWith('download') || j.stage === 'unpack') && j.total
      ? Math.min(1, j.done / j.total)
      : ['unpack', 'check', 'try', 'models'].includes(j.stage.replace('engine-', ''))
        ? 1
        : 0;
  const jobOf = id => V.jobs.find(j => j.id === 'model:' + id && j.state !== 'cancelled');

  function jobRow(j, title) {
    const live = ['waiting', 'working'].includes(j.state),
      again = () => start(j.want);
    const r = row({
      title,
      sub: stageText(j),
      bad: j.state === 'failed',
      bar: live || j.state === 'paused' ? part(j) : undefined,
      stop: live,
      get:
        j.state === 'done'
          ? undefined
          : live
            ? [t('lo_stop'), () => stop(j)]
            : [t(j.state === 'paused' ? 'lo_go_on' : 'lo_again'), again],
      on: j.state === 'failed' ? () => failed(j, title, again) : undefined
    });
    r.dataset.job = j.id;
    return r;
  }

  /* ---------- Zeichnen ---------- */
  function draw() {
    if (!shown || !V) return;
    const used = V.models.reduce((n, m) => n + m.size, 0);
    ui.sub.textContent = V.models.length
      ? t('lo_sum', { n: V.models.length, used: size(used), free: size(V.storage.free) })
      : t('lo_free', { free: size(V.storage.free) });
    drawTop();
    drawMine();
    drawSeg();
    drawList();
    drawEngines();
    drawOthers();
  }
  const ready = () => ['chat', 'listen', 'speak'].every(k => V.models.some(m => m.task === k && m.checked?.ok !== false));
  function drawTop() {
    ui.top.replaceChildren();
    if (ready()) {
      const b = btn('lo-talk', undefined, () => app().openTalk()),
        w = el('span');
      b.innerHTML = icon(ICON.wave, 30);
      w.append(
        el('b', '', t('lo_talk')),
        el('small', '', t('lo_talk_sub', { name: name(V.models.find(m => m.id === V.defaults.talk) || {}) }))
      );
      b.append(w);
      ui.top.append(b);
      return;
    }
    const set = STARTER.map(id => V.shelf.find(m => m.id === id)).filter(Boolean),
      left = set.filter(m => !V.models.some(x => x.task === m.task && x.checked?.ok !== false)),
      sum = left.reduce((n, m) => n + m.size, 0);
    if (!left.length || left.some(m => jobOf(m.id))) return;
    const box = el('div', 'lo-start'),
      ul = el('ul');
    box.append(el('h3', '', t('lo_start_h')), el('p', '', t('lo_start_p')));
    for (const m of left) {
      const li = el('li');
      li.append(el('b', '', taskWord(m.task)), el('small', '', `${m.name} · ${size(m.size)}`));
      ul.append(li);
    }
    box.append(
      ul,
      btn('btn accent', t('lo_start_go', { size: size(sum) }), async e => {
        e.currentTarget.disabled = true;
        M.haptic('confirm');
        for (const m of left) await start({ id: m.id });
      })
    );
    ui.top.append(box);
  }
  function drawMine() {
    ui.mine.replaceChildren();
    const extra = V.jobs.filter(
      j => j.kind === 'model' && j.state !== 'cancelled' && j.state !== 'done' && !V.models.some(m => 'model:' + m.id === j.id)
    );
    if (!V.models.length && !extra.length) return;
    const box = el('div');
    for (const j of extra) box.append(jobRow(j, j.name));
    const order = m => ['chat', 'listen', 'speak', 'embed', 'rerank'].indexOf(m.task) * 2 + (V.defaults[m.task] === m.id ? 0 : 1);
    for (const m of [...V.models].sort((a, b) => order(a) - order(b))) {
      const busy = jobOf(m.id);
      if (busy && ['waiting', 'working'].includes(busy.state)) {
        box.append(jobRow(busy, name(m)));
        continue;
      }
      const is = V.defaults[m.task] === m.id,
        many = V.models.filter(x => x.task === m.task).length > 1,
        on = [V.running, V.hearing].some(r => r?.model === m.id),
        bad = m.checked?.ok === false;
      box.append(
        row({
          title: name(m),
          bad,
          sub: bad
            ? errText({ code: m.checked.error, message: m.checked.message })
            : [
                taskWord(m.task),
                m.outdated ? t('lo_newer') : '',
                on ? t('lo_loaded') : m.checked?.speed ? t('lo_speed', { n: words(m.checked.speed) }) : ''
              ]
                .filter(Boolean)
                .join(' · '),
          side: is && many ? t('lo_default') : size(m.size),
          on: () => modelSheet(m.id)
        })
      );
    }
    ui.mine.append(heading('lo_mine_h'), box);
  }
  function drawSeg() {
    ui.seg.replaceChildren(
      ...TABS.map(([k, key]) => {
        const b = btn(k === tab ? 'is-on' : '', t(key), () => {
          if (tab === k) return;
          M.haptic('tick');
          tab = k;
          hits = null;
          query = '';
          ui.input.value = '';
          drawSeg();
          drawList();
        });
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', String(k === tab));
        return b;
      })
    );
    ui.input.placeholder = t(tab === 'listen' || tab === 'speak' ? 'lo_find_voice' : 'lo_find');
    ui.input.setAttribute('aria-label', ui.input.placeholder);
  }
  function drawList() {
    const box = el('div');
    if (query) {
      if (!hits) box.append(el('p', 'lo-none', t('lo_searching')));
      else if (hits.error) box.append(el('p', 'lo-none', errText(hits.error)));
      else if (!hits.length) box.append(el('p', 'lo-none', t('lo_nothing')));
      else for (const h of hits) box.append(hitRow(h));
    } else {
      const mine = global.DeckI18n?.getEffectiveLang?.() || 'en';
      const list = V.shelf.filter(
        m => (tab === 'embed' ? ['embed', 'rerank'].includes(m.task) : m.task === tab) && !m.installed && !jobOf(m.id)
      );
      for (const m of list) {
        const other = m.langs?.length && !m.langs.includes(mine);
        box.append(
          row({
            title: m.name,
            sub:
              [noteOf(m), other ? t('lo_langs', { list: m.langs.slice(0, 6).join(', ') }) : ''].filter(Boolean).join(' · ') +
              (m.fit === 'tight' ? ` · ${t('lo_tight')}` : ''),
            get: m.fit === 'no' ? undefined : [size(m.size), () => start({ id: m.id })],
            side: m.fit === 'no' ? t('lo_toobig') : undefined
          })
        );
      }
      if (!list.length) box.append(el('p', 'lo-none', t('lo_allhere')));
    }
    ui.list.replaceChildren(box);
  }
  function hitRow(h) {
    const have = h.installed,
      blocked = h.supported === false ? t('lo_unsupported') : h.gated ? t('lo_e_gated') : '';
    return row({
      title: h.title,
      sub: [h.by, h.downloads ? t('lo_loads', { n: num(h.downloads, 0) }) : '', blocked, h.fit === 'tight' ? t('lo_tight') : '']
        .filter(Boolean)
        .join(' · '),
      side: have ? t('lo_have') : blocked || h.fit === 'no' ? (h.fit === 'no' ? t('lo_toobig') : size(h.size)) : undefined,
      get:
        have || blocked || h.fit === 'no'
          ? undefined
          : [(h.about ? '≈ ' : '') + size(h.size), g => (h.asset ? start({ asset: h.asset, tag: h.tag }) : repoSheet(h.repo, g))]
    });
  }
  function drawEngines() {
    const box = el('div');
    for (const e of V.engines) {
      const j = V.jobs.find(x => x.id === 'engine:' + e.id && x.state !== 'done' && x.state !== 'cancelled');
      if (j && ['working', 'waiting'].includes(j.state)) {
        box.append(jobRow(j, e.name));
        continue;
      }
      const state =
        j?.state === 'failed'
          ? errText(j.error)
          : !e.version
            ? t('lo_en_later')
            : e.held
              ? t('lo_en_held', { v: e.held.version })
              : e.update
                ? t('lo_en_new', { v: e.latest.version })
                : `${e.version} · ${size(e.size)}`;
      box.append(
        row({
          title: e.name,
          sub: state,
          bad: j?.state === 'failed',
          warn: !!e.held,
          side: e.version && e.latest && !e.update && !e.held ? t('lo_en_fresh') : undefined,
          get: e.update && !e.held ? [t('lo_update'), () => engine(e.id)] : undefined,
          on: () => engineSheet(e.id)
        })
      );
    }
    for (const p of V.problems) box.append(row({ title: p.file || p.id || 'recipe', sub: p.message, bad: true }));
    ui.engines.replaceChildren(
      heading('lo_en_h', 'lo_en_add', () => addSheet()),
      box
    );
  }
  function drawOthers() {
    const url = `${global.location.origin}${V.base}`;
    const box = el('div');
    box.append(row({ title: t('lo_api'), sub: url, on: () => apiSheet(url) }));
    ui.others.replaceChildren(heading('lo_api_h'), box);
  }

  /* ---------- Handeln ---------- */
  const guard = async fn => {
    try {
      return await fn();
    } catch (e) {
      app().error(e);
      return null;
    }
  };
  const start = want =>
    guard(async () => {
      const j = await send('POST', '/models', want);
      merge(j);
      draw();
    });
  const stop = j =>
    guard(async () => {
      await send('DELETE', '/jobs?id=' + encodeURIComponent(j.id));
      await load();
    });
  const engine = (id, force) =>
    guard(async () => {
      merge(await send('POST', '/engines/' + encodeURIComponent(id), force ? { force: true } : {}));
      draw();
    });
  function merge(j) {
    const i = V.jobs.findIndex(x => x.id === j.id);
    if (i < 0) V.jobs.push(j);
    else V.jobs[i] = j;
  }
  async function load() {
    const v = await guard(() => api('/'));
    if (v) {
      V = v;
      draw();
      openSheet?.();
    }
  }
  async function look(fresh = false) {
    if (!V) return;
    ui.check.disabled = true;
    const r = await guard(() => send('POST', '/check', { fresh }));
    ui.check.disabled = false;
    checked = Date.now();
    if (!r) return;
    V = r.view;
    draw();
    if (fresh)
      app().toast(
        r.failed.length
          ? errText(r.failed[0])
          : V.engines.some(e => e.update) || V.models.some(m => m.outdated)
            ? t('lo_found')
            : t('lo_fresh')
      );
  }
  async function search() {
    const q = ui.input.value.trim();
    if (q === query && hits) return;
    query = q;
    hits = null;
    drawList();
    if (!q) return;
    const n = ++asking,
      at = tab;
    try {
      const r = await api(`/search?task=${at}&q=${encodeURIComponent(q)}`);
      if (n === asking) hits = r.hits;
    } catch (e) {
      if (n === asking) hits = Object.assign([], { error: e });
    }
    if (n === asking && query === q) drawList();
  }

  /* ---------- Blätter ---------- */
  function sheet(title, fill) {
    app().modal(title, '<div class="lo-sheet"></div>');
    const box = document.querySelector('#modal-body .lo-sheet'),
      alive = () => box.isConnected && document.querySelector('#modal').open;
    const paint = () => {
      if (!alive()) {
        openSheet = null;
        return;
      }
      box.replaceChildren();
      if (fill(box) === false) app().closeModal();
    };
    openSheet = paint;
    paint();
    return box;
  }
  const facts = list => {
    const d = el('dl', 'lo-facts');
    for (const [k, v] of list) if (v) d.append(el('dt', '', k), el('dd', '', v));
    return d;
  };
  const toggle = (title, sub, on, change) => {
    const l = el('label', 'toggle-row'),
      s = el('span', '', title),
      c = Object.assign(el('input'), { type: 'checkbox', checked: on });
    if (sub) s.append(el('small', '', sub));
    c.addEventListener('change', () => change(c.checked));
    l.append(s, c);
    return l;
  };
  const patch = (id, b) =>
    guard(async () => {
      await send('PATCH', '/models/' + encodeURIComponent(id), b);
      await load();
    });

  function modelSheet(id) {
    let answer = '';
    sheet(name(V.models.find(m => m.id === id)), box => {
      const m = V.models.find(x => x.id === id);
      if (!m) return false;
      const e = V.engines.find(x => x.id === m.engine),
        k = m.checked,
        many = V.models.filter(x => x.task === m.task).length > 1;
      if (k?.ok === false) {
        box.append(el('p', '', errText({ code: k.error, message: k.message })));
        if (k.detail) box.append(el('pre', '', k.detail));
      }
      box.append(
        facts([
          [t('lo_f_task'), taskWord(m.task) + (m.vision ? ` · ${t('lo_f_eyes')}` : '')],
          [t('lo_f_size'), size(m.size)],
          [t('lo_f_engine'), e ? `${e.name} ${e.version}` : m.engine],
          [t('lo_f_speed'), k?.speed ? t('lo_speed', { n: words(k.speed) }) : ''],
          [t('lo_f_langs'), m.langs?.length ? m.langs.join(', ') : ''],
          [t('lo_f_license'), m.license]
        ])
      );
      if (answer) box.append(el('p', '', answer));
      if (many)
        box.append(
          toggle(t('lo_as_default'), t('lo_as_default_sub', { task: taskWord(m.task) }), V.defaults[m.task] === m.id, on => {
            if (on) patch(id, { default: true });
            else openSheet();
          })
        );
      if (m.task === 'chat') {
        if (V.models.filter(x => x.task === 'chat').length > 1)
          box.append(
            toggle(t('lo_as_talk'), '', V.defaults.talk === m.id, on => {
              if (on) patch(id, { talk: true });
              else openSheet();
            })
          );
        box.append(toggle(t('lo_think'), t('lo_think_sub'), !!m.think, on => patch(id, { think: on })));
        box.append(
          btn('btn accent', t('lo_chat'), () => {
            app().closeModal();
            close();
            app().startLocal(m.id);
          })
        );
      }
      const pair = el('div', 'lo-pair');
      pair.append(
        btn('btn', t(m.outdated ? 'lo_renew' : 'lo_try'), async ev => {
          const b = ev.currentTarget;
          b.disabled = true;
          if (m.outdated) {
            app().closeModal();
            start(
              m.source.type === 'hf'
                ? { id: m.id, repo: m.source.repo, file: m.source.file }
                : { id: m.id, asset: m.source.asset, tag: m.source.tag }
            );
            return;
          }
          if (m.task === 'speak') {
            await guard(() => play(t('lo_hello'), m.id));
            b.disabled = false;
            return;
          }
          const r = await guard(() =>
            app().data(`/local/models/${encodeURIComponent(id)}/try`, {
              method: 'POST',
              body: '{}',
              signal: AbortSignal.timeout(180000)
            })
          );
          if (r?.ok)
            answer = r.speed
              ? t('lo_tried', { n: words(r.speed) })
              : t('lo_tried_ok', { s: num((r.took || r.load || 0) / 1000) });
          else answer = '';
          await load();
        }),
        btn('btn lo-del', t('lo_delete'), ev => {
          const b = ev.currentTarget;
          if (!b.dataset.sure) {
            b.dataset.sure = '1';
            b.textContent = t('lo_delete_sure', { size: size(m.size) });
            return;
          }
          app().closeModal();
          guard(async () => {
            await send('DELETE', '/models/' + encodeURIComponent(id));
            await load();
          });
        })
      );
      box.append(pair);
      return true;
    });
  }
  let audio = null;
  async function play(text, model) {
    const r = await app().api('/local/speak', {
        method: 'POST',
        body: JSON.stringify({ text, model }),
        signal: AbortSignal.timeout(60000)
      }),
      url = URL.createObjectURL(await r.blob());
    audio?.pause();
    audio = new Audio(url);
    audio.onended = () => URL.revokeObjectURL(url);
    await audio.play();
  }
  function repoSheet(repo) {
    let R = null,
      bad = null,
      all = false;
    api('/repo?name=' + encodeURIComponent(repo)).then(
      r => {
        R = r;
        openSheet?.();
      },
      e => {
        bad = e;
        openSheet?.();
      }
    );
    sheet(repo.split('/')[1], box => {
      if (bad) {
        box.append(el('p', '', errText(bad)));
        return;
      }
      if (!R) {
        box.append(el('p', '', t('lo_searching')));
        return;
      }
      box.append(
        facts([
          [t('lo_f_by'), repo.split('/')[0]],
          [t('lo_f_arch'), R.arch],
          [t('lo_f_license'), R.license]
        ])
      );
      if (R.supported === false) {
        box.append(el('p', '', t('lo_unsupported_long')));
        return;
      }
      const files = R.files.filter(f => f.fit !== 'no'),
        list = el('div', 'lo-files');
      if (!files.length) box.append(el('p', '', t('lo_nofit')));
      for (const f of all ? files : files.slice(0, 4))
        list.append(
          row({
            title: f.quant || f.name.split('/').at(-1),
            sub: [f.best ? t('lo_bestfile') : '', f.fit === 'tight' ? t('lo_tight') : ''].filter(Boolean).join(' · '),
            get: [
              size(f.size),
              () => {
                app().closeModal();
                start({ repo, file: f.name, ...(R.mmproj ? { mmproj: R.mmproj.name } : {}) });
              }
            ]
          })
        );
      if (!all && files.length > 4)
        list.append(
          btn('btn', t('lo_more', { n: files.length - 4 }), () => {
            all = true;
            openSheet();
          })
        );
      box.append(list);
    });
  }
  function engineSheet(id) {
    sheet(V.engines.find(e => e.id === id)?.name || id, box => {
      const e = V.engines.find(x => x.id === id);
      if (!e) return false;
      if (e.held) box.append(el('p', '', t('lo_en_held_long', { v: e.held.version, names: (e.held.models || []).join(', ') })));
      box.append(
        facts([
          [t('lo_f_version'), e.version || '—'],
          [t('lo_f_latest'), e.latest?.version || ''],
          [t('lo_f_before'), e.previous],
          [t('lo_f_size'), e.size ? size(e.size) : ''],
          [t('lo_f_reads'), (e.formats || []).join(', ')],
          [t('lo_f_license'), e.license]
        ]),
        el('p', '', t('lo_en_how'))
      );
      if (e.held)
        box.append(
          btn('btn', t('lo_en_force', { v: e.held.version }), () => {
            app().closeModal();
            engine(id, true);
          })
        );
      else if (e.update || !e.version)
        box.append(
          btn('btn accent', t(e.version ? 'lo_update' : 'lo_install'), () => {
            app().closeModal();
            engine(id);
          })
        );
      if (e.previous)
        box.append(
          btn('btn', t('lo_en_back', { v: e.previous }), () =>
            guard(async () => {
              await send('POST', `/engines/${encodeURIComponent(id)}/back`, {});
              app().toast(t('lo_en_backed', { v: e.previous }));
              await load();
            })
          )
        );
      box.append(btn('btn', t('lo_en_recipe'), () => recipeSheet(id)));
      if (e.version || e.custom)
        box.append(
          btn('btn lo-del', t('lo_delete'), ev => {
            const b = ev.currentTarget;
            if (!b.dataset.sure) {
              b.dataset.sure = '1';
              b.textContent = t('lo_delete_sure', { size: size(e.size) });
              return;
            }
            app().closeModal();
            guard(async () => {
              await send('DELETE', (e.custom ? '/recipes/' : '/engines/') + encodeURIComponent(id));
              await load();
            });
          })
        );
      return true;
    });
  }
  async function recipeSheet(id, draft) {
    const r = draft || (await guard(() => api('/recipes/' + encodeURIComponent(id))));
    if (!r) return;
    openSheet = null;
    app().modal(t('lo_en_recipe'), '<div class="lo-sheet"></div>');
    const box = document.querySelector('#modal-body .lo-sheet'),
      area = Object.assign(el('textarea'), { value: JSON.stringify(r, null, 2), spellcheck: false }),
      bad = el('p', '', t('lo_en_recipe_p'));
    box.append(
      bad,
      area,
      btn('btn accent', t('lo_en_save'), async () => {
        try {
          const o = await send('POST', '/recipes', JSON.parse(area.value));
          app().closeModal();
          await look(false);
          await engine(o.id);
        } catch (e) {
          bad.textContent = e.message;
          bad.style.color = 'var(--crimson-text)';
        }
      })
    );
  }
  function addSheet() {
    app().modal(t('lo_en_add_h'), '<div class="lo-sheet"></div>');
    openSheet = null;
    const box = document.querySelector('#modal-body .lo-sheet'),
      field = el('label', 'form-field', t('lo_en_repo')),
      input = Object.assign(el('input'), { placeholder: 'owner/name', autocapitalize: 'off', spellcheck: false }),
      info = el('p', '', t('lo_en_add_p')),
      more = el('div', 'lo-sheet');
    field.append(input);
    const go = btn('btn accent', t('lo_en_look'), async () => {
      go.disabled = true;
      more.replaceChildren();
      try {
        const d = await send('POST', '/draft', { repo: input.value });
        info.textContent =
          !d.about || d.about.toLowerCase().startsWith(d.name.toLowerCase()) ? d.about || d.name : `${d.name}: ${d.about}`;
        go.classList.remove('accent');
        if (d.known) {
          more.append(
            el('p', '', t('lo_en_known')),
            btn('btn', V.engines.find(e => e.id === d.known)?.name || d.known, () => engineSheet(d.known))
          );
          return;
        }
        if (!d.recipe) {
          more.append(el('p', '', t('lo_en_nobuild')));
          return;
        }
        more.append(
          facts([
            [t('lo_f_latest'), d.files[0].tag],
            [t('lo_f_file'), d.files[0].name],
            [t('lo_f_size'), size(d.files[0].size)]
          ]),
          el('p', '', t('lo_en_agent_p')),
          btn('btn accent', t('lo_en_agent'), () => {
            app().closeModal();
            close();
            app().newSession('claude', null, { draft: () => t('lo_en_task', { repo: d.repo }) });
          }),
          btn('btn', t('lo_en_self'), () => recipeSheet(d.recipe.id, d.recipe))
        );
      } catch (e) {
        info.textContent = errText(e);
      } finally {
        go.disabled = false;
      }
    });
    box.append(info, field, go, more);
  }
  function apiSheet(url) {
    let key = '';
    api('/key').then(
      r => {
        key = r.key;
        openSheet?.();
      },
      e => app().error(e)
    );
    sheet(t('lo_api_h'), box => {
      box.append(
        el('p', '', t('lo_api_p')),
        facts([
          [t('lo_f_url'), url],
          [t('lo_f_key'), key ? key.slice(0, 10) + '…' + key.slice(-4) : '…']
        ])
      );
      const pair = el('div', 'lo-pair');
      pair.append(
        btn('btn', t('lo_copy_url'), () => app().copy(url)),
        btn('btn', t('lo_copy_key'), () => key && app().copy(key))
      );
      box.append(pair, el('pre', '', 'deck-models list\ndeck-models ask "…"\ndeck-models listen a.wav'));
      box.append(
        btn('btn', t('lo_newkey'), () =>
          guard(async () => {
            key = (await send('POST', '/key', {})).key;
            openSheet();
            app().toast(t('lo_newkey_done'));
          })
        )
      );
    });
  }
  function failed(j, title, again) {
    sheet(title, box => {
      box.append(el('p', '', errText(j.error)));
      if (j.error?.models?.length) box.append(el('p', '', j.error.models.join(', ')));
      if (j.error?.detail) box.append(el('pre', '', j.error.detail));
      const pair = el('div', 'lo-pair');
      pair.append(
        btn('btn', t('lo_dismiss'), () => {
          app().closeModal();
          stop(j);
        }),
        btn('btn accent', t('lo_again'), () => {
          app().closeModal();
          if (j.kind === 'engine') engine(j.id.slice(7));
          else again();
        })
      );
      box.append(pair);
    });
  }

  /* ---------- Öffnen, Schließen, Nachrichten ---------- */
  async function open({ task } = {}) {
    if (!root) build();
    if (task) tab = task === 'rerank' ? 'embed' : task;
    if (!shown) {
      shown = true;
      root.hidden = false;
      document.body.classList.add('local-open');
      app().onBrain?.(true);
    }
    draw();
    await load();
    if (Date.now() - checked > 1800e3) look(false);
  }
  function close() {
    if (!shown) return;
    shown = false;
    root.hidden = true;
    openSheet = null;
    audio?.pause();
    document.body.classList.remove('local-open');
    app().onBrain?.(false);
  }
  function back() {
    if (!shown) return false;
    if (query) {
      ui.input.value = '';
      query = '';
      hits = null;
      drawList();
      return true;
    }
    close();
    return true;
  }
  function onMessage(m) {
    if (!shown) return;
    if (m.type === 'local:job' && V) {
      merge(m.job);
      const r = root.querySelector(`[data-job="${CSS.escape(m.job.id)}"]`);
      if (r?.bar && r.words) {
        r.bar.style.transform = `scaleX(${part(m.job)})`;
        r.words.textContent = stageText(m.job);
      } else draw();
      return;
    }
    clearTimeout(soon);
    soon = setTimeout(load, 160);
  }
  global.DeckLocal = {
    open,
    close,
    back,
    onMessage,
    get isOpen() {
      return shown;
    }
  };
})(window);
