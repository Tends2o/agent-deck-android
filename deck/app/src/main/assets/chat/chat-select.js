'use strict';
(function (global) {
  const STORAGE_PREFIX = 'deck-annots-';
  const AUTO_KEY = 'deck-annot-auto';
  const SEL_DEBOUNCE_MS = 140;

  let popEl = null;
  let selTimer = 0;
  let pendingSel = null;
  let listenersBound = false;

  function app() {
    return global.DeckApp || {};
  }

  function chat() {
    return global.DeckChat || {};
  }

  function t(key, vars) {
    return app().t ? app().t(key, vars) : key;
  }

  function esc(v) {
    return app().esc ? app().esc(v) : String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function currentSid() {
    return app().getCurrent?.()?.id || '';
  }

  function storageGet(k) {
    try { return global.localStorage?.getItem(k) ?? null; } catch { return null; }
  }

  function storageSet(k, v) {
    try { global.localStorage?.setItem(k, v); } catch {}
  }

  function storageRemove(k) {
    try { global.localStorage?.removeItem(k); } catch {}
  }

  function list(sessionId = currentSid()) {
    if (!sessionId) return [];
    try {
      const parsed = JSON.parse(storageGet(STORAGE_PREFIX + sessionId) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveList(sessionId, items) {
    if (!sessionId) return;
    if (!items || !items.length) {
      storageRemove(STORAGE_PREFIX + sessionId);
    } else {
      storageSet(STORAGE_PREFIX + sessionId, JSON.stringify(items));
    }
    syncTray(sessionId);
    chat().composer?.syncState?.();
    reapplyHighlights(sessionId);
  }

  function add(sessionId, entry) {
    const sid = sessionId || currentSid();
    if (!sid || !entry) return null;
    const item = {
      id: 'an-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
      kind: entry.kind || 'quote',
      ...(entry.itemId ? { itemId: entry.itemId } : {}),
      ...(entry.quote ? { quote: String(entry.quote) } : {}),
      ...(entry.file ? { file: String(entry.file) } : {}),
      ...(Number.isFinite(Number(entry.line)) ? { line: Number(entry.line) } : {}),
      ...(entry.source ? { source: String(entry.source) } : {}),
      ...(entry.imagePath ? { imagePath: String(entry.imagePath) } : {}),
      ...(entry.originalPath ? { originalPath: String(entry.originalPath) } : {}),
      ...(Array.isArray(entry.markers) && entry.markers.length ? { markers: entry.markers } : {}),
      note: String(entry.note || ''),
      created: Date.now()
    };
    const items = list(sid);
    items.push(item);
    saveList(sid, items);
    return item;
  }

  function update(sessionId, id, patch) {
    const sid = sessionId || currentSid();
    if (!sid || !id) return false;
    const items = list(sid);
    const idx = items.findIndex(x => x.id === id);
    if (idx < 0) return false;
    items[idx] = { ...items[idx], ...patch };
    saveList(sid, items);
    return true;
  }

  function remove(sessionId, id) {
    const sid = sessionId || currentSid();
    if (!sid || !id) return false;
    const items = list(sid).filter(x => x.id !== id);
    saveList(sid, items);
    return true;
  }

  function clear(sessionId = currentSid()) {
    if (!sessionId) return;
    saveList(sessionId, []);
  }

  function isAutoInclude() {
    return storageGet(AUTO_KEY) !== '0';
  }

  function setAutoInclude(on) {
    storageSet(AUTO_KEY, on ? '1' : '0');
    syncTray();
    chat().composer?.syncState?.();
  }

  function circledNum(n) {
    const num = Number(n);
    if (Number.isInteger(num) && num >= 1 && num <= 10) {
      return String.fromCharCode(0x245f + num);
    }
    return `(${num})`;
  }

  function shortText(s, max = 72) {
    const clean = String(s || '').replace(/\s+/g, ' ').trim();
    return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
  }

  function formatEntryLine(item, idx) {
    const numPrefix = `${idx + 1}. `;
    if (item.kind === 'line') {
      const srcKey = `annot_source_${item.source || 'code'}`;
      const srcLabel = t(srcKey) !== srcKey ? t(srcKey) : (item.source || 'code');
      return numPrefix + t('annot_fmt_line', {
        file: item.file || 'file',
        line: item.line ?? 1,
        source: srcLabel,
        note: item.note || ''
      });
    }
    if (item.kind === 'image') {
      const p = item.imagePath || item.originalPath || '';
      const markers = Array.isArray(item.markers) ? item.markers.filter(m => m && (m.note || m.num)) : [];
      if (markers.length) {
        const markersStr = markers
          .map(m => `${circledNum(m.num)} "${String(m.note || '').trim()}"`)
          .join(', ');
        return numPrefix + t('annot_fmt_image', { path: p, markers: markersStr });
      }
      return numPrefix + t('annot_fmt_image_plain', { path: p });
    }
    return numPrefix + t('annot_fmt_quote', {
      quote: shortText(item.quote || ''),
      note: item.note || ''
    });
  }

  function formatBlock(sessionId = currentSid()) {
    const items = list(sessionId);
    if (!items.length) return '';
    const rows = items.map((it, idx) => formatEntryLine(it, idx));
    return `${t('annot_block_header')}\n${rows.join('\n')}`;
  }

  function consumeForSend(sessionId = currentSid()) {
    const block = formatBlock(sessionId);
    if (block) clear(sessionId);
    return block;
  }

  function hasAutoPending(sessionId = currentSid()) {
    return isAutoInclude() && list(sessionId).length > 0;
  }

  function quoteIntoComposer(text) {
    const raw = String(text || '').trim();
    if (!raw) return;
    const quoted = raw.split(/\r?\n/).map(line => '> ' + line).join('\n') + '\n\n';
    chat().composer?.insertText?.(quoted, true);
  }

  function clearDomMarks() {
    if (typeof global.CSS !== 'undefined' && global.CSS.highlights) {
      try { global.CSS.highlights.delete('deck-annot'); } catch {}
    }
    if (typeof document === 'undefined') return;
    const feed = document.getElementById('c2-feed');
    if (!feed) return;
    for (const mark of [...feed.querySelectorAll('mark.c2-annot-mark')]) {
      const parent = mark.parentNode;
      if (!parent) continue;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      mark.remove();
      parent.normalize?.();
    }
  }

  function findTextRangeInRoot(rootEl, needle) {
    if (!rootEl || !needle || typeof document === 'undefined') return null;
    const firstLine = needle.split(/\r?\n/)[0].trim();
    const target = firstLine.length >= 2 ? firstLine.slice(0, 80) : needle.trim().slice(0, 80);
    if (!target) return null;

    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || parent.closest('button, .c2-cb-head, .c2-step-btn, mark.c2-annot-mark')) continue;
      const val = node.nodeValue || '';
      const pos = val.indexOf(target);
      if (pos >= 0) {
        const range = document.createRange();
        range.setStart(node, pos);
        range.setEnd(node, Math.min(val.length, pos + target.length));
        return range;
      }
    }
    return null;
  }

  function reapplyHighlights(sessionId = currentSid()) {
    if (typeof document === 'undefined') return;
    clearDomMarks();
    const feed = document.getElementById('c2-feed');
    if (!feed || !sessionId || sessionId !== currentSid()) return;
    const quoteItems = list(sessionId).filter(a => a.kind === 'quote' && a.quote);
    if (!quoteItems.length) return;

    const useCssHighlight = typeof global.CSS !== 'undefined' && global.CSS.highlights && typeof global.Highlight === 'function';
    const ranges = [];

    for (const a of quoteItems) {
      let root = null;
      if (a.itemId) {
        root = feed.querySelector(`[data-id="${CSS.escape(a.itemId)}"]`) ||
          feed.querySelector(`[data-item-id="${CSS.escape(a.itemId)}"]`);
      }
      const range = findTextRangeInRoot(root || feed, a.quote) || findTextRangeInRoot(feed, a.quote);
      if (!range) continue;

      if (useCssHighlight) {
        ranges.push(range);
      } else {
        try {
          const mark = document.createElement('mark');
          mark.className = 'c2-annot-mark';
          mark.dataset.annotId = a.id;
          range.surroundContents(mark);
        } catch {}
      }
    }

    if (useCssHighlight && ranges.length) {
      try {
        global.CSS.highlights.set('deck-annot', new global.Highlight(...ranges));
      } catch {}
    }
  }

  function openQuoteNoteModal({ quote, itemId }) {
    const sid = currentSid();
    if (!sid || !quote) return;
    app().modal?.(t('annot_note_title'), `
      <blockquote class="c2-annot-quote-preview">${esc(shortText(quote, 240))}</blockquote>
      <form id="c2-annot-note-form">
        <label class="form-field">
          <textarea id="c2-annot-note-input" rows="3" placeholder="${esc(t('annot_note_placeholder'))}" required></textarea>
        </label>
        <div class="form-actions">
          <button type="button" class="btn" id="c2-annot-note-cancel">${esc(t('annot_cancel'))}</button>
          <button type="submit" class="btn accent">${esc(t('annot_add_tray'))}</button>
        </div>
      </form>`);
    const inp = document.getElementById('c2-annot-note-input');
    const cancelBtn = document.getElementById('c2-annot-note-cancel');
    if (cancelBtn) cancelBtn.onclick = () => app().closeModal?.();
    inp?.focus();
    const form = document.getElementById('c2-annot-note-form');
    if (form) {
      form.onsubmit = e => {
        e.preventDefault();
        const note = inp?.value?.trim() || '';
        if (!note) return;
        add(sid, { kind: 'quote', itemId, quote, note });
        app().closeModal?.();
        app().toast?.(t('annot_added'));
      };
    }
  }

  function openLineCommentPrompt({ itemId = '', file = '', line = 1, source = 'code', snippet = '' } = {}) {
    const sid = currentSid();
    if (!sid) return;
    const cleanFile = file ? (app().shortPath ? app().shortPath(file) : file.split('/').pop() || file) : source;
    app().modal?.(t('annot_line_title', { n: line }), `
      ${cleanFile ? `<div class="small-text dim">${esc(cleanFile)}</div>` : ''}
      ${snippet ? `<pre class="c2-annot-snippet"><code>${esc(shortText(snippet, 200))}</code></pre>` : ''}
      <form id="c2-line-form">
        <label class="form-field">
          <textarea id="c2-line-note" rows="3" placeholder="${esc(t('annot_note_placeholder'))}" required></textarea>
        </label>
        <div class="form-actions">
          <button type="button" class="btn" id="c2-line-cancel">${esc(t('annot_cancel'))}</button>
          <button type="submit" class="btn accent">${esc(t('annot_add_tray'))}</button>
        </div>
      </form>`);
    const inp = document.getElementById('c2-line-note');
    document.getElementById('c2-line-cancel').onclick = () => app().closeModal?.();
    inp?.focus();
    document.getElementById('c2-line-form').onsubmit = e => {
      e.preventDefault();
      const note = inp?.value?.trim() || '';
      if (!note) return;
      add(sid, { kind: 'line', itemId, file: file || cleanFile, line: Number(line) || 1, source, quote: snippet, note });
      app().closeModal?.();
      app().toast?.(t('annot_added'));
    };
  }

  function insertIntoComposer(sessionId = currentSid()) {
    const block = consumeForSend(sessionId);
    if (!block) return false;
    chat().composer?.insertText?.((chat().composer?.hasText?.() ? '\n\n' : '') + block + '\n', true);
    return true;
  }

  function openTrayModal(sessionId = currentSid()) {
    const sid = sessionId || currentSid();
    const items = list(sid);
    if (!items.length) {
      app().modal?.(t('annot_modal_title'), `<p class="dim">${esc(t('annot_modal_empty'))}</p>`);
      return;
    }

    const renderModalBody = () => {
      const curItems = list(sid);
      if (!curItems.length) {
        app().closeModal?.();
        return;
      }
      const rowsHtml = curItems.map((it, idx) => {
        const label = it.kind === 'line'
          ? `${it.file || 'file'}:${it.line}`
          : it.kind === 'image'
            ? (it.imagePath?.split('/').pop() || 'image')
            : `"${shortText(it.quote || '', 64)}"`;
        const sub = it.kind === 'image' && it.markers?.length
          ? it.markers.map(m => `${circledNum(m.num)} ${m.note}`).join(' · ')
          : it.note;
        return `
          <div class="c2-tray-row" data-annot-id="${esc(it.id)}">
            <div class="c2-tray-row-main">
              <div class="c2-tray-row-title">${idx + 1}. ${esc(label)}</div>
              ${sub ? `<div class="c2-tray-row-note">${esc(sub)}</div>` : ''}
            </div>
            <div class="c2-tray-row-acts">
              ${it.itemId ? `<button type="button" class="c2-mini-btn" data-act="jump">${esc(t('annot_jump'))}</button>` : ''}
              ${it.kind !== 'image' ? `<button type="button" class="c2-mini-btn" data-act="edit">${esc(t('annot_edit'))}</button>` : ''}
              <button type="button" class="c2-mini-btn" data-act="del">${esc(t('annot_delete'))}</button>
            </div>
          </div>`;
      }).join('');

      app().modal?.(t('annot_modal_title'), `
        <div class="c2-tray-list">${rowsHtml}</div>
        <div class="form-actions">
          <button type="button" class="btn danger" id="c2-tray-clear">${esc(t('annot_clear_all'))}</button>
          <button type="button" class="btn accent" id="c2-tray-insert">${esc(t('annot_tray_send'))}</button>
        </div>`);

      const body = document.getElementById('modal-body');
      if (!body) return;
      for (const row of body.querySelectorAll('.c2-tray-row')) {
        const aid = row.dataset.annotId;
        const entry = curItems.find(x => x.id === aid);
        row.querySelector('[data-act="del"]')?.addEventListener('click', () => {
          remove(sid, aid);
          renderModalBody();
        });
        row.querySelector('[data-act="jump"]')?.addEventListener('click', () => {
          if (entry?.itemId) {
            app().closeModal?.();
            app().setView?.('chat');
            chat().scrollToItem?.(entry.itemId);
          }
        });
        row.querySelector('[data-act="edit"]')?.addEventListener('click', () => {
          const formHtml = `
            <form id="c2-edit-annot-form">
              <label class="form-field"><textarea id="c2-edit-annot-val" rows="3" required>${esc(entry?.note || '')}</textarea></label>
              <div class="form-actions">
                <button type="button" class="btn" id="c2-edit-annot-back">${esc(t('annot_cancel'))}</button>
                <button type="submit" class="btn accent">${esc(t('annot_done'))}</button>
              </div>
            </form>`;
          app().modal?.(t('annot_edit'), formHtml);
          document.getElementById('c2-edit-annot-back').onclick = () => renderModalBody();
          document.getElementById('c2-edit-annot-form').onsubmit = e => {
            e.preventDefault();
            const val = document.getElementById('c2-edit-annot-val')?.value?.trim() || '';
            if (val) update(sid, aid, { note: val });
            renderModalBody();
          };
        });
      }
      document.getElementById('c2-tray-clear').onclick = () => {
        clear(sid);
        app().closeModal?.();
      };
      document.getElementById('c2-tray-insert').onclick = () => {
        app().closeModal?.();
        insertIntoComposer(sid);
      };
    };

    renderModalBody();
  }

  function syncTray(sessionId = currentSid()) {
    if (typeof document === 'undefined') return;
    const trayEl = document.getElementById('c2-annot-tray');
    if (!trayEl) return;
    const sid = sessionId || currentSid();
    const items = sid ? list(sid) : [];
    if (!items.length || !chat().isActiveForCurrent?.()) {
      trayEl.hidden = true;
      trayEl.innerHTML = '';
      return;
    }

    trayEl.hidden = false;
    trayEl.innerHTML = '';

    const countSpan = document.createElement('span');
    countSpan.className = 'c2-annot-tray-lbl';
    countSpan.textContent = t('annot_tray_count', { n: items.length });

    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'c2-mini-btn';
    viewBtn.textContent = t('annot_tray_view');
    viewBtn.onclick = () => openTrayModal(sid);

    const insBtn = document.createElement('button');
    insBtn.type = 'button';
    insBtn.className = 'c2-mini-btn';
    insBtn.textContent = t('annot_tray_send');
    insBtn.onclick = () => insertIntoComposer(sid);

    const autoBtn = document.createElement('button');
    autoBtn.type = 'button';
    const autoOn = isAutoInclude();
    autoBtn.className = 'c2-mini-btn c2-annot-auto' + (autoOn ? ' is-on' : '');
    autoBtn.setAttribute('aria-pressed', autoOn ? 'true' : 'false');
    autoBtn.textContent = t('annot_tray_auto');
    autoBtn.onclick = () => setAutoInclude(!isAutoInclude());

    trayEl.append(countSpan, viewBtn, insBtn, autoBtn);
  }

  function hidePopover() {
    pendingSel = null;
    if (popEl) popEl.hidden = true;
  }

  function ensurePopover() {
    if (typeof document === 'undefined') return null;
    if (popEl) return popEl;
    popEl = document.createElement('div');
    popEl.id = 'c2-sel-pop';
    popEl.className = 'c2-sel-pop';
    popEl.hidden = true;

    const mkBtn = (id, key, onTap) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.id = id;
      b.className = 'c2-sel-btn';
      b.textContent = t(key);
      b.onpointerdown = e => e.preventDefault();
      b.onclick = () => {
        const snap = pendingSel;
        try { global.getSelection?.()?.removeAllRanges?.(); } catch {}
        hidePopover();
        if (snap) onTap(snap);
      };
      return b;
    };

    const qBtn = mkBtn('c2-sel-quote', 'annot_quote', snap => quoteIntoComposer(snap.text));
    const aBtn = mkBtn('c2-sel-annot', 'annot_annotate', snap => openQuoteNoteModal({ quote: snap.text, itemId: snap.itemId }));
    const cBtn = mkBtn('c2-sel-copy', 'annot_copy', snap => app().copy?.(snap.text));
    popEl.append(qBtn, aBtn, cBtn);
    document.body.appendChild(popEl);
    return popEl;
  }

  function evaluateSelection() {
    if (typeof document === 'undefined') return;
    if (app().getView?.() !== 'chat' || !chat().isActiveForCurrent?.()) {
      hidePopover();
      return;
    }
    const sel = global.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      hidePopover();
      return;
    }
    const text = String(sel.toString() || '').trim();
    if (text.length < 2) {
      hidePopover();
      return;
    }
    const feed = document.getElementById('c2-feed');
    if (!feed) {
      hidePopover();
      return;
    }
    const range = sel.getRangeAt(0);
    const anc = range.commonAncestorContainer;
    const ancEl = anc?.nodeType === 1 ? anc : anc?.parentElement;
    if (!ancEl || !feed.contains(ancEl) || ancEl.closest('input, textarea, #c2-sel-pop')) {
      hidePopover();
      return;
    }
    const blk = ancEl.closest('.c2-block[data-id]');
    if (!blk) {
      hidePopover();
      return;
    }
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hidePopover();
      return;
    }

    const pop = ensurePopover();
    if (!pop) return;
    // Update labels in case UI language changed
    pop.querySelector('#c2-sel-quote').textContent = t('annot_quote');
    pop.querySelector('#c2-sel-annot').textContent = t('annot_annotate');
    pop.querySelector('#c2-sel-copy').textContent = t('annot_copy');

    pendingSel = { text, itemId: blk.dataset.id };
    pop.hidden = false;

    const compRect = document.getElementById('action-bar')?.getBoundingClientRect();
    const bottomLimit = compRect ? compRect.top - 6 : (window.innerHeight - 64);
    const popW = pop.offsetWidth || 230;
    const popH = pop.offsetHeight || 40;
    const cx = (rect.left + rect.right) / 2;
    const left = Math.max(8, Math.min(window.innerWidth - popW - 8, cx - popW / 2));
    // Prefer below selection so native Android selection bar above is unobstructed
    let top = rect.bottom + 8;
    if (top + popH > bottomLimit) {
      top = Math.max(8, rect.top - popH - 8);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function bindSelectionListeners() {
    if (listenersBound || typeof document === 'undefined') return;
    listenersBound = true;
    document.addEventListener('selectionchange', () => {
      clearTimeout(selTimer);
      selTimer = setTimeout(evaluateSelection, SEL_DEBOUNCE_MS);
    });
    document.addEventListener('pointerdown', e => {
      if (popEl && !popEl.hidden && !popEl.contains(e.target)) {
        hidePopover();
      }
    });
  }

  bindSelectionListeners();

  global.DeckChat = global.DeckChat || {};
  global.DeckChat.select = {
    list,
    add,
    update,
    remove,
    clear,
    isAutoInclude,
    setAutoInclude,
    hasAutoPending,
    formatBlock,
    consumeForSend,
    syncTray,
    reapplyHighlights,
    openLineCommentPrompt,
    openQuoteNoteModal,
    openTrayModal,
    evaluateSelection,
    hidePopover
  };
})(typeof window !== 'undefined' ? window : globalThis);
