'use strict';
// Claude in der App: Entscheidungskarten, Füllstand der Unterhaltung, Aufgaben-Werkzeuge, Befehlssuche.
// Alles hier stützt sich auf den Deck Link (server/link.mjs); ohne ihn bleibt die einfache Darstellung.
(function (global) {
  const doc = global.document;
  const links = new Map(); // Sitzung → Stand der Leitung
  const drafts = new Map(); // Frage/Plan → angefangene Antwort, überlebt Neuzeichnen und Schließen
  const commandLists = new Map();
  const TIDY_TOKENS = 150000;
  const APPEAR_GUARD_MS = 350; // Eine Karte, die unter dem Finger auftaucht, nimmt den Tipp nicht an

  const app = () => global.DeckApp || {};
  const chat = () => global.DeckChat || {};
  const store = () => global.DeckChatStore;
  const t = (k, v) => (app().t ? app().t(k, v) : k);
  const esc = v => (app().esc ? app().esc(v) : String(v ?? ''));
  const haptic = kind => global.DeckMotion?.haptic(kind);
  const $ = sel => doc.querySelector(sel);
  const cur = () => app().getCurrent?.() || null;
  const isClaude = s => s?.agent === 'claude';
  const linkOf = s => (s ? links.get(s.id) : null) || null;

  function el(tag, cls, text) {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    if (tag === 'button') n.type = 'button';
    return n;
  }
  function button(cls, text, onTap) {
    const b = el('button', cls, text);
    b.onclick = onTap;
    return b;
  }

  // --- Reine Logik (getestet) ------------------------------------------------------------------------
  /** Wie gut passt ein Befehl zur Eingabe? 0 = gar nicht. q ohne „/“, klein geschrieben. */
  function score(q, c) {
    const n = c.name.toLowerCase(),
      d = `${c.label || ''} ${c.description || ''}`.toLowerCase();
    if (n === q) return 1000;
    if (c.hidden) return 0;
    if (n.startsWith(q)) return 800 - n.length;
    if (n.split(/[-:]/).some(w => w.startsWith(q))) return 600 - n.length;
    if (n.includes(q)) return 450 - n.length;
    if (q.length > 1 && d.split(/[^\p{L}\p{N}]+/u).some(w => w.startsWith(q))) return 300;
    let i = 0;
    for (const ch of n) if (ch === q[i]) i++;
    return q.length > 2 && i === q.length ? 120 - n.length : 0;
  }
  const RECOMMENDED = ['goal', 'compact', 'clear', 'code-review', 'verify', 'btw', 'context', 'rewind'];
  const DESCRIBED = [...RECOMMENDED, 'plan', 'simplify', 'run-skill-generator', 'fewer-permission-prompts'];

  function search(list, query, used = {}) {
    const q = String(query || '')
      .replace(/^\//, '')
      .toLowerCase();
    if (!q) {
      const often = Object.entries(used)
        .sort((a, b) => b[1] - a[1])
        .map(x => x[0])
        .slice(0, 4);
      const order = [...new Set([...often, ...RECOMMENDED])];
      return order
        .map(n => list.find(c => c.name === n))
        .filter(Boolean)
        .slice(0, 10);
    }
    return list
      .map(c => ({ c, s: score(q, c) }))
      .filter(x => x.s > 0)
      .map(x => ({ c: x.c, s: x.s + Math.min(60, (used[x.c.name] || 0) * 12) }))
      .sort((a, b) => b.s - a.s || a.c.name.localeCompare(b.c.name))
      .slice(0, 24)
      .map(x => x.c);
  }

  /** Der eine sinnvolle Rat zum Stand der Unterhaltung – meistens keiner. */
  function advice(link, now = Date.now()) {
    const u = link?.usage;
    if (link?.goal)
      return { id: 'goal', text: ['cm_goal_run', { c: link.goal.condition }], act: 'goal-stop', label: 'cm_goal_stop' };
    if (!u || !u.limit) return null;
    const idle = link.status === 'idle';
    if (u.tokens / u.limit >= 0.8) return { id: 'soon', text: ['cm_ctx_soon'], act: 'compact', label: 'cm_tidy' };
    if (!idle || u.tokens < TIDY_TOKENS || !u.cache) return null;
    const left = u.cache.expiresAt - now;
    if (u.cache.warm && left > 0 && left < 10 * 60000)
      return {
        id: 'break',
        text: ['cm_ctx_break', { m: Math.max(1, Math.round(left / 60000)) }],
        act: 'compact',
        label: 'cm_tidy'
      };
    if (!u.cache.warm || left <= 0) return { id: 'cold', text: ['cm_ctx_cold'], act: 'new', label: 'cm_new_task' };
    return null;
  }
  const kilo = n =>
    n >= 1000000 ? (n / 1000000).toFixed(1).replace(/\.0$/, '') + ' M' : n >= 1000 ? Math.round(n / 1000) + ' K' : String(n);

  /** Anmerkungen zum Plan, so wie Claude sie bekommt. */
  function planMessage(notes) {
    return (
      'Please revise the plan:\n\n' +
      notes.map(n => `> ${n.quote.replace(/\s+/g, ' ').slice(0, 300)}\n${n.note.trim()}`).join('\n\n')
    );
  }

  // --- Bausteine ---------------------------------------------------------------------------------------
  function draft(sig, make) {
    if (!drafts.has(sig)) {
      let saved = null;
      try {
        saved = JSON.parse(global.sessionStorage?.getItem('deck-ask-' + sig) || 'null');
      } catch {}
      drafts.set(sig, saved || make());
    }
    return drafts.get(sig);
  }
  function keep(sig) {
    try {
      global.sessionStorage?.setItem('deck-ask-' + sig, JSON.stringify(drafts.get(sig)));
    } catch {}
  }
  function drop(sig) {
    drafts.delete(sig);
    try {
      global.sessionStorage?.removeItem('deck-ask-' + sig);
    } catch {}
  }

  /** Textfeld, das mitwächst und in das man sprechen kann. */
  function textField({ value = '', placeholder = '', onInput, rows = 1 }) {
    const wrap = el('div', 'cl-field');
    const ta = el('textarea');
    ta.rows = rows;
    ta.value = value;
    ta.placeholder = placeholder;
    const grow = () => {
      const empty = !ta.value;
      if (empty) ta.value = placeholder; // auch ein langer Hinweis soll ganz zu lesen sein
      ta.style.height = 'auto';
      ta.style.height = Math.min(180, ta.scrollHeight + 2) + 'px';
      if (empty) ta.value = '';
    };
    ta.oninput = () => {
      grow();
      onInput?.(ta.value);
    };
    wrap.appendChild(ta);
    if (global.DeckVoice) {
      const mic = el('button', 'cl-mic');
      mic.setAttribute('aria-label', t('btn_dictate_aria'));
      mic.innerHTML =
        '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/></svg>';
      mic.onclick = () => {
        const V = global.DeckVoice;
        if (V.active) {
          V.finish();
          return;
        }
        const before = ta.value && !/\s$/.test(ta.value) ? ta.value + ' ' : ta.value;
        const put = text => {
          ta.value = before + text;
          grow();
          onInput?.(ta.value);
        };
        mic.classList.add('is-on');
        V.start({
          target: 'callback',
          host: wrap,
          source: mic,
          onPartial: put,
          onFinal: text => {
            put(text);
            mic.classList.remove('is-on');
          },
          onError: () => mic.classList.remove('is-on')
        });
      };
      wrap.appendChild(mic);
    }
    setTimeout(grow, 0);
    return { wrap, ta };
  }

  async function answer(sid, inter, payload, card) {
    if (Date.now() - (card?._shownAt || 0) < APPEAR_GUARD_MS || card?._busy) return false;
    if (card) {
      card._busy = true;
      card.classList.add('is-busy');
    }
    haptic('confirm');
    try {
      await app().post(`/sessions/${encodeURIComponent(sid)}/answer`, { sig: inter.sig, ...payload });
      drop(inter.sig);
      return true;
    } catch (err) {
      if (card) {
        card._busy = false;
        card.classList.remove('is-busy');
      }
      if (err?.status === 409) {
        store()?.applyInteraction?.(sid, err.data?.interaction || null);
        chat().interact?.render?.({ force: true });
        app().toast?.(t('cm_answered'));
      } else app().error?.(err);
      return false;
    }
  }

  function cardShell(inter, kindKey, title) {
    const card = el('div', `cl-card kind-${inter.kind}`);
    card._shownAt = Date.now();
    card.dataset.sig = inter.sig;
    card.setAttribute('role', 'group');
    const head = el('div', 'cl-head');
    head.appendChild(el('span', 'cl-kind', t(kindKey)));
    if (inter.more) head.appendChild(el('span', 'cl-more', '+' + inter.more));
    const term = button('cl-term', '', () => chat().interact?.openDrawer?.());
    term.setAttribute('aria-label', t('interact_show_terminal'));
    term.innerHTML =
      '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="m7 9.5 3 2.5-3 2.5M12.5 15H17"/></svg>';
    head.appendChild(term);
    card.appendChild(head);
    if (title) card.appendChild(el('div', 'cl-title', title));
    return card;
  }

  // --- Fragen --------------------------------------------------------------------------------------------
  function questionCard(sid, inter) {
    const qs = inter.questions;
    const d = draft(inter.sig, () => ({ page: 0, picks: qs.map(() => []), other: qs.map(() => null) }));
    const card = cardShell(inter, 'interact_kind_question');
    const steps = qs.length > 1 ? el('div', 'cl-steps') : null;
    if (steps) card.insertBefore(steps, card.children[1] || null);
    const page = el('div', 'cl-page');
    card.appendChild(page);

    const valueOf = i => {
      const own = (d.other[i] || '').trim();
      const picks = d.picks[i].map(k => qs[i].options[k].label);
      return qs[i].multiSelect ? [...picks, ...(own ? [own] : [])] : own ? [own] : picks;
    };
    const send = () => {
      const answers = {};
      for (let i = 0; i < qs.length; i++) answers[qs[i].question] = valueOf(i);
      answer(sid, inter, { allow: true, answers }, card);
    };
    const go = i => {
      d.page = i;
      keep(inter.sig);
      draw();
    };
    const next = i => {
      if (qs.length === 1) send();
      else go(qs.every((_, k) => valueOf(k).length) ? qs.length : Math.min(qs.length, i + 1));
    };

    function drawSteps() {
      if (!steps) return;
      steps.innerHTML = '';
      qs.forEach((q, i) => {
        const b = button('cl-step' + (i === d.page ? ' is-cur' : '') + (valueOf(i).length ? ' is-done' : ''), '', () => go(i));
        b.setAttribute('aria-label', `${i + 1}/${qs.length} ${q.header || q.question}`);
        steps.appendChild(b);
      });
    }
    function drawQuestion(i) {
      const q = qs[i];
      if (q.header && qs.length > 1) page.appendChild(el('div', 'cl-sub', q.header));
      page.appendChild(el('div', 'cl-title', q.question));
      const list = el('div', 'cl-opts');
      q.options.forEach((o, k) => {
        const on = d.picks[i].includes(k);
        const b = button('cl-opt' + (on ? ' is-on' : ''), undefined, () => {
          haptic('tick');
          if (q.multiSelect) {
            d.picks[i] = on ? d.picks[i].filter(x => x !== k) : [...d.picks[i], k].sort((a, b2) => a - b2);
            keep(inter.sig);
            draw();
          } else {
            if (Date.now() - card._shownAt < APPEAR_GUARD_MS) return;
            d.picks[i] = [k];
            d.other[i] = null;
            keep(inter.sig);
            for (const x of list.children) x.classList.toggle('is-on', x === b);
            setTimeout(() => {
              if (card.isConnected) next(i);
            }, 180);
          }
        });
        b.setAttribute('aria-pressed', String(on));
        b.appendChild(el('span', q.multiSelect ? 'cl-check' : 'cl-dot'));
        const txt = el('span', 'cl-opt-txt');
        txt.appendChild(el('span', 'cl-opt-label', o.label));
        if (o.description) txt.appendChild(el('span', 'cl-opt-desc', o.description));
        if (o.preview) txt.appendChild(el('pre', 'cl-opt-preview', o.preview));
        b.appendChild(txt);
        list.appendChild(b);
      });
      page.appendChild(list);
      if (d.other[i] === null) {
        list.appendChild(
          button('cl-opt cl-opt-other', t('cm_q_other'), () => {
            d.other[i] = '';
            if (!q.multiSelect) d.picks[i] = [];
            draw();
            page.querySelector('textarea')?.focus();
          })
        );
      } else {
        const f = textField({
          value: d.other[i],
          placeholder: t('cm_q_other'),
          onInput: v => {
            d.other[i] = v;
            keep(inter.sig);
            foot.querySelector('.is-main').disabled = !valueOf(i).length;
          }
        });
        page.appendChild(f.wrap);
      }
      const foot = el('div', 'cl-foot');
      foot.appendChild(button('cl-quiet', t('cm_q_skip'), () => answer(sid, inter, { allow: false }, card)));
      if (q.multiSelect || d.other[i] !== null) {
        const b = button('btn accent is-main', qs.length === 1 ? t('interact_send') : t('cm_next'), () => next(i));
        b.disabled = !valueOf(i).length;
        foot.appendChild(b);
      }
      page.appendChild(foot);
    }
    function drawSummary() {
      const list = el('div', 'cl-sum');
      qs.forEach((q, i) => {
        const b = button('cl-sum-row', undefined, () => go(i));
        b.appendChild(el('span', 'cl-sum-q', q.header || q.question));
        b.appendChild(el('span', 'cl-sum-a', valueOf(i).join(', ') || '–'));
        list.appendChild(b);
      });
      page.appendChild(list);
      const foot = el('div', 'cl-foot');
      foot.appendChild(button('cl-quiet', t('cm_q_skip'), () => answer(sid, inter, { allow: false }, card)));
      const b = button('btn accent is-main', t('cm_q_send'), send);
      b.disabled = !qs.every((_, i) => valueOf(i).length);
      foot.appendChild(b);
      page.appendChild(foot);
    }
    function draw() {
      page.innerHTML = '';
      drawSteps();
      if (d.page >= qs.length && qs.length > 1) drawSummary();
      else drawQuestion(Math.min(d.page, qs.length - 1));
    }
    draw();
    // Waagerecht wischen blättert zwischen den Fragen.
    if (qs.length > 1)
      global.DeckMotion?.pan(page, {
        axis: 'x',
        slop: 14,
        ratio: 1.6,
        canStart: e => !e.target.closest('textarea,pre'),
        onMove: ({ dx }) => {
          page.style.transform = `translate3d(${dx * 0.35}px,0,0)`;
        },
        onEnd: ({ dx, vx }) => {
          page.style.transform = '';
          const to = d.page + (dx + vx * 0.15 < -60 ? 1 : dx + vx * 0.15 > 60 ? -1 : 0);
          if (to >= 0 && to <= qs.length && to !== d.page) {
            haptic('tick');
            go(to);
          }
        }
      });
    return card;
  }

  // --- Plan -----------------------------------------------------------------------------------------------
  function buildModes(session, inter) {
    const free = session?.mode === 'local' || session?.mode === 'auto';
    return [
      ...(free ? [['bypassPermissions', 'cm_plan_free']] : []),
      ...(session?.mode === 'guarded' ? [['auto', 'cm_mode_guarded']] : []),
      ...(session?.mode === 'manual'
        ? [
            ['default', 'cm_plan_ask'],
            ['acceptEdits', 'cm_plan_edits']
          ]
        : [
            ['acceptEdits', 'cm_plan_edits'],
            ['default', 'cm_plan_ask']
          ])
    ]
      .map(([id, key]) => ({ id, label: t(key) }))
      .filter((m, i, all) => all.findIndex(x => x.id === m.id) === i && inter);
  }
  function planCard(sid, inter) {
    const d = draft(inter.sig, () => ({ notes: [], mode: '' }));
    const md = String(inter.plan || '');
    const title = /^#+\s*(.+)$/m.exec(md)?.[1] || t('interact_kind_plan');
    const card = cardShell(inter, 'interact_kind_plan', title.replace(/[*_`]/g, ''));
    const lead = md
      .split('\n')
      .map(x =>
        x
          .replace(/^#+\s.*$/, '')
          .replace(/^\s*(?:[-*]|\d+\.)\s*/, '')
          .replace(/[*_`]/g, '')
          .trim()
      )
      .filter(Boolean)
      .slice(0, 4)
      .join(' · ');
    if (lead) card.appendChild(el('p', 'cl-lead', lead));
    const foot = el('div', 'cl-foot');
    foot.appendChild(
      button('btn', d.notes.length ? t('cm_plan_read') + ` (${d.notes.length})` : t('cm_plan_read'), () =>
        openPlan(sid, inter, card)
      )
    );
    if (d.notes.length)
      foot.appendChild(
        button('btn accent is-main', t('cm_plan_notes', { n: d.notes.length }), () =>
          answer(sid, inter, { allow: false, note: planMessage(d.notes) }, card)
        )
      );
    else
      foot.appendChild(
        button('btn accent is-main', t('cm_plan_build'), () =>
          answer(sid, inter, { allow: true, mode: d.mode || buildModes(cur(), inter)[0].id }, card)
        )
      );
    card.appendChild(foot);
    return card;
  }
  function openPlan(sid, inter, card) {
    const d = draft(inter.sig, () => ({ notes: [], mode: '' }));
    const modes = buildModes(cur(), inter);
    d.mode ||= modes[0].id;
    app().modal(t('interact_kind_plan'), '<div class="cl-plan c2-prose"></div><div class="cl-plan-foot"></div>', {
      kind: 'is-tall'
    });
    readDocument($('.cl-plan'), String(inter.plan || ''), d.notes, () => {
      keep(inter.sig);
      foot();
    });
    function foot() {
      const f = $('.cl-plan-foot');
      if (!f) return;
      f.innerHTML = '';
      if (d.notes.length) {
        f.appendChild(
          button('btn accent wide', t('cm_plan_notes', { n: d.notes.length }), async () => {
            if (await answer(sid, inter, { allow: false, note: planMessage(d.notes) }, card)) app().closeModal();
          })
        );
      } else {
        f.appendChild(
          segments(modes, d.mode, id => {
            d.mode = id;
            keep(inter.sig);
          })
        );
        f.appendChild(
          button('btn accent wide', t('cm_plan_build'), async () => {
            if (await answer(sid, inter, { allow: true, mode: d.mode }, card)) app().closeModal();
          })
        );
      }
      chat().interact?.render?.({ force: true });
    }
    foot();
  }

  /** Dokument zum Lesen; ein Tipp auf einen Absatz schreibt eine Anmerkung daran. */
  function readDocument(host, md, notes, changed) {
    host.innerHTML = app().markdown ? app().markdown(md) : `<pre>${esc(md)}</pre>`;
    const blocks = [...host.querySelectorAll('p,li,h1,h2,h3,h4,pre,tr')].filter(
      n => !n.closest('.cl-note') && !(n.tagName === 'P' && n.closest('li'))
    );
    blocks.forEach((b, i) => {
      b.classList.add('cl-par');
      const own = [...b.childNodes]
        .filter(n => !/^(UL|OL)$/.test(n.nodeName))
        .map(n => n.textContent)
        .join('')
        .trim();
      const show = editing => {
        host.querySelector(`.cl-note[data-i="${i}"]`)?.remove();
        const note = notes.find(n => n.i === i);
        b.classList.toggle('has-note', !!note);
        if (!note && !editing) return;
        const box = el('div', 'cl-note');
        box.dataset.i = i;
        if (editing) {
          const f = textField({ value: note?.note || '', placeholder: t('cm_plan_note_ph') });
          box.appendChild(f.wrap);
          const row = el('div', 'cl-foot');
          row.appendChild(
            button('cl-quiet', t(note ? 'btn_delete' : 'btn_cancel'), () => {
              const k = notes.findIndex(n => n.i === i);
              if (k >= 0) notes.splice(k, 1);
              show(false);
              changed();
            })
          );
          row.appendChild(
            button('btn accent small', t('cm_note_done'), () => {
              const text = f.ta.value.trim();
              const k = notes.findIndex(n => n.i === i);
              if (k >= 0) notes.splice(k, 1);
              if (text) {
                notes.push({ i, quote: own, note: text });
                notes.sort((x, y) => x.i - y.i);
              }
              haptic('click');
              show(false);
              changed();
            })
          );
          box.appendChild(row);
          setTimeout(() => f.ta.focus(), 30);
        } else box.appendChild(button('cl-note-text', note.note, () => show(true)));
        const after = b.tagName === 'LI' ? b : b.tagName === 'TR' ? b.closest('table') : b;
        if (b.tagName === 'LI') after.appendChild(box);
        else after.after(box);
      };
      b.addEventListener('click', e => {
        if (e.target.closest('.cl-note,a,button') || global.getSelection?.()?.toString()) return;
        e.stopPropagation();
        if (!host.querySelector('.cl-note textarea')) show(true);
      });
      if (notes.some(n => n.i === i)) show(false);
    });
  }

  function segments(items, value, onPick) {
    const box = el('div', 'cl-seg');
    box.setAttribute('role', 'radiogroup');
    for (const it of items) {
      const b = button('cl-seg-item' + (it.id === value ? ' is-on' : ''), it.label, () => {
        haptic('tick');
        for (const x of box.children) {
          x.classList.toggle('is-on', x === b);
          x.setAttribute('aria-checked', String(x === b));
        }
        onPick(it.id);
      });
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(it.id === value));
      box.appendChild(b);
    }
    return box;
  }

  // --- Freigabe ------------------------------------------------------------------------------------------
  function approvalCard(sid, inter) {
    const inp = inter.input || {};
    const file = inp.file_path || inp.notebook_path || '';
    const isCmd = inter.tool === 'Bash' || typeof inp.command === 'string';
    const title = isCmd
      ? inp.description || t('cm_do_run')
      : file
        ? t('cm_do_change', { f: file.split('/').pop() })
        : inp.url
          ? t('cm_do_open')
          : t('cm_do_tool', { t: inter.tool.replace(/^mcp__/, '').replace(/__/g, ' · ') });
    const card = cardShell(inter, 'interact_kind_approval', title);
    const body = isCmd ? inp.command : inp.url || '';
    const lines = [];
    if (typeof inp.old_string === 'string') lines.push(...inp.old_string.split('\n').map(l => '-' + l));
    if (typeof (inp.new_string ?? inp.content) === 'string')
      lines.push(...(inp.new_string ?? inp.content).split('\n').map(l => '+' + l));
    if (file) card.appendChild(el('div', 'cl-path', app().shortPath ? app().shortPath(file) : file));
    if (lines.length && global.DeckChatTools?.buildDiffTable) {
      const box = el('div', 'cl-code cl-diff');
      box.appendChild(
        global.DeckChatTools.buildDiffTable([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: lines.slice(0, 400) }])
      );
      card.appendChild(clampBox(box));
    } else if (body) card.appendChild(clampBox(el('pre', 'cl-code', body)));
    else if (!file && Object.keys(inp).length) card.appendChild(clampBox(el('pre', 'cl-code', JSON.stringify(inp, null, 2))));
    if (inter.cut) card.appendChild(el('div', 'cl-hint', t('cm_cut')));

    const why = el('div', 'cl-why');
    why.hidden = true;
    const f = textField({ placeholder: t('cm_deny_why') });
    why.appendChild(f.wrap);
    card.appendChild(why);
    const foot = el('div', 'cl-foot');
    foot.appendChild(
      button('btn cl-deny', t('cm_deny'), () => {
        if (why.hidden) {
          why.hidden = false;
          card.classList.add('is-deny');
          f.ta.focus();
          return;
        }
        answer(sid, inter, { allow: false, note: f.ta.value }, card);
      })
    );
    foot.appendChild(button('btn accent is-main', t('cm_allow'), () => answer(sid, inter, { allow: true }, card)));
    card.appendChild(foot);
    for (const s of (inter.suggestions || []).slice(0, 2)) {
      const label =
        s.kind === 'edits'
          ? t('cm_plan_edits')
          : t('cm_always', { rule: s.kind === 'dir' ? s.text.split('/').slice(-2).join('/') : s.text });
      const b = button('cl-always', undefined, () => answer(sid, inter, { allow: true, suggestion: s.i }, card));
      b.appendChild(el('span', '', label));
      b.appendChild(
        el(
          'small',
          '',
          t(s.where === 'session' ? 'cm_where_session' : s.where === 'userSettings' ? 'cm_where_user' : 'cm_where_project')
        )
      );
      card.appendChild(b);
    }
    return card;
  }
  function clampBox(node) {
    const wrap = el('div', 'cl-clamp');
    wrap.appendChild(node);
    requestAnimationFrame(() => {
      if (node.scrollHeight <= node.clientHeight + 4) return;
      const more = button('cl-quiet cl-all', t('cm_show_all'), () => {
        wrap.classList.add('is-open');
        more.remove();
      });
      wrap.appendChild(more);
    });
    return wrap;
  }

  /** Die Karte zu einer Rückfrage; null, wenn die einfache Darstellung zuständig ist. */
  function card(sid, inter) {
    if (inter?.via !== 'link') return null;
    if (inter.kind === 'question') return questionCard(sid, inter);
    if (inter.kind === 'plan') return planCard(sid, inter);
    return approvalCard(sid, inter);
  }

  // --- Leiser Hinweis über der Eingabe: Vorgabe fertig, Prüfen anbieten --------------------------------------
  const dismissed = new Set();
  function turnChanges(st) {
    const files = new Set();
    let lines = 0,
      turn = '';
    for (let i = (st?.order?.length || 0) - 1; i >= 0; i--) {
      const it = st.items.get(st.order[i]);
      if (!it) continue;
      if (it.kind === 'user') {
        turn = it.id;
        break;
      }
      if (
        it.kind === 'tool' &&
        (it.tool?.kind === 'edit' || it.tool?.kind === 'write') &&
        it.tool.status !== 'error' &&
        it.tool.file
      ) {
        files.add(it.tool.file);
        lines +=
          (it.tool.stat?.added || 0) + (it.tool.stat?.removed || 0) ||
          String(it.tool.input?.content ?? it.tool.input?.new_string ?? '').split('\n').length;
      }
    }
    return { files: files.size, lines, turn };
  }
  function offer(s, st) {
    if (!isClaude(s) || !linkOf(s)?.linked || linkOf(s).status !== 'idle') return null;
    const spec = linkOf(s).spec;
    if (spec && !dismissed.has('spec:' + spec.at)) return { key: 'spec:' + spec.at, spec };
    const ch = turnChanges(st);
    if (ch.turn && (ch.files >= 3 || ch.lines >= 80) && !dismissed.has('rev:' + ch.turn))
      return { key: 'rev:' + ch.turn, files: ch.files };
    return null;
  }
  function offerNode(s, o) {
    const box = el('div', 'cl-offer');
    const close = button('cl-x', '×', () => {
      dismissed.add(o.key);
      chat().interact?.render?.({ force: true });
    });
    close.setAttribute('aria-label', t('popup_close'));
    if (o.spec) {
      const txt = el('div', 'cl-offer-txt');
      txt.appendChild(el('b', '', t('cm_spec_ready')));
      txt.appendChild(el('span', '', o.spec.name.split('/').pop()));
      box.append(
        txt,
        button('btn small', t('cm_plan_read'), () => openSpec(s, o)),
        button('btn accent small', t('cm_build_it'), () => buildSheet(s, o)),
        close
      );
    } else {
      const txt = el('div', 'cl-offer-txt');
      txt.appendChild(el('span', '', t('cm_changed_n', { n: o.files })));
      box.append(
        txt,
        button('btn small', t('cm_review'), () => {
          dismissed.add(o.key);
          review(s);
        }),
        close
      );
    }
    return box;
  }
  async function openSpec(s, o) {
    try {
      const f = await app().data(`/sessions/${encodeURIComponent(s.id)}/file-meta?path=${encodeURIComponent(o.spec.file)}`);
      const d = draft('spec:' + o.spec.at, () => ({ notes: [] }));
      app().modal(o.spec.name, '<div class="cl-plan c2-prose"></div><div class="cl-plan-foot"></div>', { kind: 'is-tall' });
      const foot = () => {
        const box = $('.cl-plan-foot');
        if (!box) return;
        box.innerHTML = '';
        box.appendChild(
          d.notes.length
            ? button('btn accent wide', t('cm_plan_notes', { n: d.notes.length }), () => {
                app().closeModal();
                send(planMessage(d.notes).replace('the plan', o.spec.name));
                drop('spec:' + o.spec.at);
              })
            : button('btn accent wide', t('cm_build_it'), () => buildSheet(s, o))
        );
      };
      readDocument($('.cl-plan'), String(f?.text ?? ''), d.notes, () => {
        keep('spec:' + o.spec.at);
        foot();
      });
      foot();
    } catch (err) {
      app().error?.(err);
    }
  }
  function buildSheet(s, o) {
    app().modal(
      t('cm_build_it'),
      `<p class="cl-p">${esc(t('cm_build_sub'))}</p>
      <label class="cl-switch"><span>${esc(t('cm_keep_going'))}<small>${esc(t('cm_goal_sub'))}</small></span><input type="checkbox" id="cl-keep"><i></i></label>
      <button class="btn accent wide" id="cl-build">${esc(t('cm_plan_build'))}</button>`
    );
    $('#cl-build').onclick = async () => {
      const goal = $('#cl-keep').checked;
      app().closeModal();
      dismissed.add(o.key);
      const prompt = `Build what ${o.spec.name} describes. It is finished when everything under "Done when" holds; show the output that proves it.`;
      try {
        await act(s, { op: 'new' });
        if (goal) await act(s, { op: 'goal', condition: `everything under "Done when" in ${o.spec.name} holds`, rounds: 20 });
        await send(prompt);
      } catch (err) {
        chat().composer?.insertText?.(prompt); // nichts verlieren: Der Auftrag bleibt im Eingabefeld
        app().error?.(err);
      }
    };
  }

  // --- Handeln -------------------------------------------------------------------------------------------
  const act = (s, body) => app().post(`/sessions/${encodeURIComponent(s.id)}/claude`, body);
  async function send(text) {
    app().setView?.('chat');
    return chat().composer?.sendDirect?.(text);
  }
  function lastRequest(s) {
    const st = store()?.get?.(s.id);
    for (let i = (st?.order?.length || 0) - 1; i >= 0; i--) {
      const it = st.items.get(st.order[i]);
      if (it?.kind === 'user' && it.text && !it.text.startsWith('/')) return it.text.replace(/\s+/g, ' ').slice(0, 600);
    }
    return '';
  }
  function review(s) {
    const spec = linkOf(s)?.spec?.name;
    return send(`/deck:review ${spec || lastRequest(s)}`.trim());
  }

  function goalSheet() {
    const s = cur();
    let rounds = 20;
    app().modal(
      t('cm_goal'),
      `<p class="cl-p">${esc(t('cm_goal_q'))}</p><div id="cl-goal-field"></div><div id="cl-goal-max"></div>
      ${s.mode === 'manual' || s.mode === 'edit' ? `<p class="cl-hint">${esc(t('cm_goal_asks'))}</p>` : ''}<button class="btn accent wide" id="cl-goal-go" disabled>${esc(t('cm_goal_go'))}</button>`
    );
    const f = textField({
      placeholder: t('cm_goal_ph'),
      rows: 2,
      onInput: v => {
        $('#cl-goal-go').disabled = !v.trim();
      }
    });
    $('#cl-goal-field').appendChild(f.wrap);
    $('#cl-goal-max').appendChild(
      segments(
        [10, 20, 40].map(n => ({ id: n, label: t('cm_goal_max', { n }) })),
        rounds,
        n => {
          rounds = n;
        }
      )
    );
    $('#cl-goal-go').onclick = async () => {
      const condition = f.ta.value.trim();
      const task = chat().composer?.take?.() || '';
      app().closeModal();
      try {
        await act(s, { op: 'goal', condition, rounds });
        if (task) await send(task);
      } catch (err) {
        if (task) chat().composer?.insertText?.(task);
        app().error?.(err);
      }
    };
  }

  /** Einträge für das „+“-Menü. Sie nehmen den Text, der schon im Feld steht – getippt oder gesprochen. */
  function menuEntries(s) {
    if (!isClaude(s) || s.state === 'ended') return [];
    const working = app().sessionLiveState?.(s) === 'working';
    const withText = (prefix, hintKey) => () => {
      app().closeModal();
      const text = chat().composer?.take?.() || '';
      if (text) send(prefix + text);
      else {
        chat().composer?.insertText?.(prefix);
        chat().composer?.setTempPlaceholder?.(t(hintKey));
        chat().composer?.focus?.();
      }
    };
    if (working) return [{ title: t('cm_btw'), sub: t('cm_btw_sub'), run: withText('/btw ', 'cm_btw') }];
    return [
      ...(linkOf(s)?.linked
        ? [{ title: t('cm_clarify'), sub: t('cm_clarify_sub'), run: withText('/deck:interview ', 'cm_clarify') }]
        : []),
      { title: t('cm_planfirst'), sub: t('cm_planfirst_sub'), run: withText('/plan ', 'cm_planfirst') },
      ...(linkOf(s)?.linked ? [{ title: t('cm_goal'), sub: t('cm_goal_sub'), run: goalSheet }] : [])
    ];
  }

  // --- Füllstand und Blatt der Sitzung ------------------------------------------------------------------------
  const RING = 2 * Math.PI * 17;
  function ring() {
    const box = $('#session-avatar');
    if (!box) return;
    const s = cur(),
      u = linkOf(s)?.usage;
    const part = u?.limit ? Math.min(1, u.tokens / u.limit) : 0;
    let svg = box.querySelector('.cl-ring');
    if (!isClaude(s) || part < 0.1) {
      svg?.remove();
      box.removeAttribute('data-full');
    } else {
      if (!svg) {
        box.insertAdjacentHTML(
          'beforeend',
          `<svg class="cl-ring" viewBox="0 0 38 38" aria-hidden="true"><circle cx="19" cy="19" r="17"/><circle class="v" cx="19" cy="19" r="17" stroke-dasharray="${RING.toFixed(1)}" stroke-dashoffset="${RING.toFixed(1)}"/></svg>`
        );
        svg = box.querySelector('.cl-ring');
        svg.getBoundingClientRect();
      }
      svg.querySelector('.v').style.strokeDashoffset = (RING * (1 - part)).toFixed(1);
      box.dataset.full = part >= 0.9 ? 'high' : 'ok';
    }
    box.setAttribute('aria-label', part ? t('cm_ctx_aria', { p: Math.round(part * 100) }) : t('session_actions_aria'));
  }

  const LIMITS = {
    five_hour: 'cm_limit_5h',
    seven_day: 'cm_limit_7d',
    seven_day_opus: 'cm_limit_7d',
    seven_day_sonnet: 'cm_limit_7d'
  };
  let sheetFor = '',
    agentTimer = 0;
  async function openSheet() {
    const s = cur();
    if (!s) return;
    if (!isClaude(s) || s.state === 'ended') {
      $('#session-more')?.click();
      return;
    }
    haptic('click');
    sheetFor = s.id;
    app().modal(s.title || 'Claude', '<div id="cl-sheet"></div>');
    drawSheet();
    try {
      apply(s.id, await app().data(`/sessions/${encodeURIComponent(s.id)}/link`));
    } catch {}
  }
  function drawSheet() {
    const host = $('#cl-sheet'),
      s = cur();
    if (!host || !s || s.id !== sheetFor) {
      clearInterval(agentTimer);
      agentTimer = 0;
      return;
    }
    const l = linkOf(s) || {};
    const open = host.dataset.mode || '';
    if (open === 'tidy') return;
    host.innerHTML = '';
    if (!l.linked) host.appendChild(el('p', 'cl-p', t('cm_link_basic')));
    const u = l.usage;
    if (u?.limit) {
      const part = Math.min(1, u.tokens / u.limit);
      const box = button('cl-gauge', undefined, () => box.classList.toggle('is-open'));
      const row = el('div', 'cl-gauge-row');
      row.append(
        el('b', '', t('cm_ctx_of', { a: kilo(u.tokens), b: kilo(u.limit) })),
        el('span', '', Math.round(part * 100) + ' %')
      );
      const bar = el('div', 'cl-bar');
      const fill = el('i');
      fill.style.transform = `scaleX(${part.toFixed(3)})`;
      if (part >= 0.9) fill.className = 'is-high';
      bar.appendChild(fill);
      const parts = el('div', 'cl-parts');
      for (const p of u.top) {
        const r = el('div');
        const key = 'cm_part_' + p.id,
          name = t(key);
        r.append(el('span', '', name === key ? p.name : name), el('span', '', kilo(p.tokens)));
        parts.appendChild(r);
      }
      box.append(row, bar, parts);
      host.appendChild(box);
    }
    const a = advice(l);
    if (l.tidying) host.appendChild(el('p', 'cl-p', t('cm_tidying')));
    else if (a) {
      const box = el('div', 'cl-advice');
      box.append(
        el('span', '', t(...a.text)),
        button('btn small', t(a.label), () => run(s, a.act))
      );
      host.appendChild(box);
    }
    const idle = l.linked && l.status === 'idle' && !l.tidying;
    const list = el('div', 'cl-acts');
    const row = (title, sub, fn, on = true) => {
      const b = button('cl-act', undefined, fn);
      b.disabled = !on;
      b.append(el('span', '', title), el('small', '', sub));
      list.appendChild(b);
    };
    row(t('cm_new_task'), t('cm_new_task_sub'), () => run(s, 'new'), idle);
    row(t('cm_tidy'), t('cm_tidy_sub'), () => run(s, 'compact'), idle);
    row(t('cm_setup'), t('cm_setup_sub'), () => setupSheet(s));
    row(t('session_actions_aria'), t('cm_more_sub'), () => $('#session-more')?.click());
    host.appendChild(list);
    if (l.agents) {
      const box = el('div', 'cl-agents');
      box.appendChild(el('div', 'cl-sub', t('cm_agents_run', { n: l.agents })));
      host.appendChild(box);
      const load = async () => {
        if (!$('#cl-sheet') || !$('#modal').open) {
          clearInterval(agentTimer);
          agentTimer = 0;
          return;
        }
        try {
          const all = await app().data(`/sessions/${encodeURIComponent(s.id)}/agents`);
          while (box.children.length > 1) box.lastChild.remove();
          for (const x of all.filter(y => y.status === 'running')) {
            const r = el('div', 'cl-agent');
            const sec = Math.max(0, Math.round((Date.now() - x.startTime) / 1000));
            r.append(
              el('span', '', x.description || x.type),
              el('small', '', `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')} · ${kilo(x.tokens || 0)}`)
            );
            box.appendChild(r);
          }
        } catch {}
      };
      load();
      if (!agentTimer) agentTimer = setInterval(load, 2000);
    }
    const facts = el('div', 'cl-facts');
    for (const x of u?.limits || []) {
      const when = x.resetsAt
        ? new Date(x.resetsAt).toLocaleString(
            [],
            x.resetsAt - Date.now() < 86400000
              ? { hour: '2-digit', minute: '2-digit' }
              : { weekday: 'short', hour: '2-digit', minute: '2-digit' }
          )
        : '';
      const r = el('div');
      r.append(
        el('span', '', t(LIMITS[x.kind] || 'cm_limit')),
        el('span', '', `${Math.round(x.percentUsed)} %${when ? ' · ' + t('cm_resets', { t: when }) : ''}`)
      );
      facts.appendChild(r);
    }
    if (l.model) {
      const r = el('div');
      r.append(
        el('span', '', t('cm_model')),
        el('span', '', l.model.replace(/^claude-/, '') + (l.effort ? ' · ' + l.effort : ''))
      );
      facts.appendChild(r);
    }
    if (facts.children.length) host.appendChild(facts);
  }
  async function run(s, what) {
    try {
      if (what === 'new') {
        app().closeModal();
        await act(s, { op: 'new' });
        app().toast?.(t('cm_new_done'));
      } else if (what === 'goal-stop') {
        await act(s, { op: 'goal', condition: null });
        app().closeModal();
      } else if (what === 'compact') {
        const host = $('#cl-sheet');
        if (!host) return;
        host.dataset.mode = 'tidy';
        host.innerHTML = '';
        host.appendChild(el('p', 'cl-p', t('cm_tidy_sub')));
        const f = textField({ placeholder: t('cm_tidy_ph'), rows: 2 });
        host.append(
          f.wrap,
          button('btn accent wide', t('cm_tidy'), async () => {
            app().closeModal();
            try {
              await act(s, { op: 'compact', instructions: f.ta.value });
              app().toast?.(t('cm_tidying'));
            } catch (err) {
              app().error?.(err);
            }
          })
        );
      }
    } catch (err) {
      app().error?.(err);
    }
  }

  // --- Projekt einrichten ---------------------------------------------------------------------------------------
  async function setupSheet(s) {
    let list;
    try {
      list = await app().data(`/sessions/${encodeURIComponent(s.id)}/presets`);
    } catch (err) {
      app().error?.(err);
      return;
    }
    app().modal(t('cm_setup'), '<div id="cl-setup"></div>', { kind: 'is-tall' });
    const host = $('#cl-setup'),
      chosen = new Set();
    for (const p of list) {
      const box = el('div', 'cl-preset' + (p.exists ? ' is-there' : ''));
      const row = el('label', 'cl-switch');
      const txt = el('span', '', t('cm_set_' + p.id.replace(/-/g, '_')));
      txt.appendChild(el('small', '', p.exists ? t('cm_exists') : p.path));
      const cb = el('input');
      cb.type = 'checkbox';
      cb.disabled = p.exists;
      cb.onchange = () => {
        cb.checked ? chosen.add(p.id) : chosen.delete(p.id);
        go.disabled = !chosen.size;
      };
      row.append(txt, cb, el('i'));
      const peek = button('cl-quiet', t('cm_show_all'), () => {
        pre.hidden = !pre.hidden;
      });
      const pre = el('pre', 'cl-code', p.content);
      pre.hidden = true;
      box.append(row, peek, pre);
      host.appendChild(box);
    }
    const go = button('btn accent wide', t('cm_setup_do'), async () => {
      try {
        const r = await app().post(`/sessions/${encodeURIComponent(s.id)}/presets`, { ids: [...chosen] });
        app().toast?.(t('cm_setup_done', { n: r.written.length }));
        if (r.written.includes('CLAUDE.md')) {
          app().modal(
            t('cm_setup'),
            `<p class="cl-p">${esc(t('cm_fill_sub'))}</p><button class="btn accent wide" id="cl-fill">${esc(t('cm_fill'))}</button>`
          );
          $('#cl-fill').onclick = () => {
            app().closeModal();
            send(
              'Read this project and complete CLAUDE.md. Only write down what one cannot see from the code within a minute. Test every command you write down. Leave out empty sections.'
            );
          };
        } else app().closeModal();
      } catch (err) {
        app().error?.(err);
      }
    });
    go.disabled = true;
    host.appendChild(go);
    host.appendChild(el('div', 'cl-sub', t('cm_setup_tips')));
    const tips = el('div', 'cl-acts');
    for (const [cmd, key] of [
      ['/run-skill-generator', 'cm_tip_run'],
      ['/doctor prompt-audit', 'cm_tip_audit'],
      ['/fewer-permission-prompts', 'cm_tip_perms']
    ]) {
      const b = button('cl-act', undefined, () => {
        app().closeModal();
        app().setView?.('chat');
        chat().composer?.insertText?.(cmd);
      });
      b.append(el('span', '', t(key)), el('small', '', cmd));
      tips.appendChild(b);
    }
    host.appendChild(tips);
  }

  // --- Befehlssuche ----------------------------------------------------------------------------------------------
  const usedKey = 'deck-claude-commands';
  const usedCommands = () => {
    try {
      return JSON.parse(localStorage.getItem(usedKey) || '{}') || {};
    } catch {
      return {};
    }
  };
  function noteCommand(text) {
    const m = /^\/([\w:-]+)/.exec(String(text || ''));
    if (!m) return;
    const u = usedCommands();
    u[m[1]] = (u[m[1]] || 0) + 1;
    try {
      localStorage.setItem(usedKey, JSON.stringify(u));
    } catch {}
  }
  function loadCommands(s) {
    if (!isClaude(s) || commandLists.get(s.id)?.loading) return;
    const old = commandLists.get(s.id);
    if (old && Date.now() - old.at < 60000) return;
    commandLists.set(s.id, { list: old?.list || [], at: Date.now(), loading: true });
    app()
      .data(`/sessions/${encodeURIComponent(s.id)}/commands`)
      .then(list => {
        commandLists.set(s.id, {
          at: Date.now(),
          list: list.map(c => ({ ...c, label: DESCRIBED.includes(c.name) ? t('cmd_' + c.name.replace(/-/g, '_')) : '' }))
        });
      })
      .catch(() => commandLists.set(s.id, { list: old?.list || [], at: 0 }));
  }
  /** Treffer für das Vorschlagsfeld; null = keine eigene Liste, die feste gilt. */
  function findCommands(s, query) {
    if (!isClaude(s)) return null;
    loadCommands(s);
    const list = commandLists.get(s.id)?.list;
    if (!list?.length) return null;
    return search(list, query, usedCommands()).map(c => ({
      label: '/' + c.name,
      value: '/' + c.name,
      sub: c.label || c.description
    }));
  }

  // --- Eingang ------------------------------------------------------------------------------------------------------
  function apply(sid, link) {
    if (!sid) return;
    if (link) links.set(sid, link);
    else links.delete(sid);
    if (cur()?.id !== sid) return;
    ring();
    if ($('#cl-sheet')) drawSheet();
    chat().interact?.render?.();
  }
  function onSession() {
    ring();
    const s = cur();
    if (isClaude(s)) loadCommands(s);
  }

  global.DeckClaude = {
    apply,
    card,
    offer,
    offerNode,
    menuEntries,
    findCommands,
    noteCommand,
    openSheet,
    setupSheet,
    onSession,
    review,
    linkOf,
    segments,
    textField,
    pure: { score, search, advice, planMessage, kilo, turnChanges }
  };
  const av = $('#session-avatar');
  if (av) {
    av.setAttribute('role', 'button');
    av.tabIndex = 0;
    av.addEventListener('click', openSheet);
    onSession();
  }
})(typeof window !== 'undefined' ? window : globalThis);
