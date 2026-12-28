'use strict';
(function (global) {
  const MAX_MD_CACHE = 500;
  const BOTTOM_STICK_PX = 120;
  const COMPACT_EXIT_PX = 72;
  const COMPACT_FLOOR_PX = 8;
  const COMPACT_HYSTERESIS_PAD = 96;
  const COMPACT_MIN_ENTER_PX = 240;
  const COMPACT_LOCK_MS = 320;
  const COMPACT_DIR_MIN_PX = 6;
  const DEFAULT_CHROME_DELTA_PX = 110;

  const mdCache = new Map();
  let hostEl = null;
  let scrollEl = null;
  let sentinelEl = null;
  let feedEl = null;
  let outboxEl = null;
  let workingEl = null;
  let jumpNewBtn = null;
  let announcerEl = null;
  let sentinelObs = null;

  let activeSessionId = null;
  let subscribedSessionId = null;
  let visible = false;
  let scrollRaf = 0;
  let searchTimer = 0;
  let currentSearchQuery = '';
  let searchMatchEls = [];
  let searchMatchIdx = -1;
  let lastRenderSessionId = null;
  const lastFeedBlocks = new Map(); // blockId -> entry
  let lastWorkingSig = '';
  let wasWorking = false;
  let nearBottom = true;
  let suppressCompactUntil = 0;
  let lastScrollTop = 0;
  let hasLastScrollTop = false;
  let scrollDirAccum = 0;
  let lastChromeDeltaPx = DEFAULT_CHROME_DELTA_PX;
  let pinBottomTimer = 0;

  function app() {
    return global.DeckApp || {};
  }

  function store() {
    return global.DeckChatStore;
  }

  function tools() {
    return global.DeckChatTools;
  }

  function t(key, vars) {
    return app().t ? app().t(key, vars) : key;
  }

  function esc(v) {
    return app().esc ? app().esc(v) : String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function formatTime(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    try {
      const loc = global.DeckI18n?.getLocale?.() || undefined;
      return new Date(n).toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function hashText(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36) + ':' + s.length;
  }

  function renderMarkdownEnhanced(text) {
    const src = String(text || '');
    const key = hashText(src) + ':' + (global.DeckI18n?.getLang?.() || 'en');
    if (mdCache.has(key)) {
      const val = mdCache.get(key);
      mdCache.delete(key);
      mdCache.set(key, val);
      return val;
    }

    const html = app().markdown ? app().markdown(src) : `<p>${esc(src)}</p>`;
    const tmp = document.createElement('div');
    tmp.innerHTML = html;

    const pres = tmp.querySelectorAll('pre');
    for (const pre of pres) {
      if (pre.closest('.c2-codeblock')) continue;
      const codeEl = pre.querySelector('code');
      const rawCode = codeEl ? codeEl.textContent : pre.textContent;
      let lang = '';
      if (codeEl) {
        const cls = [...codeEl.classList].find(c => c.startsWith('language-'));
        if (cls) lang = cls.slice('language-'.length);
      }

      const wrap = document.createElement('div');
      wrap.className = 'c2-codeblock';

      const head = document.createElement('div');
      head.className = 'c2-cb-head';
      const langSpan = document.createElement('span');
      langSpan.className = 'c2-cb-lang';
      langSpan.textContent = lang || 'code';

      const btns = document.createElement('div');
      btns.className = 'c2-cb-actions';

      const wrapBtn = document.createElement('button');
      wrapBtn.type = 'button';
      wrapBtn.className = 'c2-cb-btn c2-cb-wrap';
      wrapBtn.setAttribute('aria-pressed', 'false');
      wrapBtn.textContent = t('chat2_wrap');

      const lnBtn = document.createElement('button');
      lnBtn.type = 'button';
      lnBtn.className = 'c2-cb-btn c2-cb-lines';
      lnBtn.setAttribute('aria-pressed', 'false');
      lnBtn.textContent = t('chat2_lines');

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'c2-cb-btn c2-cb-copy';
      copyBtn.textContent = t('chat2_copy');

      btns.append(wrapBtn, lnBtn, copyBtn);
      head.append(langSpan, btns);

      const body = document.createElement('div');
      body.className = 'c2-cb-body';

      pre.parentNode.insertBefore(wrap, pre);
      body.appendChild(pre);
      wrap.append(head, body);

      // Keep line count hint lightweight on attribute for lazy line numbers
      const lineCount = rawCode ? rawCode.replace(/\n$/, '').split('\n').length : 1;
      wrap.dataset.lineCount = String(lineCount);
    }

    const out = tmp.innerHTML;
    mdCache.set(key, out);
    if (mdCache.size > MAX_MD_CACHE) {
      mdCache.delete(mdCache.keys().next().value);
    }
    return out;
  }

  function populateLocalChatImages(container, itemMedia = []) {
    const imgs = container.querySelectorAll('.chat-img-btn[data-local-img] img:not([src])');
    if (!imgs.length || !activeSessionId || !app().api) return;
    const byPath = new Map();
    for (const m of itemMedia || []) {
      if (m?.path && m?.blob) byPath.set(m.path, m);
    }
    for (const img of imgs) {
      const btn = img.closest('.chat-img-btn');
      const p = btn?.dataset.localImg;
      if (!p) continue;
      const matched = byPath.get(p);
      if (matched && app().fetchChatBlob) {
        btn.dataset.blob = matched.blob;
        if (matched.w && matched.h) img.style.aspectRatio = `${matched.w} / ${matched.h}`;
        app().fetchChatBlob(activeSessionId, matched.blob).then(u => { img.src = u; }).catch(() => {});
        continue;
      }
      if (app().fileBlob) {
        app().fileBlob({ path: p, name: btn?.dataset.imgName || p.split('/').pop() || 'Bild' })
          .then(u => { img.src = u; })
          .catch(() => {});
      }
    }
  }

  function openImageModal(mediaOrSrc, title = 'Bild', filePath = '') {
    if (global.DeckChat?.media) {
      if (mediaOrSrc && typeof mediaOrSrc === 'object') {
        if (mediaOrSrc.blob) {
          global.DeckChat.media.openSessionImage(activeSessionId, mediaOrSrc);
          return;
        }
        if (mediaOrSrc.path) {
          global.DeckChat.media.openFileLightbox({ ...mediaOrSrc, name: title || mediaOrSrc.name });
          return;
        }
      }
      if (typeof mediaOrSrc === 'string') {
        if (filePath) {
          global.DeckChat.media.openSessionImage(activeSessionId, { path: filePath, name: title, src: mediaOrSrc });
          return;
        }
        if (mediaOrSrc) {
          global.DeckChat.media.openLightbox([{ src: mediaOrSrc, name: title }], 0, { sessionId: activeSessionId });
          return;
        }
      }
    }
    const isObj = mediaOrSrc && typeof mediaOrSrc === 'object';
    const src = isObj ? '' : String(mediaOrSrc || '');
    const modalBody = `
      <div class="c2-img-modal">
        <div class="c2-img-modal-stage">
          <img id="c2-modal-img" alt="${esc(title)}">
        </div>
        <div class="c2-img-modal-meta">
          <span>${isObj && mediaOrSrc.w && mediaOrSrc.h ? `${mediaOrSrc.w} × ${mediaOrSrc.h}` : esc(title)}</span>
          ${filePath ? `<button type="button" class="btn small" id="c2-modal-open-file">${esc(t('chat2_open_file'))}</button>` : ''}
        </div>
      </div>`;
    app().modal?.(title, modalBody);
    const imgEl = document.getElementById('c2-modal-img');
    if (isObj && mediaOrSrc.blob && activeSessionId && app().fetchChatBlob) {
      app().fetchChatBlob(activeSessionId, mediaOrSrc.blob).then(u => {
        if (imgEl) imgEl.src = u;
      }).catch(() => {});
    } else if (imgEl && src) {
      imgEl.src = src;
    }
    const openBtn = document.getElementById('c2-modal-open-file');
    if (openBtn && filePath) {
      openBtn.onclick = () => app().openFile?.({ path: filePath, name: filePath.split('/').pop() || filePath });
    }
  }

  async function openRawModal(itemId) {
    if (!activeSessionId) return;
    try {
      app().modal?.(t('chat2_raw_data'), `<p class="dim">${esc(t('chat2_loading'))}</p>`);
      const full = await store().loadFullItem(activeSessionId, itemId);
      const rawText = full?.raw || JSON.stringify(full || {}, null, 2);
      const safe = esc(rawText);
      const body = document.getElementById('modal-body');
      if (body) {
        body.innerHTML = `
          <div class="c2-raw-actions">
            <button type="button" class="btn small" id="c2-copy-raw">${esc(t('chat2_copy'))}</button>
          </div>
          <pre class="c2-raw-pre"><code>${safe}</code></pre>`;
        const cp = document.getElementById('c2-copy-raw');
        if (cp) cp.onclick = () => app().copy?.(rawText);
      }
    } catch (e) {
      app().error?.(e);
    }
  }

  function buildAgentHeaderHtml(agentId, ts) {
    const agents = app().getAgents?.() || {};
    const ag = agents[agentId] || { name: agentId || 'Agent', color: 'var(--teal)' };
    const iconHtml = app().agentIcon ? app().agentIcon(agentId, 'c2-agent-ico') : '';
    const timeStr = formatTime(ts);
    return `
      <div class="c2-turn-head" style="--a:${esc(ag.color || 'var(--teal)')}">
        <span class="c2-turn-ico">${iconHtml}</span>
        <span class="c2-turn-name">${esc(ag.name || agentId)}</span>
        ${timeStr ? `<span class="c2-turn-time">${esc(timeStr)}</span>` : ''}
      </div>`;
  }

  function formatGroupSummary(summary) {
    const parts = [];
    parts.push(summary.steps === 1 ? t('chat2_step_one') : t('chat2_steps_count', { n: summary.steps }));
    if (summary.filesChanged === 1) parts.push(t('chat2_file_changed_one'));
    else if (summary.filesChanged > 1) parts.push(t('chat2_files_changed', { n: summary.filesChanged }));
    if (summary.errors === 1) parts.push(t('chat2_error_one'));
    else if (summary.errors > 1) parts.push(t('chat2_errors_count', { n: summary.errors }));
    const durStr = tools().formatDuration(summary.durationMs);
    if (durStr) parts.push(durStr);
    return parts.join(' · ');
  }

  function attachDetailForStep(stepEntry, item, st, session) {
    const detailWrap = stepEntry.detailHost;
    if (!detailWrap) return;
    detailWrap.innerHTML = '';
    const fullItem = st.fullItems.get(item.id) || null;
    if (item.kind === 'thinking') {
      const box = document.createElement('div');
      box.className = 'c2-think-detail';
      box.textContent = item.text || t('chat2_thinking_hidden');
      detailWrap.appendChild(box);
      stepEntry.hasFull = true;
      return;
    }

    const sidechains = st.items
      ? [...st.items.values()].filter(x => x.meta?.sidechain && x.meta?.parentToolId === item.id)
      : [];
    const detailEl = tools().buildStepDetail(item, {
      sessionId: session.id,
      sidechains,
      fullItem,
      onLoadFull: async id => {
        try {
          await store().loadFullItem(session.id, id);
          if (activeSessionId === session.id && st.expandedSteps.has(id)) {
            const latest = st.items.get(id);
            if (latest) attachDetailForStep(stepEntry, latest, st, session);
          }
        } catch (e) {
          app().error?.(e);
        }
      },
      onOpenFile: (fp, line) => {
        app().openFile?.({ path: fp, name: fp.split('/').pop() || fp, line });
      },
      onOpenRaw: id => openRawModal(id),
      onOpenImage: m => openImageModal(m, m.path ? m.path.split('/').pop() : 'Bild', m.path || '')
    });
    detailWrap.appendChild(detailEl);
    stepEntry.hasFull = !!fullItem;
  }

  function createStepRow(item, st, session) {
    const expanded = st.expandedSteps.has(item.id);
    const wrap = document.createElement('div');
    wrap.className = 'c2-step' + (expanded ? ' is-open' : '') + (item.tool?.status === 'error' ? ' is-error' : '');
    wrap.dataset.itemId = item.id;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'c2-step-btn';
    btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');

    const icoSpan = document.createElement('span');
    icoSpan.className = 'c2-step-ico';

    const txtSpan = document.createElement('span');
    txtSpan.className = 'c2-step-main';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'c2-step-title';
    const subSpan = document.createElement('span');
    subSpan.className = 'c2-step-sub';
    txtSpan.append(titleSpan, subSpan);

    const rightSpan = document.createElement('span');
    rightSpan.className = 'c2-step-right';
    const statSpan = document.createElement('span');
    statSpan.className = 'c2-step-stat';
    const durSpan = document.createElement('span');
    durSpan.className = 'c2-step-dur';
    const statusSpan = document.createElement('span');
    statusSpan.className = 'c2-step-status';
    rightSpan.append(statSpan, durSpan, statusSpan);

    btn.append(icoSpan, txtSpan, rightSpan);

    const detailWrap = document.createElement('div');
    detailWrap.className = 'c2-step-detail';
    detailWrap.hidden = !expanded;

    wrap.append(btn, detailWrap);

    const stepEntry = {
      el: wrap,
      btn,
      icoSpan,
      titleSpan,
      subSpan,
      statSpan,
      durSpan,
      statusSpan,
      detailHost: detailWrap,
      rev: -1,
      status: '',
      kind: item.kind,
      toolKind: item.tool?.kind || '',
      hasFull: false
    };

    btn.onclick = () => {
      const next = !st.expandedSteps.has(item.id);
      if (next) st.expandedSteps.add(item.id);
      else st.expandedSteps.delete(item.id);
      wrap.classList.toggle('is-open', next);
      btn.setAttribute('aria-expanded', next ? 'true' : 'false');
      detailWrap.hidden = !next;
      const groupWrap = wrap.closest('.c2-block');
      if (groupWrap) groupWrap.classList.toggle('c2-is-open', next || groupWrap.querySelector('.c2-group.is-open'));
      if (next) {
        const latest = st.items.get(item.id) || item;
        attachDetailForStep(stepEntry, latest, st, session);
      }
    };

    patchStepRow(stepEntry, item, st, session);
    return stepEntry;
  }

  function patchStepRow(stepEntry, item, st, session) {
    const rev = item.rev || 0;
    const isExpanded = st.expandedSteps.has(item.id);
    const hasFull = st.fullItems.has(item.id);
    if (stepEntry.rev === rev && stepEntry.hasFull === hasFull) {
      // Nothing in server item or loaded full state changed -> touch 0 DOM properties!
      return;
    }

    if (item.kind === 'thinking') {
      if (stepEntry.icoSpan.dataset.kind !== 'thinking') {
        stepEntry.icoSpan.dataset.kind = 'thinking';
        stepEntry.icoSpan.innerHTML = '<svg class="c2-ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1 2h6c0-.8.4-1.5 1-2A7 7 0 0 0 12 2z"/></svg>';
      }
      const dur = tools().formatDuration(item.thinkingDurationMs);
      const nextTitle = dur ? t('chat2_thinking_dur', { dur }) : t('chat2_thinking');
      if (stepEntry.titleSpan.textContent !== nextTitle) stepEntry.titleSpan.textContent = nextTitle;
      const previewTxt = item.text ? item.text.slice(0, 72).replace(/\s+/g, ' ') : '';
      if (stepEntry.subSpan.textContent !== previewTxt) stepEntry.subSpan.textContent = previewTxt;
      stepEntry.statSpan.textContent = '';
      stepEntry.durSpan.textContent = '';
      if (stepEntry.status !== 'ok') {
        stepEntry.status = 'ok';
        stepEntry.statusSpan.innerHTML = tools().statusIconSvg('ok');
      }
    } else {
      const tool = item.tool || {};
      const tk = tool.kind || 'other';
      if (stepEntry.icoSpan.dataset.kind !== tk) {
        stepEntry.icoSpan.dataset.kind = tk;
        stepEntry.icoSpan.innerHTML = tools().toolIconSvg(tk);
      }
      const nextTitle = tool.title || tool.name || 'Tool';
      if (stepEntry.titleSpan.textContent !== nextTitle) stepEntry.titleSpan.textContent = nextTitle;
      const nextSub = tool.subtitle || '';
      if (stepEntry.subSpan.textContent !== nextSub) stepEntry.subSpan.textContent = nextSub;

      let nextStat = '';
      if (tool.stat && (tool.stat.added || tool.stat.removed)) {
        nextStat = `+${tool.stat.added || 0} −${tool.stat.removed || 0}`;
      }
      if (stepEntry.statSpan.textContent !== nextStat) stepEntry.statSpan.textContent = nextStat;

      const nextDur = tools().formatDuration(tool.durationMs);
      if (stepEntry.durSpan.textContent !== nextDur) stepEntry.durSpan.textContent = nextDur;

      const status = tool.status || 'ok';
      if (stepEntry.status !== status) {
        stepEntry.status = status;
        stepEntry.statusSpan.innerHTML = tools().statusIconSvg(status);
        stepEntry.el.classList.toggle('is-error', status === 'error');
      }
    }

    if (isExpanded) {
      attachDetailForStep(stepEntry, item, st, session);
    }
    stepEntry.rev = rev;
    stepEntry.hasFull = hasFull;
  }

  function createBlockNode(block, st, session) {
    const el = document.createElement('article');
    el.className = `c2-block c2-block-${block.type}`;
    el.dataset.id = block.id;

    if (block.type === 'user') {
      const it = block.item;
      const bubble = document.createElement('div');
      bubble.className = 'c2-user-bubble' + (it.meta?.voice ? ' is-voice' : '');
      if (it.meta?.voice) {
        const vTag = document.createElement('div');
        vTag.className = 'c2-voice-tag';
        vTag.textContent = '🎙 ' + t('live_voice_badge');
        bubble.appendChild(vTag);
      }
      if (it.text) {
        const body = document.createElement('div');
        body.className = 'c2-user-text';
        body.textContent = it.text;
        bubble.appendChild(body);
      }
      const atts = it.attachments || it.meta?.attachments || [];
      const mediaPaths = new Set((it.media || []).map(m => m.path).filter(Boolean));
      const fileAtts = atts.filter(att => !att?.path || !mediaPaths.has(att.path));
      if (fileAtts.length) {
        const chips = document.createElement('div');
        chips.className = 'c2-user-chips';
        for (const att of fileAtts) {
          const ch = document.createElement('button');
          ch.type = 'button';
          ch.className = 'c2-chip';
          ch.textContent = att.name || att.path?.split('/').pop() || 'file';
          if (att.path) {
            ch.onclick = () => app().openFile?.({ path: att.path, name: ch.textContent });
          }
          chips.appendChild(ch);
        }
        bubble.appendChild(chips);
      }
      const mediaEl = tools().makeMediaStrip(it.media, {
        sessionId: session.id,
        showCaption: false
      });
      if (mediaEl) bubble.appendChild(mediaEl);
      el.appendChild(bubble);
      return { el, sig: block.sig, block };
    }

    if (block.type === 'assistant') {
      const it = block.item;
      if (block.showAgentHeader) {
        el.insertAdjacentHTML('beforeend', buildAgentHeaderHtml(session.agent, it.time));
      }
      if (it.meta?.voice) {
        const vTag = document.createElement('div');
        vTag.className = 'c2-voice-tag is-assistant';
        vTag.textContent = '🎙 ' + t('live_voice_badge');
        el.appendChild(vTag);
      }
      const prose = document.createElement('div');
      prose.className = 'c2-prose';
      prose.innerHTML = renderMarkdownEnhanced(it.text || '');
      populateLocalChatImages(prose, it.media);
      el.appendChild(prose);

      const inlinePaths = new Set([...prose.querySelectorAll('.chat-img-btn[data-local-img]')].map(b => b.dataset.localImg).filter(Boolean));
      const blockMedia = (Array.isArray(block.media) ? block.media : (it.media || [])).filter(m => !m?.path || !inlinePaths.has(m.path));
      const mediaEl = tools().makeMediaStrip(blockMedia, {
        sessionId: session.id
      });
      if (mediaEl) el.appendChild(mediaEl);
      return { el, sig: block.sig, block };
    }

    if (block.type === 'thinking') {
      const it = block.item;
      const isOpen = st.expandedThinking.has(it.id);
      if (block.showAgentHeader) {
        el.insertAdjacentHTML('beforeend', buildAgentHeaderHtml(session.agent, it.time));
      }
      if (isOpen) el.classList.add('c2-is-open');

      const box = document.createElement('div');
      box.className = 'c2-think' + (isOpen ? ' is-open' : '');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'c2-think-toggle';
      btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      const dur = tools().formatDuration(it.thinkingDurationMs);
      btn.innerHTML = `<span class="c2-think-lbl">${esc(dur ? t('chat2_thinking_dur', { dur }) : t('chat2_thinking'))}</span><svg class="c2-chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;

      const body = document.createElement('div');
      body.className = 'c2-think-body';
      body.hidden = !isOpen;
      body.textContent = it.text || t('chat2_thinking_hidden');

      btn.onclick = () => {
        const next = !st.expandedThinking.has(it.id);
        if (next) st.expandedThinking.add(it.id);
        else st.expandedThinking.delete(it.id);
        box.classList.toggle('is-open', next);
        btn.setAttribute('aria-expanded', next ? 'true' : 'false');
        body.hidden = !next;
        el.classList.toggle('c2-is-open', next);
      };
      box.append(btn, body);
      el.appendChild(box);
      return { el, sig: block.sig, block };
    }

    if (block.type === 'group') {
      if (block.showAgentHeader) {
        el.insertAdjacentHTML('beforeend', buildAgentHeaderHtml(session.agent, block.items[0]?.time));
      }
      if (block.isOpen) el.classList.add('c2-is-open');

      const card = document.createElement('section');
      card.className = 'c2-group' + (block.isOpen ? ' is-open' : '');

      const headBtn = document.createElement('button');
      headBtn.type = 'button';
      headBtn.className = 'c2-group-head';
      headBtn.setAttribute('aria-expanded', block.isOpen ? 'true' : 'false');

      const summarySpan = document.createElement('span');
      summarySpan.className = 'c2-group-summary';
      summarySpan.textContent = formatGroupSummary(block.summary);

      const chev = document.createElement('span');
      chev.className = 'c2-group-chev';
      chev.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';

      headBtn.append(summarySpan, chev);

      const anim = document.createElement('div');
      anim.className = 'c2-group-anim';
      const stepsBox = document.createElement('div');
      stepsBox.className = 'c2-group-steps';
      anim.appendChild(stepsBox);

      headBtn.onclick = () => {
        const currentlyOpen = card.classList.contains('is-open');
        const next = !currentlyOpen;
        st.manualGroups.add(block.id);
        st.expandedGroups.set(block.id, next);
        card.classList.toggle('is-open', next);
        headBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
        el.classList.toggle('c2-is-open', next || !!el.querySelector('.c2-step.is-open'));
      };

      card.append(headBtn, anim);
      el.appendChild(card);

      const groupMediaBox = document.createElement('div');
      groupMediaBox.className = 'c2-group-media';
      const gMedia = Array.isArray(block.media) ? block.media : [];
      const gMediaSig = gMedia.map(m => `${m.blob || ''}:${m.stale ? 1 : 0}`).join(',');
      if (gMedia.length) {
        const strip = tools().makeMediaStrip(gMedia, { sessionId: session.id });
        if (strip) groupMediaBox.appendChild(strip);
      }
      groupMediaBox.hidden = !groupMediaBox.childElementCount;
      el.appendChild(groupMediaBox);

      const stepMap = new Map();
      for (const it of block.items) {
        const sEntry = createStepRow(it, st, session);
        stepMap.set(it.id, sEntry);
        stepsBox.appendChild(sEntry.el);
      }

      return {
        el,
        sig: block.sig,
        block,
        card,
        headBtn,
        summarySpan,
        stepsBox,
        steps: stepMap,
        groupMediaBox,
        mediaSig: gMediaSig,
        hadHeader: block.showAgentHeader
      };
    }

    if (block.type === 'media') {
      const it = block.item;
      const box = document.createElement('div');
      box.className = 'c2-media-card';
      const titleText = it.meta?.subtype === 'turn-artifacts'
        ? t('media_new_in_step')
        : (it.text || '');
      if (titleText) {
        const hdr = document.createElement('div');
        hdr.className = 'c2-media-card-head';
        hdr.textContent = titleText;
        box.appendChild(hdr);
      }
      const enriched = (it.media || []).map(m => ({
        ...m,
        itemId: it.id,
        time: m.time || it.time || 0
      }));
      const strip = tools().makeMediaStrip(enriched, { sessionId: session.id });
      if (strip) box.appendChild(strip);
      el.appendChild(box);
      return { el, sig: block.sig, block };
    }

    if (block.type === 'turn-end') {
      const dur = tools().formatDuration(block.item.meta?.durationMs);
      const label = block.stepCount > 0 && dur
        ? (block.stepCount === 1
          ? `${t('chat2_turn_done', { dur })} · ${t('chat2_step_one')}`
          : t('chat2_turn_done_steps', { dur, n: block.stepCount }))
        : (dur ? t('chat2_turn_done', { dur }) : '');
      if (label) {
        const foot = document.createElement('div');
        foot.className = 'c2-turn-foot';
        foot.textContent = label;
        el.appendChild(foot);
      }
      return { el, sig: block.sig, block };
    }

    if (block.type === 'system') {
      const it = block.item;
      const pill = document.createElement('div');
      pill.className = 'c2-sys-pill';
      if (it.meta?.subtype === 'answer' && it.meta?.kind) {
        const prefixKey = `interact_pill_${it.meta.kind}`;
        const translatedPrefix = t(prefixKey);
        const prefix = translatedPrefix !== prefixKey ? translatedPrefix : (it.meta.kind || '');
        const lbl = it.meta.label || it.text || '';
        pill.textContent = prefix && lbl ? `${prefix}: ${lbl}` : (it.text || lbl);
      } else if (it.meta?.subtype === 'session_switch') {
        pill.textContent = t('cm_new_task');
      } else if (it.meta?.subtype === 'goal_met') {
        pill.textContent = t('cm_goal_met', { c: it.text || '' });
      } else {
        pill.textContent = it.text || '';
      }
      el.appendChild(pill);
      return { el, sig: block.sig, block };
    }

    return { el, sig: block.sig, block };
  }

  function reconcileGroupNode(entry, block, st, session) {
    // Update group open state and header summary text in place
    if (entry.card.classList.contains('is-open') !== block.isOpen) {
      entry.card.classList.toggle('is-open', block.isOpen);
      entry.headBtn.setAttribute('aria-expanded', block.isOpen ? 'true' : 'false');
    }
    const nextSummary = formatGroupSummary(block.summary);
    if (entry.summarySpan.textContent !== nextSummary) {
      entry.summarySpan.textContent = nextSummary;
    }

    const wantedIds = new Set();
    let cursor = entry.stepsBox.firstElementChild;
    for (const it of block.items) {
      wantedIds.add(it.id);
      let stepEntry = entry.steps.get(it.id);
      if (!stepEntry) {
        stepEntry = createStepRow(it, st, session);
        entry.steps.set(it.id, stepEntry);
      } else {
        patchStepRow(stepEntry, it, st, session);
      }
      if (stepEntry.el !== cursor) {
        entry.stepsBox.insertBefore(stepEntry.el, cursor);
      } else {
        cursor = cursor.nextElementSibling;
      }
    }

    for (const [id, stepEntry] of entry.steps) {
      if (!wantedIds.has(id)) {
        stepEntry.el.remove();
        entry.steps.delete(id);
      }
    }

    const gMedia = Array.isArray(block.media) ? block.media : [];
    const nextMediaSig = gMedia.map(m => `${m.blob || ''}:${m.stale ? 1 : 0}`).join(',');
    if (entry.groupMediaBox && entry.mediaSig !== nextMediaSig) {
      entry.mediaSig = nextMediaSig;
      entry.groupMediaBox.innerHTML = '';
      if (gMedia.length) {
        const strip = tools().makeMediaStrip(gMedia, { sessionId: session.id });
        if (strip) entry.groupMediaBox.appendChild(strip);
      }
      entry.groupMediaBox.hidden = !entry.groupMediaBox.childElementCount;
    }

    const anyOpen = block.isOpen || [...entry.steps.keys()].some(id => st.expandedSteps.has(id));
    if (entry.el.classList.contains('c2-is-open') !== anyOpen) {
      entry.el.classList.toggle('c2-is-open', anyOpen);
    }
    entry.sig = block.sig;
    entry.block = block;
  }

  function ensureHostDom() {
    hostEl = document.getElementById('chat2');
    if (!hostEl) return false;
    if (feedEl && hostEl.contains(feedEl)) return true;

    hostEl.innerHTML = `
      <div class="c2-scroll" id="c2-scroll">
        <div class="c2-column" id="c2-column">
          <div class="c2-sentinel" id="c2-sentinel" hidden>
            <button type="button" class="c2-load-older-btn" id="c2-load-older-btn"></button>
          </div>
          <div class="c2-feed" id="c2-feed" role="log"></div>
          <div class="c2-outbox" id="c2-outbox"></div>
          <div class="c2-working" id="c2-working" hidden>
            <span class="c2-dots" aria-hidden="true"><i></i><i></i><i></i></span>
            <span class="c2-working-txt"></span>
          </div>
        </div>
      </div>
      <button type="button" class="c2-jump-new" id="c2-jump-new" hidden></button>
      <div class="c2-live-announcer sr-only" aria-live="polite"></div>`;

    scrollEl = document.getElementById('c2-scroll');
    sentinelEl = document.getElementById('c2-sentinel');
    feedEl = document.getElementById('c2-feed');
    outboxEl = document.getElementById('c2-outbox');
    workingEl = document.getElementById('c2-working');
    jumpNewBtn = document.getElementById('c2-jump-new');
    announcerEl = hostEl.querySelector('.c2-live-announcer');

    const loadOlderBtn = document.getElementById('c2-load-older-btn');
    if (loadOlderBtn) {
      loadOlderBtn.onclick = () => triggerLoadOlder();
    }

    jumpNewBtn.onclick = () => {
      const st = store().get(activeSessionId);
      if (st) st.unreadCount = 0;
      jumpNewBtn.hidden = true;
      scrollToBottom(true);
    };

    // Delegated clicks inside feed (codeblock copy/wrap/lines, file links, images)
    feedEl.addEventListener('click', e => {
      const cbCopy = e.target.closest('.c2-cb-copy');
      if (cbCopy) {
        const code = cbCopy.closest('.c2-codeblock')?.querySelector('code')?.textContent || '';
        app().copy?.(code);
        cbCopy.textContent = t('chat2_copied');
        setTimeout(() => { cbCopy.textContent = t('chat2_copy'); }, 1500);
        return;
      }
      const cbWrap = e.target.closest('.c2-cb-wrap');
      if (cbWrap) {
        const blk = cbWrap.closest('.c2-codeblock');
        if (blk) {
          const on = blk.classList.toggle('is-wrapped');
          cbWrap.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
        return;
      }
      const cbLines = e.target.closest('.c2-cb-lines');
      if (cbLines) {
        const blk = cbLines.closest('.c2-codeblock');
        if (blk) {
          const on = blk.classList.toggle('has-lines');
          cbLines.setAttribute('aria-pressed', on ? 'true' : 'false');
          if (on && !blk.querySelector('.c2-cb-lns')) {
            const count = Number(blk.dataset.lineCount) || 1;
            const codeLines = (blk.querySelector('code')?.textContent || '').split('\n');
            const lang = blk.dataset.lang || 'code';
            const parentItemId = blk.closest('.c2-block[data-id]')?.dataset.id || '';
            const lns = document.createElement('span');
            lns.className = 'c2-cb-lns';
            const frag = document.createDocumentFragment();
            for (let idx = 0; idx < count; idx++) {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'c2-cb-ln';
              btn.textContent = String(idx + 1);
              btn.dataset.annotLn = String(idx + 1);
              btn.dataset.annotSrc = 'code';
              btn.dataset.annotFile = lang;
              if (parentItemId) btn.dataset.annotItem = parentItemId;
              btn.dataset.annotSnippet = codeLines[idx] || '';
              btn.title = t('annot_line_title', { n: idx + 1 });
              frag.appendChild(btn);
            }
            lns.appendChild(frag);
            blk.querySelector('.c2-cb-body')?.insertBefore(lns, blk.querySelector('pre'));
          }
        }
        return;
      }
      const annotLn = e.target.closest('[data-annot-ln]');
      if (annotLn) {
        e.preventDefault();
        const line = Number(annotLn.dataset.annotLn) || 1;
        const source = annotLn.dataset.annotSrc || 'code';
        const file = annotLn.dataset.annotFile || '';
        const itemId = annotLn.dataset.annotItem || annotLn.closest('.c2-block[data-id]')?.dataset.id || '';
        const snippet = annotLn.dataset.annotSnippet || '';
        global.DeckChat?.select?.openLineCommentPrompt?.({ itemId, file, line, source, snippet });
        return;
      }
      const fileLink = e.target.closest('.chat-file-link');
      if (fileLink) {
        e.preventDefault();
        const fp = fileLink.dataset.filePath;
        if (fp) app().openFile?.({ path: fp, name: fp.split('/').pop() || fp });
        return;
      }
      const imgBtn = e.target.closest('.chat-img-btn');
      if (imgBtn) {
        const name = imgBtn.dataset.imgName || 'Bild';
        const fp = imgBtn.dataset.localImg || '';
        const blob = imgBtn.dataset.blob || '';
        const src = imgBtn.querySelector('img')?.src || imgBtn.dataset.srcImg || '';
        if (blob) openImageModal({ blob, path: fp, name }, name, fp);
        else openImageModal(src, name, fp);
      }
    });

    scrollEl.addEventListener('touchstart', cancelPinBottom, { passive: true });
    scrollEl.addEventListener('pointerdown', cancelPinBottom, { passive: true });
    scrollEl.addEventListener('wheel', cancelPinBottom, { passive: true });
    scrollEl.addEventListener('scroll', () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        handleScroll();
      });
    }, { passive: true });

    if (typeof IntersectionObserver === 'function' && sentinelEl) {
      sentinelObs = new IntersectionObserver(entries => {
        if (!visible || !activeSessionId) return;
        const st = store().get(activeSessionId);
        if (!st || !st.hasMore || st.loadingMore) return;
        if (scrollEl.scrollHeight <= scrollEl.clientHeight + 40) return;
        if (scrollEl.scrollTop > 160) return;
        if (entries.some(e => e.isIntersecting)) {
          triggerLoadOlder();
        }
      }, { root: scrollEl, rootMargin: '120px 0px 0px 0px', threshold: 0.01 });
      sentinelObs.observe(sentinelEl);
    }

    const searchPrev = document.getElementById('chat-search-prev');
    const searchNext = document.getElementById('chat-search-next');
    if (searchPrev) searchPrev.onclick = () => stepSearchMatch(-1);
    if (searchNext) searchNext.onclick = () => stepSearchMatch(1);

    return true;
  }

  function cancelPinBottom() {
    if (pinBottomTimer) {
      clearTimeout(pinBottomTimer);
      pinBottomTimer = 0;
    }
  }

  function measureChromeDelta() {
    if (typeof document === 'undefined' || !document.body) return lastChromeDeltaPx;
    if (document.body.classList.contains('chat-compact')) return lastChromeDeltaPx;
    if (document.body.classList.contains('keyboard-open') || document.body.classList.contains('focus-mode')) {
      return lastChromeDeltaPx;
    }
    const headerEl = document.getElementById('header');
    const stripEl = document.getElementById('session-strip');
    const headerH = headerEl ? Math.round(headerEl.offsetHeight || 0) : 0;
    const stripH = stripEl ? Math.round(stripEl.offsetHeight || 0) : 0;
    if (headerH > 0 || stripH > 0) {
      if (document.documentElement?.style?.setProperty) {
        if (headerH > 0) document.documentElement.style.setProperty('--c2-header-h', `${headerH}px`);
        document.documentElement.style.setProperty('--c2-strip-h', `${stripH}px`);
      }
      // Account for .workspace-head padding (~6-10px) + .view-tabs button height (~6-8px)
      lastChromeDeltaPx = Math.max(60, headerH + stripH + 18);
    }
    return lastChromeDeltaPx;
  }

  function setCompact(next, { force = false, immediate = false, lockMs = COMPACT_LOCK_MS } = {}) {
    if (typeof document === 'undefined' || !document.body) return false;
    const want = !!next;
    const cur = document.body.classList.contains('chat-compact');
    if (want === cur) return false;
    const now = Date.now();
    if (!force && now < suppressCompactUntil) return false;

    if (want) {
      measureChromeDelta();
    }

    if (immediate) document.body.classList.toggle('chat-compact', want);
    else glideChrome(() => document.body.classList.toggle('chat-compact', want));
    suppressCompactUntil = now + (immediate ? 80 : lockMs);
    scrollDirAccum = 0;
    return true;
  }

  // Die neue Anordnung gilt sofort (ein Umbruch), nur der Weg dorthin wird verschoben gezeichnet.
  // So rechnet beim Ein- und Ausblenden der Kopfzeile kein einziges Bild den Chat neu.
  let glides = [];
  function glideChrome(change) {
    const parts = ['#header', '.workspace-head', '#session-strip', '#view-tabs', '#view-content'].map(q => document.querySelector?.(q)).filter(e => e?.animate && e.getBoundingClientRect);
    const before = parts.map(e => e.getBoundingClientRect().top);
    for (const g of glides) g.cancel();
    glides = [];
    change();
    if (!parts.length || global.DeckMotion?.calm?.()) return;
    const speed = global.DeckMotion?.prefs.speed || 1;
    parts.forEach((e, i) => {
      const d = before[i] - e.getBoundingClientRect().top;
      if (Math.abs(d) < 1) return;
      glides.push(e.animate([{ transform: `translate3d(0,${d}px,0)`, visibility: 'visible' }, { transform: 'none', visibility: 'visible' }], { duration: 240 / speed, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }));
    });
  }

  function onComposerBlur() {
    if (!visible || !scrollEl) return;
    if (document.body.classList.contains('keyboard-open') || document.body.classList.contains('focus-mode')) return;
    const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    const distFromBottom = Math.max(0, maxScroll - scrollEl.scrollTop);
    if (maxScroll <= 40 || distFromBottom <= COMPACT_EXIT_PX) {
      setCompact(false, { force: true });
    }
  }

  function isAtBottom() {
    if (!scrollEl) return true;
    return (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight) <= BOTTOM_STICK_PX;
  }

  function scrollToBottom(smooth = false, opts = {}) {
    if (!scrollEl) return;
    cancelPinBottom();
    const wasCompact = document.body.classList.contains('chat-compact');
    const immediate = !!opts.immediate;
    if (immediate) document.body.classList.remove('chat-compact');
    else if (wasCompact) {
      setCompact(false, { force: true, immediate: false, lockMs: Math.max(COMPACT_LOCK_MS, 340) });
    }
    suppressCompactUntil = Math.max(suppressCompactUntil, Date.now() + 340);
    if (smooth && typeof scrollEl.scrollTo === 'function') {
      scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: 'smooth' });
    } else {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }
    lastScrollTop = scrollEl.scrollTop;
    hasLastScrollTop = true;
    scrollDirAccum = 0;
    nearBottom = true;

    if (wasCompact && !immediate) {
      pinBottomTimer = setTimeout(() => {
        pinBottomTimer = 0;
        if (!scrollEl || !visible || !nearBottom) return;
        if (smooth && typeof scrollEl.scrollTo === 'function') {
          scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: 'smooth' });
        } else {
          scrollEl.scrollTop = scrollEl.scrollHeight;
        }
        lastScrollTop = scrollEl.scrollTop;
      }, 240);
    }
  }

  function handleScroll() {
    if (!scrollEl || !visible) return;
    const curTop = scrollEl.scrollTop;
    const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    const distFromBottom = Math.max(0, maxScroll - curTop);

    const dy = hasLastScrollTop ? (curTop - lastScrollTop) : 0;
    lastScrollTop = curTop;
    hasLastScrollTop = true;
    if (dy !== 0) {
      if ((dy > 0 && scrollDirAccum < 0) || (dy < 0 && scrollDirAccum > 0)) {
        scrollDirAccum = dy;
      } else {
        scrollDirAccum += dy;
      }
    }

    nearBottom = distFromBottom <= BOTTOM_STICK_PX;

    if (nearBottom) {
      const st = store().get(activeSessionId);
      if (st && st.unreadCount > 0) {
        st.unreadCount = 0;
        if (jumpNewBtn) jumpNewBtn.hidden = true;
      }
    }

    const now = Date.now();
    const isCompact = document.body.classList.contains('chat-compact');
    if (now >= suppressCompactUntil) {
      if (isCompact) {
        if (distFromBottom <= COMPACT_FLOOR_PX || (distFromBottom <= COMPACT_EXIT_PX && scrollDirAccum >= COMPACT_DIR_MIN_PX)) {
          setCompact(false);
        }
      } else {
        const chromeDelta = measureChromeDelta();
        const enterPx = Math.max(COMPACT_MIN_ENTER_PX, COMPACT_EXIT_PX + chromeDelta + COMPACT_HYSTERESIS_PAD);
        const minOverflow = enterPx + 64;
        if (
          scrollDirAccum <= -COMPACT_DIR_MIN_PX &&
          distFromBottom >= enterPx &&
          curTop > 24 &&
          maxScroll >= minOverflow
        ) {
          setCompact(true);
        }
      }
    }

    if (curTop <= 28 && maxScroll > 40) {
      const st = store().get(activeSessionId);
      if (st && st.hasMore && !st.loadingMore) triggerLoadOlder();
    }
  }

  async function triggerLoadOlder() {
    if (!activeSessionId || !scrollEl) return;
    const sid = activeSessionId;
    const st = store().get(sid);
    if (!st || !st.hasMore || st.loadingMore) return;
    const btn = document.getElementById('c2-load-older-btn');
    if (btn) btn.textContent = t('chat2_loading');
    const prevHeight = scrollEl.scrollHeight;
    const prevTop = scrollEl.scrollTop;
    try {
      const added = await store().loadOlder(sid);
      if (activeSessionId === sid && added > 0) {
        renderActive({ preserveAnchor: true, prevHeight, prevTop });
      }
    } catch (e) {
      app().error?.(e);
    } finally {
      syncSentinel(st);
    }
  }

  function stripAttachmentBlockClient(text) {
    const s = String(text || '');
    const m = s.match(/(?:^|\n\n)\[(?:Anhänge|Attachments)\]\n[\s\S]*$/);
    if (!m) return { cleanText: s, parsedAtts: [] };
    const lines = m[0].split('\n').slice(1).map(l => l.trim()).filter(Boolean);
    const parsedAtts = [];
    for (const l of lines) {
      const lm = l.match(/^-\s+(\/[^\n]+?)(?:\s+\(([^)]+)\))?$/);
      if (lm) parsedAtts.push({ path: lm[1].trim(), name: lm[1].trim().split('/').pop() || 'file', meta: lm[2] || '' });
    }
    return { cleanText: s.slice(0, m.index).trimEnd(), parsedAtts };
  }

  function renderOutbox() {
    if (!ensureHostDom() || !outboxEl) return;
    if (!activeSessionId || !isActiveForCurrent()) {
      outboxEl.innerHTML = '';
      return;
    }
    const entries = store().getVisibleOutbox(activeSessionId);
    outboxEl.innerHTML = '';
    if (!entries.length) return;

    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = `c2-block c2-block-user c2-outbox-item state-${entry.state || 'queued'}`;
      row.dataset.clientMsgId = entry.clientMsgId;

      const bubble = document.createElement('div');
      bubble.className = 'c2-user-bubble c2-outbox-bubble';

      const { cleanText, parsedAtts } = stripAttachmentBlockClient(entry.text);
      if (cleanText) {
        const body = document.createElement('div');
        body.className = 'c2-user-text';
        body.textContent = cleanText;
        bubble.appendChild(body);
      }

      const atts = Array.isArray(entry.attachments) && entry.attachments.length ? entry.attachments : parsedAtts;
      if (atts.length) {
        const imgs = atts.filter(a => a?.previewUrl || a?.blob || /\.(?:png|jpe?g|webp|gif|svg)$/i.test(a?.path || a?.name || ''));
        const files = atts.filter(a => !imgs.includes(a));
        if (imgs.length) {
          const strip = document.createElement('div');
          strip.className = 'c2-media-grid' + (imgs.length > 1 ? ' multi' : '');
          for (const im of imgs) {
            const box = document.createElement('div');
            box.className = 'c2-media-btn';
            const imgEl = document.createElement('img');
            imgEl.alt = im.name || 'Bild';
            if (im.w && im.h) imgEl.style.aspectRatio = `${im.w} / ${im.h}`;
            if (im.previewUrl) imgEl.src = im.previewUrl;
            else if (im.blob && app().fetchChatBlob) {
              app().fetchChatBlob(activeSessionId, im.blob).then(u => { imgEl.src = u; }).catch(() => {});
            } else if (im.path && app().api) {
              app().api(`/sessions/${encodeURIComponent(activeSessionId)}/file?path=${encodeURIComponent(im.path)}`)
                .then(r => r.blob()).then(b => { imgEl.src = URL.createObjectURL(b); }).catch(() => {});
            }
            box.appendChild(imgEl);
            strip.appendChild(box);
          }
          bubble.appendChild(strip);
        }
        if (files.length) {
          const chips = document.createElement('div');
          chips.className = 'c2-user-chips';
          for (const f of files) {
            const c = document.createElement('span');
            c.className = 'c2-chip';
            c.textContent = f.name || f.path?.split('/').pop() || 'file';
            chips.appendChild(c);
          }
          bubble.appendChild(chips);
        }
      }

      const foot = document.createElement('div');
      foot.className = 'c2-outbox-foot';
      const stSpan = document.createElement('span');
      stSpan.className = 'c2-outbox-state';
      const labelKey = entry.state === 'failed'
        ? 'outbox_failed'
        : entry.state === 'queued'
          ? 'outbox_queued'
          : entry.state === 'sent'
            ? 'outbox_sent'
            : 'outbox_sending';
      stSpan.textContent = entry.state === 'failed' && entry.error
        ? `${t(labelKey)}: ${entry.error}`
        : t(labelKey);
      foot.appendChild(stSpan);

      const acts = document.createElement('div');
      acts.className = 'c2-outbox-actions';
      if (entry.state === 'queued') {
        const wBtn = document.createElement('button');
        wBtn.type = 'button';
        wBtn.className = 'c2-mini-btn';
        wBtn.textContent = t('outbox_withdraw');
        wBtn.onclick = async () => {
          try {
            await app().api?.(`/sessions/${encodeURIComponent(activeSessionId)}/outbox/${encodeURIComponent(entry.clientMsgId)}`, { method: 'DELETE' });
          } catch (e) { app().error?.(e); }
        };
        const eBtn = document.createElement('button');
        eBtn.type = 'button';
        eBtn.className = 'c2-mini-btn';
        eBtn.textContent = t('outbox_edit');
        eBtn.onclick = async () => {
          try {
            await app().api?.(`/sessions/${encodeURIComponent(activeSessionId)}/outbox/${encodeURIComponent(entry.clientMsgId)}`, { method: 'DELETE' });
            global.DeckChat?.composer?.editDraft?.(cleanText, atts);
          } catch (e) { app().error?.(e); }
        };
        acts.append(wBtn, eBtn);
      } else if (entry.state === 'failed') {
        const rBtn = document.createElement('button');
        rBtn.type = 'button';
        rBtn.className = 'c2-mini-btn';
        rBtn.textContent = t('outbox_retry');
        rBtn.onclick = async () => {
          try {
            await app().api?.(`/sessions/${encodeURIComponent(activeSessionId)}/outbox/${encodeURIComponent(entry.clientMsgId)}`, { method: 'DELETE' }).catch(() => {});
            store().removeOptimistic(activeSessionId, entry.clientMsgId);
            renderOutbox();
            global.DeckChat?.composer?.sendDirect?.(cleanText, atts);
          } catch (e) { app().error?.(e); }
        };
        const tBtn = document.createElement('button');
        tBtn.type = 'button';
        tBtn.className = 'c2-mini-btn';
        tBtn.textContent = t('outbox_check_term');
        tBtn.onclick = () => app().setView?.('terminal');
        acts.append(rBtn, tBtn);
      }
      if (acts.childElementCount) foot.appendChild(acts);

      bubble.appendChild(foot);
      row.appendChild(bubble);
      outboxEl.appendChild(row);
    }
  }

  function syncSentinel(st) {
    if (!sentinelEl) return;
    const hasMore = !!(st && st.hasMore);
    sentinelEl.hidden = !hasMore;
    const btn = document.getElementById('c2-load-older-btn');
    if (btn && hasMore) {
      btn.textContent = st.loadingMore ? t('chat2_loading') : t('chat2_load_older');
      btn.disabled = !!st.loadingMore;
    }
  }

  function renderOutboxSectionAndScroll(scrollBottom = false) {
    renderOutbox();
    if (scrollBottom) scrollToBottom(false);
  }

  function syncWorkingIndicator(session, st) {
    if (!workingEl) return;
    const live = session ? (app().sessionLiveState ? app().sessionLiveState(session) : session.liveState) : '';
    const working = live === 'working' && st?.supported !== false;
    const detail = working ? (session.liveStatus || session.liveDetail || t('chat2_working_default')) : '';
    const nextSig = (working ? '1' : '0') + ':' + detail;
    if (nextSig === lastWorkingSig) return;
    lastWorkingSig = nextSig;
    workingEl.hidden = !working;
    if (working) {
      const txtEl = workingEl.querySelector('.c2-working-txt');
      if (txtEl && txtEl.textContent !== detail) txtEl.textContent = detail;
    }
  }

  function syncJumpButton(st) {
    if (!jumpNewBtn) return;
    if (!st || !st.unreadCount || nearBottom) {
      jumpNewBtn.hidden = true;
      return;
    }
    jumpNewBtn.hidden = false;
    const next = t('chat2_new_below', { n: st.unreadCount });
    if (jumpNewBtn.textContent !== next) jumpNewBtn.textContent = next;
  }

  function updateAnnouncer(st, addedIds) {
    if (!announcerEl || !addedIds?.length) return;
    for (let i = addedIds.length - 1; i >= 0; i--) {
      const it = st.items.get(addedIds[i]);
      if (it?.kind === 'assistant' && it.text) {
        announcerEl.textContent = it.text.slice(0, 180);
        break;
      }
    }
  }

  function applySearchHighlight(query) {
    currentSearchQuery = String(query || '').trim().toLowerCase();
    searchMatchEls = [];
    searchMatchIdx = -1;
    const nav = document.getElementById('chat-search-nav');
    const countEl = document.getElementById('chat-search-count');
    if (!feedEl) return;

    for (const prevHit of feedEl.querySelectorAll('.c2-search-match, .c2-search-match-active')) {
      prevHit.classList.remove('c2-search-match', 'c2-search-match-active');
    }

    if (!currentSearchQuery) {
      if (nav) nav.hidden = true;
      return;
    }

    for (const blkEl of feedEl.children) {
      const txt = blkEl.textContent?.toLowerCase() || '';
      if (txt.includes(currentSearchQuery)) {
        blkEl.classList.add('c2-search-match');
        searchMatchEls.push(blkEl);
      }
    }

    if (nav) nav.hidden = false;
    if (searchMatchEls.length) {
      searchMatchIdx = searchMatchEls.length - 1;
      focusSearchMatch(searchMatchIdx);
    } else if (countEl) {
      countEl.textContent = t('chat2_search_none');
    }
  }

  function focusSearchMatch(idx) {
    const countEl = document.getElementById('chat-search-count');
    for (const el of searchMatchEls) el.classList.remove('c2-search-match-active');
    if (!searchMatchEls.length) {
      if (countEl) countEl.textContent = t('chat2_search_none');
      return;
    }
    searchMatchIdx = ((idx % searchMatchEls.length) + searchMatchEls.length) % searchMatchEls.length;
    const target = searchMatchEls[searchMatchIdx];
    target.classList.add('c2-search-match-active');
    target.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    if (countEl) {
      countEl.textContent = t('chat2_search_matches', { cur: searchMatchIdx + 1, total: searchMatchEls.length });
    }
  }

  function stepSearchMatch(delta) {
    if (!searchMatchEls.length) return;
    focusSearchMatch(searchMatchIdx + delta);
  }

  function isActiveForCurrent() {
    const cur = app().getCurrent?.();
    const prefs = app().getUiPrefs?.();
    if (!prefs?.chatV2 || !cur || cur.agent === 'shell') return false;
    return true;
  }

  function isUnsupportedForCurrent() {
    const cur = app().getCurrent?.();
    const prefs = app().getUiPrefs?.();
    if (!prefs?.chatV2 || !cur || cur.agent === 'shell') return false;
    const st = store()?.get(cur.id);
    return !!(st && st.supported === false);
  }

  function syncHostVisibility() {
    const c2 = document.getElementById('chat2');
    const chatView = document.getElementById('chat-view');
    const legacyList = document.getElementById('chat-messages');
    const legacyBar = document.getElementById('chat-live-bar');
    const legacyNote = document.getElementById('chat-note');
    const active = visible && isActiveForCurrent();

    if (chatView) chatView.classList.toggle('chat-v2-active', active);
    if (c2) c2.hidden = !active;
    if (legacyList) legacyList.hidden = active;
    if (legacyNote) legacyNote.hidden = active;
    if (legacyBar && active) legacyBar.hidden = true;
    app().perfHud?.observe?.();
    app().syncDock?.();
  }

  function renderActive({ initialOpen = false, preserveAnchor = false, prevHeight = 0, prevTop = 0, addedIds = [] } = {}) {
    if (!ensureHostDom() || !activeSessionId) return;
    const session = app().getCurrent?.();
    if (!session || session.id !== activeSessionId) return;
    const st = store().get(activeSessionId);
    if (!st) return;

    const t0 = app().perfHud?.enabled ? performance.now() : 0;
    const stickBottom = !initialOpen && !preserveAnchor && isAtBottom();

    const prefs = app().getUiPrefs?.() || {};
    const live = app().sessionLiveState ? app().sessionLiveState(session) : session.liveState;
    const isWorking = live === 'working';

    if (lastRenderSessionId !== activeSessionId) {
      feedEl.innerHTML = '';
      lastFeedBlocks.clear();
      lastRenderSessionId = activeSessionId;
      lastWorkingSig = '';
    }

    if (st.supported === false) {
      feedEl.innerHTML = '';
      lastFeedBlocks.clear();
      const empty = document.createElement('div');
      empty.className = 'c2-empty c2-no-adapter';
      const msgEl = document.createElement('p');
      msgEl.className = 'c2-no-adapter-msg';
      msgEl.textContent = t('chat2_no_adapter');
      const termBtn = document.createElement('button');
      termBtn.type = 'button';
      termBtn.className = 'btn accent';
      termBtn.textContent = t('tab_terminal');
      termBtn.onclick = () => app().setView?.('terminal');
      empty.append(msgEl, termBtn);
      feedEl.appendChild(empty);
      const galBtn = document.getElementById('chat-gallery-btn');
      if (galBtn) galBtn.hidden = true;
      syncWorkingIndicator(session, st);
      syncJumpButton(st);
      return;
    }

    const blocks = store().buildBlocks(st, {
      isWorking,
      alwaysExpandSteps: !!prefs.chatSteps
    });

    if (!blocks.length) {
      feedEl.innerHTML = `<div class="c2-empty">${esc(t('chat2_empty'))}</div>`;
      lastFeedBlocks.clear();
    } else {
      const emptyEl = feedEl.querySelector('.c2-empty');
      if (emptyEl) emptyEl.remove();

      const wantedIds = new Set();
      let cursor = feedEl.firstElementChild;

      for (const block of blocks) {
        wantedIds.add(block.id);
        const existing = lastFeedBlocks.get(block.id);

        if (existing && existing.sig === block.sig) {
          // Completely unchanged block -> zero DOM mutations!
          if (existing.el !== cursor) {
            feedEl.insertBefore(existing.el, cursor);
          } else {
            cursor = cursor.nextElementSibling;
          }
          continue;
        }

        if (existing && existing.block?.type === 'group' && block.type === 'group' && existing.hadHeader === block.showAgentHeader) {
          reconcileGroupNode(existing, block, st, session);
          if (existing.el !== cursor) {
            feedEl.insertBefore(existing.el, cursor);
          } else {
            cursor = cursor.nextElementSibling;
          }
          continue;
        }

        const nextEntry = createBlockNode(block, st, session);
        if (existing) {
          existing.el.replaceWith(nextEntry.el);
          if (cursor === existing.el) cursor = nextEntry.el.nextElementSibling;
        } else {
          feedEl.insertBefore(nextEntry.el, cursor);
        }
        lastFeedBlocks.set(block.id, nextEntry);
      }

      for (const [id, entry] of lastFeedBlocks) {
        if (!wantedIds.has(id)) {
          entry.el.remove();
          lastFeedBlocks.delete(id);
        }
      }
    }

    syncSentinel(st);
    renderOutbox();
    syncWorkingIndicator(session, st);
    const galBtn = document.getElementById('chat-gallery-btn');
    if (galBtn) {
      const galCount = (store().getMediaGallery?.(activeSessionId) || []).length;
      galBtn.hidden = galCount === 0;
      if (galCount > 0) {
        galBtn.textContent = t('media_gallery_btn', { n: galCount });
        galBtn.onclick = () => global.DeckChat?.media?.openGallery?.(activeSessionId);
      }
    }

    if (initialOpen) {
      scrollToBottom(false, { immediate: true });
    } else if (preserveAnchor) {
      const delta = scrollEl.scrollHeight - prevHeight;
      scrollEl.scrollTop = prevTop + delta;
      lastScrollTop = scrollEl.scrollTop;
      hasLastScrollTop = true;
      scrollDirAccum = 0;
    } else if (stickBottom) {
      scrollToBottom(false);
      st.unreadCount = 0;
    } else if (addedIds.length) {
      st.unreadCount = (st.unreadCount || 0) + addedIds.length;
    }
    syncJumpButton(st);

    global.DeckChat?.select?.reapplyHighlights?.(activeSessionId);

    if (currentSearchQuery) applySearchHighlight(currentSearchQuery);

    if (t0 && app().perfHud?.recordRender) {
      app().perfHud.recordRender(performance.now() - t0);
    }
  }

  function subscribeSession(session) {
    if (!session || session.agent === 'shell') return;
    if (subscribedSessionId && subscribedSessionId !== session.id) {
      app().sendWs?.({ type: 'chat:unsubscribe', id: subscribedSessionId });
    }
    const st = store().touch(session.id);
    const hasCached = st.items.size > 0 && st.rev > 0;
    st._pendingDeltaInit = hasCached;
    const ok = app().sendWs?.({
      type: 'chat:subscribe',
      id: session.id,
      ...(hasCached ? { since: st.rev } : {}),
      limit: 80
    });
    subscribedSessionId = ok ? session.id : null;
  }

  function open(session) {
    cancelPinBottom();
    hasLastScrollTop = false;
    scrollDirAccum = 0;
    activeSessionId = session?.id || null;
    syncHostVisibility();
    if (!session || !isActiveForCurrent()) {
      if (subscribedSessionId && subscribedSessionId !== activeSessionId) {
        app().sendWs?.({ type: 'chat:unsubscribe', id: subscribedSessionId });
        subscribedSessionId = null;
      }
      return;
    }

    const st = store().touch(session.id);
    if (st.items.size > 0) {
      renderActive({ initialOpen: true });
    } else if (ensureHostDom()) {
      const galBtn = document.getElementById('chat-gallery-btn');
      if (galBtn) galBtn.hidden = true;
      feedEl.innerHTML = `<div class="c2-empty">${esc(t('chat2_loading'))}</div>`;
      lastFeedBlocks.clear();
      lastRenderSessionId = activeSessionId;
    }
    global.DeckChat?.interact?.closeDrawer?.();
    global.DeckChat?.composer?.open?.(session);
    global.DeckChat?.interact?.render?.();
    subscribeSession(session);
  }

  function resync() {
    const cur = app().getCurrent?.();
    if (!cur || !isActiveForCurrent()) return;
    if (subscribedSessionId !== cur.id) {
      subscribeSession(cur);
      return;
    }
    const st = store().touch(cur.id);
    const hasCached = st.items.size > 0 && st.rev > 0;
    st._pendingDeltaInit = hasCached;
    app().sendWs?.({
      type: 'chat:resync',
      id: cur.id,
      ...(hasCached ? { since: st.rev } : {}),
      limit: 80
    });
  }

  function setVisible(isVis) {
    visible = !!isVis;
    syncHostVisibility();
    if (!visible) {
      cancelPinBottom();
      hasLastScrollTop = false;
      scrollDirAccum = 0;
      global.DeckChat?.interact?.closeDrawer?.();
    }
    if (visible && activeSessionId && isActiveForCurrent()) {
      const cur = app().getCurrent?.();
      if (cur) resync();
      renderActive({ initialOpen: true });
    }
    global.DeckChat?.composer?.syncState?.();
    global.DeckChat?.interact?.render?.();
  }

  function close(sessionId) {
    if (!sessionId) return;
    if (subscribedSessionId === sessionId) {
      app().sendWs?.({ type: 'chat:unsubscribe', id: sessionId });
      subscribedSessionId = null;
    }
    store().remove(sessionId);
    if (activeSessionId === sessionId) {
      activeSessionId = null;
      lastFeedBlocks.clear();
      if (feedEl) feedEl.innerHTML = '';
    }
  }

  function onMessage(msg) {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'chat:init' && msg.id) {
      if (msg.link) global.DeckClaude?.apply?.(msg.id, msg.link);
      const prev = store().get(msg.id);
      const isDelta = !!(prev?._pendingDeltaInit && prev.items.size > 0);
      if (prev) prev._pendingDeltaInit = false;

      if (msg.supported === false) {
        store().applyInit(msg.id, msg, { isDelta: false });
        if (msg.id === activeSessionId && isActiveForCurrent()) {
          syncHostVisibility();
          renderActive({ initialOpen: true });
          global.DeckChat?.interact?.render?.();
        }
        return;
      }

      const res = store().applyInit(msg.id, msg, { isDelta });
      if (msg.id === activeSessionId && isActiveForCurrent()) {
        syncHostVisibility();
        renderActive({ initialOpen: !isDelta, addedIds: isDelta ? res.addedIds : [] });
        global.DeckChat?.interact?.render?.();
      }
      return;
    }

    if (msg.type === 'chat:link' && msg.id) {
      global.DeckClaude?.apply?.(msg.id, msg.link || null);
      return;
    }

    if (msg.type === 'chat:interaction' && msg.id) {
      store().applyInteraction(msg.id, msg.interaction || null);
      if (msg.id === activeSessionId && isActiveForCurrent()) {
        global.DeckChat?.interact?.render?.();
      }
      return;
    }

    if (msg.type === 'chat:voice' && msg.id) {
      store().applyVoice(msg.id, msg.voice || null);
      if (msg.id === activeSessionId && isActiveForCurrent()) {
        global.DeckChat?.interact?.render?.();
      }
      return;
    }

    if (msg.type === 'chat:items' && msg.id) {
      const st = store().get(msg.id);
      if (!st) return;
      const res = store().applyItems(msg.id, msg.items, msg.rev);
      if (res.hadNewTurnEnd && !app().getUiPrefs?.()?.chatSteps) {
        // Collapse auto-opened groups once turn completes unless user manually toggled
        for (const [gid, openFlag] of st.expandedGroups) {
          if (!st.manualGroups.has(gid) && openFlag) st.expandedGroups.set(gid, false);
        }
      }
      if (msg.id === activeSessionId && visible && isActiveForCurrent()) {
        renderActive({ addedIds: res.addedIds });
        updateAnnouncer(st, res.addedIds);
        if (st.interaction?.toolCallId && res.changedIds.includes(st.interaction.toolCallId)) {
          global.DeckChat?.interact?.render?.({ force: true });
        }
      } else if (res.addedIds.length) {
        st.unreadCount = (st.unreadCount || 0) + res.addedIds.length;
      }
      return;
    }

    if (msg.type === 'chat:meta' && msg.id) {
      store().applyMeta(msg.id, msg.meta);
      return;
    }

    if (msg.type === 'chat:outbox' && msg.id) {
      store().applyOutbox(msg.id, msg.entries);
      if (msg.id === activeSessionId && visible && isActiveForCurrent()) {
        const atBot = isAtBottom();
        renderOutbox();
        if (atBot) scrollToBottom(false);
      }
    }
  }

  function onStatus(session) {
    if (!session || session.id !== activeSessionId) return;
    global.DeckChat?.composer?.syncState?.();
    if (!visible || !isActiveForCurrent()) return;
    const st = store().get(session.id);
    const live = app().sessionLiveState ? app().sessionLiveState(session) : session.liveState;
    const working = live === 'working';
    syncWorkingIndicator(session, st);
    if (wasWorking && !working) {
      renderActive();
    } else if (working !== wasWorking) {
      renderActive();
    }
    wasWorking = working;
  }

  function onSocketReady() {
    if (!isActiveForCurrent()) return;
    const cur = app().getCurrent?.();
    if (cur) subscribeSession(cur);
  }

  function onPrefsChanged() {
    const cur = app().getCurrent?.();
    syncHostVisibility();
    if (!cur) return;
    if (isActiveForCurrent()) {
      open(cur);
      if (visible) renderActive({ initialOpen: false });
    } else if (subscribedSessionId) {
      app().sendWs?.({ type: 'chat:unsubscribe', id: subscribedSessionId });
      subscribedSessionId = null;
    }
  }

  function onStepsPrefChanged() {
    if (!activeSessionId || !isActiveForCurrent()) return;
    const st = store().get(activeSessionId);
    if (st) {
      const always = !!app().getUiPrefs?.()?.chatSteps;
      for (const k of st.manualGroups) {
        st.expandedGroups.set(k, always);
      }
      renderActive();
    }
  }

  function onLanguageChanged() {
    if (activeSessionId && isActiveForCurrent()) {
      lastRenderSessionId = '';
      if (visible) renderActive();
    }
    global.DeckChat?.select?.syncTray?.();
    global.DeckChat?.composer?.syncState?.();
    global.DeckChat?.interact?.render?.({ force: true });
  }

  function onSearch(q) {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => applySearchHighlight(q), 120);
  }

  async function onSearchSubmit(q) {
    applySearchHighlight(q);
    const needle = String(q || '').trim();
    if (!needle || !activeSessionId || !app().data) return;
    try {
      const pg = await app().data(`/sessions/${encodeURIComponent(activeSessionId)}/chat?q=${encodeURIComponent(needle)}&limit=100`);
      if (Array.isArray(pg?.items) && pg.items.length) {
        store().applyItems(activeSessionId, pg.items, pg.rev);
        renderActive();
        applySearchHighlight(needle);
      }
    } catch {}
  }

  function scrollToItem(itemId) {
    if (!itemId || !feedEl) return false;
    const st = store().get(activeSessionId);
    let target = feedEl.querySelector(`[data-id="${CSS.escape(itemId)}"]`) ||
      feedEl.querySelector(`[data-item-id="${CSS.escape(itemId)}"]`);
    if (!target && st) {
      for (const blk of feedEl.children) {
        const sRow = blk.querySelector(`[data-item-id="${CSS.escape(itemId)}"]`);
        if (sRow) {
          const gid = blk.dataset.id;
          if (gid) {
            st.manualGroups.add(gid);
            st.expandedGroups.set(gid, true);
            renderActive();
            target = feedEl.querySelector(`[data-item-id="${CSS.escape(itemId)}"]`);
          }
          break;
        }
      }
    }
    if (!target) return false;
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target.classList.add('c2-jump-flash');
    setTimeout(() => target.classList.remove('c2-jump-flash'), 1200);
    return true;
  }

  /** Zu einer bestimmten Nachricht springen; ältere Seiten werden dafür nachgeladen. */
  async function jumpTo(sessionId, itemId) {
    const until = Date.now() + 9000;
    for (let pages = 0; pages < 20 && Date.now() < until;) {
      if (activeSessionId === sessionId && scrollToItem(itemId)) return true;
      const st = store().get(sessionId);
      if (activeSessionId !== sessionId || !st || !st.order?.length || st.loadingMore) { await new Promise(r => setTimeout(r, 80)); continue; }
      if (!st.hasMore) return false;
      pages++;
      await triggerLoadOlder();
    }
    return false;
  }

  global.DeckChat = Object.assign(global.DeckChat || {}, {
    jumpTo,
    open,
    close,
    resync,
    setVisible,
    onMessage,
    onStatus,
    onSocketReady,
    onPrefsChanged,
    onLanguageChanged,
    onStepsPrefChanged,
    onSearch,
    onSearchSubmit,
    isActiveForCurrent,
    isUnsupportedForCurrent,
    isDrawerOpen: () => !!global.DeckChat?.interact?.isDrawerOpen?.(),
    render: () => renderActive(),
    renderOutbox: renderOutboxSectionAndScroll,
    setCompact,
    onComposerBlur,
    scrollToBottom,
    scrollToItem
  });

  // Self-bootstrap if session was already selected before defer scripts ran
  const cur = app().getCurrent?.();
  if (cur) {
    visible = app().getView?.() === 'chat';
    open(cur);
    if (visible) renderActive({ initialOpen: true });
    app().syncDock?.();
  }
})(typeof window !== 'undefined' ? window : globalThis);
