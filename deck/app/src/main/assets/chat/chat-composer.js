'use strict';
(function (global) {
  const MAX_HISTORY = 50;
  const DRAFT_DEBOUNCE_MS = 300;
  const FILE_QUERY_DEBOUNCE_MS = 150;

  let hostEl = null;
  let chipsEl = null;
  let popEl = null;
  let inputEl = null;
  let attachBtn = null;
  let dictBtn = null;
  let liveBtn = null;
  let sendBtn = null;

  let currentSessionId = null;
  let attachments = [];
  let draftSaveTimer = 0;
  let fileQueryTimer = 0;
  let holdTimer = 0;
  let holdFired = false;
  let hardwareKbdDetected = false;

  // Popup state for slash commands / @files / history
  let popMode = null; // 'slash' | 'file' | 'history' | null
  let popItems = [];
  let popSelected = 0;
  let atMatchRange = null; // { start, end }

  // Diktierter Bereich. Gehört zu einem bestimmten Chat und wandert mit, wenn davor oder darin getippt wird.
  // { sid, start, end, original, value, last, skip }
  let dict = null;
  let tempPlaceholder = '';

  function app() {
    return global.DeckApp || {};
  }

  function store() {
    return global.DeckChatStore;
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

  function uuid() {
    if (global.crypto?.randomUUID) return global.crypto.randomUUID();
    return 'msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function fmtSize(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '';
    return app().size ? app().size(n) : (n > 1024 ? Math.round(n / 1024) + ' KB' : n + ' B');
  }

  function draftKey(sid) {
    return 'deck-draft-' + sid;
  }

  function historyKey(sid) {
    return 'deck-history-' + sid;
  }

  function loadHistory(sid) {
    if (!sid) return [];
    try {
      const list = JSON.parse(localStorage.getItem(historyKey(sid)) || '[]');
      return Array.isArray(list) ? list : [];
    } catch { return []; }
  }

  function pushHistory(sid, text) {
    if (!sid || !text || !text.trim()) return;
    const prev = loadHistory(sid).filter(x => x !== text);
    prev.unshift(text);
    try {
      localStorage.setItem(historyKey(sid), JSON.stringify(prev.slice(0, MAX_HISTORY)));
    } catch {}
  }

  function saveDraftNow() {
    if (!currentSessionId || !inputEl) return;
    const text = inputEl.value || '';
    const cleanAtts = attachments.map(a => ({
      name: a.name,
      path: a.path,
      mime: a.mime,
      size: a.size,
      w: a.w,
      h: a.h,
      blob: a.blob
    }));
    if (!text && !cleanAtts.length) {
      localStorage.removeItem(draftKey(currentSessionId));
      return;
    }
    try {
      localStorage.setItem(draftKey(currentSessionId), JSON.stringify({ text, attachments: cleanAtts }));
    } catch {}
  }

  function scheduleDraftSave() {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(saveDraftNow, DRAFT_DEBOUNCE_MS);
  }

  function loadDraft(sid) {
    if (!sid) return { text: '', attachments: [] };
    try {
      const raw = JSON.parse(localStorage.getItem(draftKey(sid)) || 'null');
      if (raw && typeof raw === 'object') {
        return {
          text: typeof raw.text === 'string' ? raw.text : '',
          attachments: Array.isArray(raw.attachments) ? raw.attachments : []
        };
      }
    } catch {}
    return { text: '', attachments: [] };
  }

  function clearDraft(sid) {
    clearTimeout(draftSaveTimer);
    if (sid) localStorage.removeItem(draftKey(sid));
  }

  function autoResize() {
    if (!inputEl) return;
    inputEl.style.height = 'auto';
    const maxPx = Math.max(120, Math.min(260, Math.round((window.innerHeight || 700) * 0.40)));
    const next = Math.max(36, Math.min(inputEl.scrollHeight, maxPx));
    inputEl.style.height = next + 'px';
  }

  function renderChips() {
    if (!chipsEl) return;
    chipsEl.innerHTML = '';
    if (!attachments.length) {
      chipsEl.hidden = true;
      return;
    }
    chipsEl.hidden = false;
    attachments.forEach((att, idx) => {
      const chip = document.createElement('div');
      chip.className = 'c2-comp-chip';
      const isImg = !!(att.previewUrl || att.blob || /\.(?:png|jpe?g|webp|gif|svg|bmp|avif)$/i.test(att.path || att.name || '') || String(att.mime || '').startsWith('image/'));
      const openAnnotateChip = () => {
        chat().annotate?.open?.({ ...att, sessionId: currentSessionId }, { sessionId: currentSessionId });
      };
      if (att.previewUrl || att.blob) {
        const img = document.createElement('img');
        img.className = 'c2-comp-thumb';
        img.alt = att.name || 'img';
        if (att.previewUrl) img.src = att.previewUrl;
        else if (att.blob && currentSessionId && app().fetchChatBlob) {
          app().fetchChatBlob(currentSessionId, att.blob).then(u => { img.src = u; }).catch(() => {});
        }
        if (isImg) {
          img.style.cursor = 'pointer';
          img.title = t('annot_annotate');
          img.onclick = openAnnotateChip;
        }
        chip.appendChild(img);
      }
      const lbl = document.createElement('span');
      lbl.className = 'c2-comp-chip-lbl';
      const meta = att.w && att.h ? `${att.w}×${att.h}` : fmtSize(att.size);
      lbl.textContent = (att.name || att.path?.split('/').pop() || 'file') + (meta ? ` · ${meta}` : '');
      if (isImg) {
        lbl.style.cursor = 'pointer';
        lbl.title = t('annot_annotate');
        lbl.onclick = openAnnotateChip;
      }
      chip.appendChild(lbl);

      if (isImg) {
        const ed = document.createElement('button');
        ed.type = 'button';
        ed.className = 'c2-comp-chip-edit';
        ed.setAttribute('aria-label', t('annot_annotate'));
        ed.title = t('annot_annotate');
        ed.textContent = '✎';
        ed.onclick = openAnnotateChip;
        chip.appendChild(ed);
      }

      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'c2-comp-chip-x';
      rm.setAttribute('aria-label', t('composer_remove_chip'));
      rm.textContent = '×';
      rm.onclick = () => {
        if (att.previewUrl) try { URL.revokeObjectURL(att.previewUrl); } catch {}
        attachments.splice(idx, 1);
        renderChips();
        scheduleDraftSave();
        syncState();
      };
      chip.appendChild(rm);
      chipsEl.appendChild(chip);
    });
  }

  function closePop() {
    popMode = null;
    popItems = [];
    popSelected = 0;
    atMatchRange = null;
    if (popEl) {
      popEl.hidden = true;
      popEl.innerHTML = '';
    }
  }

  function renderPop() {
    if (!popEl) return;
    if (!popMode) {
      popEl.hidden = true;
      popEl.innerHTML = '';
      return;
    }
    popEl.hidden = false;
    popEl.innerHTML = '';

    if (popMode === 'history') {
      const head = document.createElement('div');
      head.className = 'c2-pop-head';
      head.textContent = t('composer_history_title');
      popEl.appendChild(head);
    }

    if (!popItems.length) {
      const empty = document.createElement('div');
      empty.className = 'c2-pop-empty';
      empty.textContent = t('composer_no_matches');
      popEl.appendChild(empty);
      return;
    }

    popItems.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'c2-pop-item' + (idx === popSelected ? ' is-active' : '');
      const title = document.createElement('span');
      title.className = 'c2-pop-main';
      title.textContent = item.label;
      btn.appendChild(title);
      if (item.sub) {
        const sub = document.createElement('span');
        sub.className = 'c2-pop-sub';
        sub.textContent = item.sub;
        btn.appendChild(sub);
      }
      btn.onpointerdown = e => e.preventDefault();
      btn.onclick = () => applyPopSelection(idx);
      popEl.appendChild(btn);
    });
  }

  function applyPopSelection(idx) {
    const item = popItems[idx];
    if (!item || !inputEl) return;
    if (popMode === 'slash') {
      inputEl.value = item.value + ' ';
      inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
      closePop();
    } else if (popMode === 'file' && atMatchRange) {
      const val = inputEl.value;
      const before = val.slice(0, atMatchRange.start);
      const after = val.slice(atMatchRange.end);
      const inserted = '@' + item.value + ' ';
      inputEl.value = before + inserted + after;
      const nextPos = before.length + inserted.length;
      inputEl.setSelectionRange(nextPos, nextPos);
      closePop();
    } else if (popMode === 'history') {
      inputEl.value = item.value;
      inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
      closePop();
    }
    autoResize();
    scheduleDraftSave();
    syncState();
    inputEl.focus();
  }

  function checkAutocomplete() {
    if (!inputEl) return;
    const val = inputEl.value;
    const cur = inputEl.selectionStart ?? val.length;
    const curSess = app().getCurrent?.();

    // 1. Slash command popup when text starts with `/` and cursor is in the command token
    if (val.startsWith('/') && !/[\s\n]/.test(val.slice(0, cur)) && cur <= val.length && !val.includes('\n')) {
      const cmds = app().getConfig?.()?.agents?.[curSess?.agent]?.commands || [];
      const needle = val.toLowerCase();
      const matched = global.DeckClaude?.findCommands?.(curSess, needle)
        || cmds.filter(c => c.toLowerCase().includes(needle)).map(c => ({ label: c, value: c }));
      if (matched.length) {
        popMode = 'slash';
        popSelected = 0;
        popItems = matched;
        renderPop();
        return;
      }
    }

    // 2. @file mention query right before cursor
    const prefix = val.slice(0, cur);
    const atM = prefix.match(/(^|\s)@([^\s]{1,80})$/);
    if (atM && curSess?.id) {
      const query = atM[2];
      const start = prefix.length - query.length - 1;
      atMatchRange = { start, end: cur };
      clearTimeout(fileQueryTimer);
      const targetSid = curSess.id;
      fileQueryTimer = setTimeout(async () => {
        try {
          const res = await app().data?.(`/sessions/${encodeURIComponent(targetSid)}/find-files?q=${encodeURIComponent(query)}`);
          if (app().getCurrent?.()?.id !== targetSid) return;
          const files = Array.isArray(res?.files) ? res.files : [];
          popMode = 'file';
          popSelected = 0;
          popItems = files.slice(0, 20).map(f => ({ label: '@' + f.rel, value: f.rel }));
          renderPop();
        } catch {}
      }, FILE_QUERY_DEBOUNCE_MS);
      return;
    }

    if (popMode === 'slash' || popMode === 'file') {
      closePop();
    }
  }

  function formatAttachmentBlock(attList) {
    if (!Array.isArray(attList) || !attList.length) return '';
    const lines = ['[Anhänge]'];
    for (const a of attList) {
      if (!a?.path) continue;
      const isImg = a.mime?.startsWith('image/') || /\.(?:png|jpe?g|webp|gif|svg|bmp|avif)$/i.test(a.path);
      let meta = '';
      if (isImg) {
        meta = a.w && a.h ? `Bild, ${a.w}×${a.h}` : 'Bild';
      } else {
        const sz = fmtSize(a.size);
        meta = sz ? `Datei, ${sz}` : 'Datei';
      }
      lines.push(`- ${a.path} (${meta})`);
    }
    return lines.length > 1 ? lines.join('\n') : '';
  }

  function buildFullPrompt(cleanText, attList) {
    const clean = String(cleanText || '').trim();
    const block = formatAttachmentBlock(attList);
    if (!block) return clean;
    return clean ? `${clean}\n\n${block}` : block;
  }

  async function sendDirect(cleanText, attList = []) {
    const cur = app().getCurrent?.();
    if (!cur?.id) return false;
    const attsCopy = (attList || []).map(a => ({ ...a }));
    const fullText = buildFullPrompt(cleanText, attsCopy);
    if (!fullText.trim()) return false;

    const sid = cur.id;
    const clientMsgId = uuid();
    pushHistory(sid, cleanText || fullText);
    if (cur.agent === 'claude') global.DeckClaude?.noteCommand?.(cleanText);

    store()?.addOptimistic?.(sid, {
      clientMsgId,
      text: fullText,
      attachments: attsCopy,
      created: Date.now(),
      sentAt: Date.now(),
      state: 'sending'
    });
    chat().renderOutbox?.(true);

    try {
      const res = await app().post?.(`/sessions/${encodeURIComponent(sid)}/prompt`, {
        text: fullText,
        clientMsgId,
        attachments: attsCopy.map(a => ({ name: a.name, path: a.path, mime: a.mime, size: a.size, w: a.w, h: a.h, blob: a.blob }))
      });
      global.DeckMotion?.haptic('click');
      const st = res?.state || 'sent';
      store()?.resolveOptimistic?.(sid, clientMsgId, { state: st, sentAt: Date.now() });
      chat().renderOutbox?.(false);
      return true;
    } catch (err) {
      global.DeckMotion?.haptic('click');
      if (err?.status === 409 && err?.data && Object.hasOwn(err.data, 'interaction')) {
        store()?.resolveOptimistic?.(sid, clientMsgId, { state: 'failed', error: err.message || 'Interaktion offen' });
        store()?.applyInteraction?.(sid, err.data.interaction || null);
        chat().interact?.render?.();
        chat().renderOutbox?.(false);
        return false;
      }
      store()?.resolveOptimistic?.(sid, clientMsgId, { state: 'failed', error: err?.message || String(err) });
      chat().renderOutbox?.(false);
      return false;
    }
  }

  async function submitFromComposer() {
    if (!inputEl) return;
    const cur = app().getCurrent?.();
    if (!cur?.id) return;
    // Mitten im Diktat gesendet: erst den letzten Satz fertig schreiben lassen, dann abschicken.
    if (global.DeckVoice?.isFor?.('composer', cur.id)) {
      global.DeckVoice.finish({ sendAfter: true });
      return;
    }
    const cleanText = inputEl.value;
    const currentAtts = [...attachments];
    const hasAutoAnnot = !!chat().select?.hasAutoPending?.(cur.id);
    if (!cleanText.trim() && !currentAtts.length && !hasAutoAnnot) {
      const live = app().sessionLiveState ? app().sessionLiveState(cur) : cur.liveState;
      if (live === 'working') {
        const intr = app().getConfig?.()?.agents?.[cur.agent]?.interrupt || 'escape';
        global.DeckMotion?.haptic('click');
        await app().sendKey?.(intr);
      }
      return;
    }

    const annotBlock = hasAutoAnnot ? (chat().select?.consumeForSend?.(cur.id) || '') : '';
    const mergedText = annotBlock
      ? (cleanText.trim() ? `${cleanText.trimEnd()}\n\n${annotBlock}` : annotBlock)
      : cleanText;

    inputEl.value = '';
    tempPlaceholder = '';
    attachments = [];
    renderChips();
    closePop();
    clearDraft(cur.id);
    dict = null;
    autoResize();
    syncState();
    await sendDirect(mergedText, currentAtts);
  }

  function openGalleryPicker() {
    if (!currentSessionId) return;
    const gallery = store()?.getMediaGallery?.(currentSessionId) || [];
    if (!gallery.length) {
      app().toast?.(t('composer_no_images'));
      return;
    }
    const html = `
      <div class="c2-gallery-pick">
        ${gallery.slice(0, 24).map((m, idx) => `
          <button type="button" class="c2-gal-pick-btn" data-gal-idx="${idx}">
            <img data-gal-sha="${esc(m.blob)}" alt="${esc(m.path?.split('/').pop() || 'Bild')}">
            <span>${esc(m.path ? m.path.split('/').pop() : (m.w && m.h ? `${m.w}×${m.h}` : 'Bild'))}</span>
          </button>
        `).join('')}
      </div>`;
    app().modal?.(t('composer_attach_gallery'), html);
    const body = document.getElementById('modal-body');
    if (body && app().fetchChatBlob) {
      for (const img of body.querySelectorAll('img[data-gal-sha]')) {
        app().fetchChatBlob(currentSessionId, img.dataset.galSha).then(u => { img.src = u; }).catch(() => {});
      }
      for (const btn of body.querySelectorAll('[data-gal-idx]')) {
        btn.onclick = () => {
          const picked = gallery[Number(btn.dataset.galIdx)];
          app().closeModal?.();
          if (picked) {
            addAttachments([{
              name: picked.path ? picked.path.split('/').pop() : 'chat-image.png',
              path: picked.path || '',
              mime: picked.mime || 'image/png',
              w: picked.w,
              h: picked.h,
              blob: picked.blob
            }]);
          }
        };
      }
    }
  }

  function openAttachMenu() {
    const cur = app().getCurrent?.();
    if (!cur) return;
    const hasGallery = (store()?.getMediaGallery?.(cur.id) || []).length > 0;
    const cmds = app().getConfig?.()?.agents?.[cur.agent]?.commands || [];
    const ideas = global.DeckClaude?.menuEntries?.(cur) || [];
    app().modal?.(t('attach_title'), `
      ${ideas.length ? `<div class="cl-acts">${ideas.map((x, i) => `<button class="cl-act" data-idea="${i}"><span>${esc(x.title)}</span><small>${esc(x.sub)}</small></button>`).join('')}</div>` : ''}
      <div class="menu-list">
        <button id="c2-att-files">${esc(t('attach_files'))}</button>
        <button id="c2-att-photo">${esc(t('attach_photo'))}</button>
        <button id="c2-att-bshot">${esc(t('annot_attach_browser_shot'))}</button>
        ${hasGallery ? `<button id="c2-att-gallery">${esc(t('composer_attach_gallery'))}</button>` : ''}
        <button id="c2-att-clip">${esc(t('attach_clipboard'))}</button>
        ${cmds.length ? `<button id="c2-att-cmd">${esc(t('attach_commands'))}</button>` : ''}
      </div>`);
    for (const b of document.querySelectorAll('[data-idea]')) b.onclick = () => ideas[Number(b.dataset.idea)].run();
    document.getElementById('c2-att-files').onclick = () => {
      app().closeModal?.();
      const fi = document.getElementById('file-input');
      if (fi) { fi.removeAttribute('accept'); fi.removeAttribute('capture'); fi.click(); }
    };
    document.getElementById('c2-att-photo').onclick = () => {
      app().closeModal?.();
      if (global.Android?.capture) global.Android.capture();
      else {
        const fi = document.getElementById('file-input');
        if (fi) { fi.accept = 'image/*,video/*'; fi.setAttribute('capture', 'environment'); fi.click(); }
      }
    };
    document.getElementById('c2-att-bshot').onclick = async () => {
      app().closeModal?.();
      try {
        const shot = await app().post?.(`/sessions/${encodeURIComponent(cur.id)}/browser-shot`, { full: false });
        if (shot) {
          const opened = await chat().annotate?.open?.(shot, { sessionId: cur.id });
          if (!opened) addAttachments([shot]);
        }
      } catch (err) {
        app().toast?.(err?.data?.error || err?.message || t('annot_browser_offline'));
      }
    };
    const galBtn = document.getElementById('c2-att-gallery');
    if (galBtn) galBtn.onclick = () => { app().closeModal?.(); openGalleryPicker(); };
    document.getElementById('c2-att-clip').onclick = async () => {
      app().closeModal?.();
      try {
        const text = global.Android?.clipboard ? global.Android.clipboard() : await navigator.clipboard.readText();
        if (text) { insertText(text); app().toast?.(t('toast_pasted')); }
        else app().toast?.(t('toast_clip_empty'));
      } catch { app().toast?.(t('toast_clip_error')); }
    };
    const cmdBtn = document.getElementById('c2-att-cmd');
    if (cmdBtn) {
      cmdBtn.onclick = () => {
        if (cur.agent === 'claude' && global.DeckClaude?.findCommands?.(cur, '')) {
          app().closeModal?.();
          insertText('/');
          checkAutocomplete();
          return;
        }
        app().modal?.(t('commands_title'), `
          <div class="menu-list">${cmds.map(c => `<button data-c2-cmd="${esc(c)}">${esc(c)}</button>`).join('')}</div>`);
        for (const b of document.querySelectorAll('[data-c2-cmd]')) {
          b.onclick = () => {
            app().closeModal?.();
            insertText(b.dataset.c2Cmd + ' ');
          };
        }
      };
    }
  }

  function ensureMounted() {
    hostEl = document.getElementById('chat-composer');
    if (!hostEl) return false;
    if (inputEl && hostEl.contains(inputEl)) return true;

    hostEl.innerHTML = `
      <div id="c2-comp-pop" class="c2-comp-pop" hidden></div>
      <div id="c2-annot-tray" class="c2-annot-tray" hidden></div>
      <div id="c2-comp-chips" class="c2-comp-chips" hidden></div>
      <div class="c2-comp-row">
        <button id="c2-comp-attach" class="c2-comp-icon" type="button" aria-label="${esc(t('composer_attach_aria'))}">
          <svg class="ico-x" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
          <svg class="ico-main" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
        </button>
        <textarea id="c2-comp-input" rows="1" enterkeyhint="enter"></textarea>
        <button id="c2-comp-dict" class="c2-comp-icon c2-comp-dict" type="button" aria-label="${esc(t('composer_dict_aria'))}">
          <svg class="ico-done" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
          <svg class="ico-main" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>
        </button>
        <button id="c2-comp-live" class="c2-comp-live" type="button" aria-label="${esc(t('dock_live'))}" title="${esc(t('dock_live'))}" hidden>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/></svg>
          <span class="c2-comp-live-lbl">${esc(t('dock_live'))}</span>
        </button>
        <button id="c2-comp-send" class="c2-comp-send" type="button" aria-label="${esc(t('composer_send_aria'))}"></button>
      </div>`;

    popEl = document.getElementById('c2-comp-pop');
    chipsEl = document.getElementById('c2-comp-chips');
    attachBtn = document.getElementById('c2-comp-attach');
    inputEl = document.getElementById('c2-comp-input');
    dictBtn = document.getElementById('c2-comp-dict');
    liveBtn = document.getElementById('c2-comp-live');
    sendBtn = document.getElementById('c2-comp-send');

    attachBtn.onpointerdown = e => e.preventDefault();
    attachBtn.onclick = () => {
      if (dictating()) { global.DeckMotion?.haptic?.('reject'); global.DeckVoice.cancel(); return; }
      openAttachMenu();
    };

    global.DeckVoice?.bind?.(dictBtn, () => {
      const cur = app().getCurrent?.();
      return cur?.id ? { target: 'composer', sessionId: cur.id, sendButton: sendBtn } : null;
    });

    if (liveBtn) {
      liveBtn.onpointerdown = e => e.preventDefault();
      liveBtn.onclick = () => {
        inputEl?.blur();
        app().triggerLiveVoice?.();
      };
    }

    sendBtn.onpointerdown = e => {
      e.preventDefault();
      holdFired = false;
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        holdFired = true;
        const hist = loadHistory(currentSessionId);
        if (hist.length) {
          popMode = 'history';
          popSelected = 0;
          popItems = hist.map(h => ({ label: h.length > 72 ? h.slice(0, 71) + '…' : h, value: h }));
          renderPop();
        }
      }, 480);
    };
    sendBtn.onpointerup = () => clearTimeout(holdTimer);
    sendBtn.onpointerleave = () => clearTimeout(holdTimer);
    sendBtn.onclick = () => {
      if (holdFired) { holdFired = false; return; }
      submitFromComposer();
    };

    inputEl.addEventListener('focus', () => {
      if (global.DeckChat?.setCompact) global.DeckChat.setCompact(true, { force: true });
      else document.body.classList.add('chat-compact');
    });
    inputEl.addEventListener('blur', () => {
      setTimeout(() => {
        if (!popEl?.contains(document.activeElement)) {
          closePop();
          if (document.activeElement !== inputEl) global.DeckChat?.onComposerBlur?.();
        }
      }, 160);
    });
    inputEl.addEventListener('input', () => {
      if (dict?.sid === currentSessionId) trackEdit();
      autoResize();
      scheduleDraftSave();
      checkAutocomplete();
      syncState();
    });
    inputEl.addEventListener('keydown', e => {
      if (document.body.classList.contains('keyboard-open')) {
        hardwareKbdDetected = false;
      } else if (e.key && e.key !== 'Unidentified' && !e.isComposing) {
        hardwareKbdDetected = true;
      }

      if (popMode && popItems.length) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          popSelected = (popSelected + 1) % popItems.length;
          renderPop();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          popSelected = (popSelected - 1 + popItems.length) % popItems.length;
          renderPop();
          return;
        }
        if (e.key === 'Tab' || (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.shiftKey)) {
          e.preventDefault();
          applyPopSelection(popSelected);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          closePop();
          return;
        }
      }

      if (e.key === 'ArrowUp' && !inputEl.value) {
        const hist = loadHistory(currentSessionId);
        if (hist.length) {
          e.preventDefault();
          popMode = 'history';
          popSelected = 0;
          popItems = hist.map(h => ({ label: h.length > 72 ? h.slice(0, 71) + '…' : h, value: h }));
          renderPop();
          return;
        }
      }

      if (e.key === 'Escape' && !inputEl.value && !attachments.length) {
        const cur = app().getCurrent?.();
        const live = cur && app().sessionLiveState ? app().sessionLiveState(cur) : cur?.liveState;
        if (live === 'working') {
          e.preventDefault();
          const intr = app().getConfig?.()?.agents?.[cur.agent]?.interrupt || 'escape';
          app().sendKey?.(intr);
          return;
        }
      }

      if (e.key === 'Enter' && !e.isComposing) {
        const enterPref = app().getUiPrefs?.()?.enterSend || 'hardware';
        const hwSend = (e.ctrlKey || e.metaKey) || (enterPref === 'hardware' && hardwareKbdDetected && !document.body.classList.contains('keyboard-open') && !e.shiftKey);
        const alwaysSend = enterPref === 'always' && !e.shiftKey;
        if (hwSend || alwaysSend) {
          e.preventDefault();
          submitFromComposer();
        }
      }
    });

    return true;
  }

  function open(session) {
    if (!ensureMounted()) return;
    const nextSid = session?.id || null;
    if (currentSessionId && currentSessionId !== nextSid) {
      saveDraftNow();
    }
    currentSessionId = nextSid;
    tempPlaceholder = '';
    closePop();

    for (const a of attachments) {
      if (a.previewUrl) try { URL.revokeObjectURL(a.previewUrl); } catch {}
    }

    const draft = loadDraft(nextSid);
    inputEl.value = draft.text || '';
    if (dict?.sid === nextSid) dict.value = inputEl.value;      // beim Diktieren hin und zurück gewechselt
    attachments = draft.attachments || [];
    renderChips();
    chat().select?.syncTray?.(nextSid);
    syncState();
    autoResize();
  }

  function syncState() {
    if (!ensureMounted()) return;
    const cur = app().getCurrent?.();
    const agents = app().getAgents?.() || {};
    const agName = cur ? (agents[cur.agent]?.name || cur.agent) : 'Agent';
    inputEl.placeholder = tempPlaceholder || t('composer_placeholder', { name: agName });

    const enterPref = app().getUiPrefs?.()?.enterSend || 'hardware';
    inputEl.setAttribute('enterkeyhint', enterPref === 'always' ? 'send' : 'enter');

    const hasContent = !!(inputEl.value.trim() || attachments.length || chat().select?.hasAutoPending?.(cur?.id));
    const live = cur && app().sessionLiveState ? app().sessionLiveState(cur) : cur?.liveState;
    const speaking = dictating();
    const waiting = speaking && global.DeckVoice.run?.sendAfter;
    const showStop = !hasContent && !speaking && live === 'working';

    hostEl.classList.toggle('is-dictating', speaking);
    hostEl.classList.toggle('is-finishing', speaking && global.DeckVoice.run?.phase === 'finishing');
    if (speaking && !inputEl.value) inputEl.placeholder = t('dict_placeholder');
    attachBtn.setAttribute('aria-label', t(speaking ? 'dock_cancel_aria' : 'composer_attach_aria'));
    dictBtn.setAttribute('aria-label', t(speaking ? 'dict_done' : 'composer_dict_aria'));
    if (liveBtn) {
      const supportsLive = cur?.agent === 'antigravity' || cur?.agent === 'local';
      const liveBusy = !!(app().isLiveVoiceConnecting?.() || app().isLiveVoiceActive?.());
      liveBtn.hidden = !supportsLive || speaking;
      liveBtn.classList.toggle('is-compact', hasContent);
      liveBtn.classList.toggle('recording', liveBusy);
      liveBtn.setAttribute('aria-label', t('dock_live'));
      liveBtn.title = t('dock_live');
      const lbl = liveBtn.querySelector('.c2-comp-live-lbl');
      if (lbl) lbl.textContent = t('dock_live');
    }
    sendBtn.classList.toggle('is-stop', showStop);
    sendBtn.classList.toggle('is-ready', hasContent || speaking);
    sendBtn.classList.toggle('is-waiting', !!waiting);
    sendBtn.disabled = !hasContent && !showStop && !speaking;

    if (showStop) {
      sendBtn.setAttribute('aria-label', t('composer_stop_aria'));
      sendBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/></svg>';
    } else {
      sendBtn.setAttribute('aria-label', t('composer_send_aria'));
      sendBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>';
    }
  }

  function hasText() {
    return !!(inputEl && inputEl.value.trim().length > 0);
  }

  /** Den getippten Text herausnehmen (für Werkzeuge, die ihn weiterverwenden). Anhänge bleiben. */
  function take() {
    if (!ensureMounted()) return '';
    const text = inputEl.value.trim();
    if (!text) return '';
    inputEl.value = '';
    autoResize();
    scheduleDraftSave();
    syncState();
    return text;
  }

  function insertText(text, focusAfter = true) {
    if (!ensureMounted() || !text) return;
    const start = inputEl.selectionStart ?? inputEl.value.length;
    const end = inputEl.selectionEnd ?? start;
    const val = inputEl.value;
    inputEl.value = val.slice(0, start) + text + val.slice(end);
    const nextPos = start + text.length;
    inputEl.setSelectionRange(nextPos, nextPos);
    autoResize();
    scheduleDraftSave();
    syncState();
    if (focusAfter) inputEl.focus();
  }

  // --- Diktat -------------------------------------------------------------------------------------
  const dictating = () => !!global.DeckVoice?.isFor?.('composer', currentSessionId);
  const onScreen = sid => !!inputEl && sid === currentSessionId;
  const draftText = sid => (onScreen(sid) ? inputEl.value : loadDraft(sid).text);

  function beginDictation(sid) {
    const val = draftText(sid);
    let s = val.length, e = val.length;
    if (onScreen(sid)) {
      const focused = typeof document !== 'undefined' && document.activeElement === inputEl;
      const a = inputEl.selectionStart, b = inputEl.selectionEnd;
      // Ohne Fokus steht der Cursor auf 0 – dann gehört das Diktat ans Ende, nicht vor den Text.
      if (Number.isFinite(a) && (focused || a > 0 || b > 0)) { s = a; e = Number.isFinite(b) ? b : a; }
    }
    dict = { sid, start: s, end: e, original: val.slice(s, e), value: val, last: '', skip: '' };
  }

  // Wörter, die nach dem festgeschriebenen Teil dazugekommen sind.
  function newWords(text, known) {
    if (!known) return text;
    const have = known.trim().split(/\s+/).length;
    return text.trim().split(/\s+/).slice(have).join(' ');
  }

  /** Der Nutzer hat während des Diktats selbst getippt: Bereich verschieben oder festschreiben. */
  function trackEdit() {
    const a = dict.value, b = inputEl.value;
    const max = Math.min(a.length, b.length);
    // Der Cursor steht nach jeder Eingabe am Ende der Änderung; das trennt gleiche Buchstaben sauber.
    const tail = b.length - (inputEl.selectionStart ?? b.length);
    let p = 0, q = 0;
    if (tail <= max && a.endsWith(b.slice(b.length - tail))) q = tail;
    while (p < max - q && a[p] === b[p]) p++;
    while (q < max - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
    const removed = a.length - p - q, delta = b.length - a.length;
    dict.value = b;
    if (!removed && !delta) return;
    if (p + removed <= dict.start) {
      dict.start += delta; dict.end += delta;
      return;
    }
    if (p >= dict.end) return;
    // Mitten im diktierten Text korrigiert: So bleibt er stehen, nur neue Wörter kommen danach dazu.
    dict.start = dict.end = Math.max(p, Math.min(b.length, dict.end + delta));
    dict.skip = dict.last;
    dict.original = '';
  }

  function writeDictation(text, final) {
    const val = draftText(dict.sid);
    const rest = dict.skip ? newWords(text, dict.skip) : text;
    const before = val.slice(0, dict.start), after = val.slice(dict.end);
    let ins = rest;
    if (rest) {
      if (before && !/[\s([{„“"'«‚]$/.test(before)) ins = ' ' + ins;
      if (final && !/^[\s.,;:!?)\]}]/.test(after)) ins += ' ';
    } else if (!text && !dict.skip) ins = dict.original;
    if (text) dict.last = text;
    const next = before + ins + after;
    const oldEnd = dict.end;
    dict.end = dict.start + ins.length;
    dict.value = next;
    if (next === val) return;
    if (!onScreen(dict.sid)) { storeDraftText(dict.sid, next); return; }
    let s = inputEl.selectionStart ?? oldEnd, e = inputEl.selectionEnd ?? s;
    const move = at => (at < dict.start ? at : at <= oldEnd ? dict.end : at + dict.end - oldEnd);
    s = move(s); e = move(e);
    inputEl.value = next;
    inputEl.setSelectionRange(s, e);
    autoResize();
    if (s >= next.length) inputEl.scrollTop = inputEl.scrollHeight;
  }

  function storeDraftText(sid, text) {
    try {
      const old = loadDraft(sid);
      if (!text && !old.attachments.length) localStorage.removeItem(draftKey(sid));
      else localStorage.setItem(draftKey(sid), JSON.stringify({ text, attachments: old.attachments }));
    } catch {}
  }

  /** Von voice.js: 'begin' · 'partial' · 'commit' · 'cancel', immer für einen bestimmten Chat. */
  function dictation(kind, sid, text = '') {
    if (!ensureMounted() || !sid) return;
    if (kind === 'begin') { beginDictation(sid); syncState(); return; }
    if (kind === 'settle') { if (dict?.sid === sid) { dict = null; if (onScreen(sid)) scheduleDraftSave(); } return; }
    if (!dict || dict.sid !== sid) {
      if (kind !== 'commit' && kind !== 'partial') return;
      if (!text) return;
      beginDictation(sid);
    }
    if (kind === 'partial') { writeDictation(String(text), false); syncState(); return; }
    const marked = kind === 'cancel' && !dict.skip && dict.original;
    writeDictation(kind === 'commit' ? String(text).trim() : '', true);
    const elsewhere = !onScreen(sid);
    // Verworfen: Was vorher markiert war, ist danach wieder markiert.
    if (marked && !elsewhere && inputEl.selectionStart === dict.end && inputEl.selectionEnd === dict.end) inputEl.setSelectionRange(dict.start, dict.end);
    dict = null;
    if (elsewhere) { if (kind === 'commit' && text) app().toast?.(t('dict_saved_elsewhere')); }
    else { scheduleDraftSave(); checkAutocomplete(); }
    syncState();
  }

  function addAttachments(items = [], localFiles = []) {
    if (!ensureMounted()) return;
    (items || []).forEach((it, idx) => {
      if (!it || !it.path) return;
      const fileObj = Array.isArray(localFiles) ? localFiles[idx] : null;
      const isImg = it.mime?.startsWith('image/');
      let previewUrl = '';
      if (isImg && fileObj && global.URL?.createObjectURL) {
        try { previewUrl = global.URL.createObjectURL(fileObj); } catch {}
      }
      attachments.push({
        name: it.name || it.path.split('/').pop() || 'file',
        path: it.path,
        mime: it.mime || '',
        size: it.size || fileObj?.size || 0,
        w: it.w,
        h: it.h,
        blob: it.blob,
        previewUrl
      });
    });
    renderChips();
    scheduleDraftSave();
    syncState();
  }

  function editDraft(cleanText, restoredAtts = []) {
    if (!ensureMounted()) return;
    inputEl.value = String(cleanText || '');
    for (const a of attachments) {
      if (a.previewUrl) try { URL.revokeObjectURL(a.previewUrl); } catch {}
    }
    attachments = (restoredAtts || []).map(a => ({ ...a }));
    renderChips();
    autoResize();
    scheduleDraftSave();
    syncState();
    inputEl.focus();
  }

  function focus() {
    inputEl?.focus();
  }

  function setTempPlaceholder(text) {
    tempPlaceholder = String(text || '');
    syncState();
  }

  global.DeckChat = global.DeckChat || {};
  global.DeckChat.composer = {
    open,
    syncState,
    hasText,
    insertText,
    /** Text für eine Sitzung bereitlegen, die gleich erst geöffnet wird. */
    seedDraft: (sid, text) => { try { localStorage.setItem(draftKey(sid), JSON.stringify({ text, attachments: [] })); } catch {} },
    take,
    dictation,
    submit: sid => { if (!sid || sid === currentSessionId) return submitFromComposer(); return undefined; },
    hoverSend: on => sendBtn?.classList.toggle('is-target', !!on),
    voicePlace: () => ({ host: hostEl?.querySelector('.c2-comp-row'), source: dictBtn, inset: 20 }),
    addAttachments,
    sendDirect,
    editDraft,
    focus,
    setTempPlaceholder
  };

  const cur = app().getCurrent?.();
  if (cur) {
    open(cur);
    app().syncDock?.();
  }
})(typeof window !== 'undefined' ? window : globalThis);
