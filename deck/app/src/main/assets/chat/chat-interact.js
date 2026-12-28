'use strict';
(function (global) {
  let hostEl = null;
  let drawerEl = null;
  let drawerStageEl = null;
  let drawerPanelEl = null;
  let drawerSnapBtn = null;
  let drawerBtn = null;

  let drawerOpen = false;
  let drawerTall = false;
  let renderedSig = '';
  let renderedKey = '';
  let renderedSessionId = '';
  let sentSig = '';
  let timedOutSig = '';
  let pendingTimer = 0;
  let openFreeTextKey = null;

  function app() {
    return global.DeckApp || {};
  }

  function store() {
    return global.DeckChatStore;
  }

  function tools() {
    return global.DeckChatTools || {};
  }

  function t(key, vars) {
    return app().t ? app().t(key, vars) : key;
  }

  function esc(v) {
    return app().esc ? app().esc(v) : String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function haptic() {
    global.DeckMotion?.haptic('click');
  }

  function isActiveChatView() {
    return app().getView?.() === 'chat' && !!global.DeckChat?.isActiveForCurrent?.();
  }

  function clearPending() {
    sentSig = '';
    timedOutSig = '';
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = 0;
    }
  }

  function syncPendingUi() {
    if (!hostEl) return;
    const stBox = hostEl.querySelector('.c2-int-status');
    const stTxt = hostEl.querySelector('.c2-int-status-txt');
    const stBtn = hostEl.querySelector('.c2-int-timeout-btn');
    if (!stBox || !stTxt) return;
    const isSent = !!sentSig && sentSig === renderedSig;
    const isTimeout = isSent && timedOutSig === renderedSig;
    stBox.hidden = !isSent;
    stBox.classList.toggle('is-timeout', isTimeout);
    if (isTimeout) {
      stTxt.textContent = t('interact_timeout');
      if (stBtn) stBtn.hidden = false;
    } else if (isSent) {
      stTxt.textContent = t('interact_sent');
      if (stBtn) stBtn.hidden = true;
    }
    for (const btn of hostEl.querySelectorAll('.c2-int-opt')) {
      btn.disabled = isSent && !isTimeout;
    }
  }

  async function sendAnswer(sessionId, inter, payload, { focusComposerAfter = false } = {}) {
    if (!sessionId || !inter?.sig) return;
    haptic();
    clearPending();
    sentSig = inter.sig;
    syncPendingUi();

    pendingTimer = setTimeout(() => {
      if (sentSig === inter.sig && renderedSig === inter.sig) {
        timedOutSig = inter.sig;
        syncPendingUi();
      }
    }, 5000);

    try {
      await app().post?.(`/sessions/${encodeURIComponent(sessionId)}/answer`, {
        sig: inter.sig,
        ...payload
      });
      if (focusComposerAfter) {
        global.DeckChat?.composer?.setTempPlaceholder?.(t('interact_freetext_placeholder'));
        global.DeckChat?.composer?.focus?.();
      }
    } catch (err) {
      haptic();
      clearPending();
      if (err?.status === 409 && err?.data && Object.hasOwn(err.data, 'interaction')) {
        store()?.applyInteraction?.(sessionId, err.data.interaction || null);
        renderedSig = '';
        renderedKey = '';
        render({ force: true });
        app().toast?.(t('interact_dialog_changed'));
        return;
      }
      syncPendingUi();
      app().error?.(err);
    }
  }

  function buildApprovalContext(inter, st) {
    if (!inter.toolCallId || !st?.items) return null;
    const toolItem = st.items.get(inter.toolCallId);
    const tool = toolItem?.tool;
    if (!tool) return null;

    const wrap = document.createElement('div');
    wrap.className = 'c2-int-ctx';

    if (tool.file) {
      const fHead = document.createElement('div');
      fHead.className = 'c2-int-ctx-file';
      fHead.textContent = tool.title || tool.file;
      wrap.appendChild(fHead);
    }

    if (Array.isArray(tool.diff) && tool.diff.length && tools().buildDiffTable) {
      const diffBox = document.createElement('div');
      diffBox.className = 'c2-int-diff';
      diffBox.appendChild(tools().buildDiffTable(tool.diff));
      wrap.appendChild(diffBox);
      return wrap;
    }

    if ((tool.kind === 'edit' || tool.kind === 'write') && (tool.input?.old_string !== undefined || tool.input?.new_string !== undefined || tool.input?.content !== undefined)) {
      const hunkLines = [];
      if (typeof tool.input.old_string === 'string' && tool.input.old_string) {
        for (const l of tool.input.old_string.split('\n').slice(0, 12)) hunkLines.push('-' + l);
      }
      const nextStr = typeof tool.input.new_string === 'string' ? tool.input.new_string : (typeof tool.input.content === 'string' ? tool.input.content : '');
      if (nextStr) {
        for (const l of nextStr.split('\n').slice(0, 14)) hunkLines.push('+' + l);
      }
      if (hunkLines.length && tools().buildDiffTable) {
        const diffBox = document.createElement('div');
        diffBox.className = 'c2-int-diff';
        diffBox.appendChild(tools().buildDiffTable([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: hunkLines }]));
        wrap.appendChild(diffBox);
        return wrap;
      }
    }

    if (tool.kind === 'shell' && tool.input?.command) {
      if (tool.subtitle) {
        const sub = document.createElement('div');
        sub.className = 'c2-int-ctx-sub';
        sub.textContent = tool.subtitle;
        wrap.appendChild(sub);
      }
      const pre = document.createElement('pre');
      pre.className = 'c2-int-cmd';
      const code = document.createElement('code');
      code.textContent = tool.input.command;
      pre.appendChild(code);
      wrap.appendChild(pre);
      return wrap;
    }

    if (tool.preview) {
      const pre = document.createElement('pre');
      pre.className = 'c2-int-cmd';
      pre.textContent = tool.preview.slice(0, 800);
      wrap.appendChild(pre);
      return wrap;
    }

    return wrap.childElementCount ? wrap : null;
  }

  function buildKeyBar(sessionId, inter) {
    const bar = document.createElement('div');
    bar.className = 'c2-int-keybar';
    const keys = [
      { key: 'up', label: '↑', aria: 'Up' },
      { key: 'down', label: '↓', aria: 'Down' },
      { key: 'left', label: '←', aria: 'Left' },
      { key: 'right', label: '→', aria: 'Right' },
      { key: 'enter', label: 'Enter', aria: 'Enter', primary: true },
      { key: 'escape', label: 'Esc', aria: 'Escape' },
      { key: 'tab', label: 'Tab', aria: 'Tab' },
      { key: 'space', label: t('interact_key_space'), aria: 'Space' }
    ];
    for (const k of keys) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'c2-int-key' + (k.primary ? ' is-primary' : '');
      b.textContent = k.label;
      b.setAttribute('aria-label', k.aria);
      b.onclick = () => sendAnswer(sessionId, inter, { keys: [k.key] });
      bar.appendChild(b);
    }
    return bar;
  }

  function voicePhaseText(phase) {
    if (phase === 'connecting') return t('live_voice_connecting');
    if (phase === 'listening') return t('live_voice_listening');
    if (phase === 'speaking') return t('live_voice_speaking');
    if (phase === 'muted') return t('live_voice_muted');
    return t('live_voice_active');
  }

  function buildLiveVoiceCard(phase, lines, connectingOnly) {
    const card = document.createElement('div');
    card.className = `c2-int-card kind-voice is-${phase || 'active'}`;
    card.setAttribute('role', 'status');
    card.setAttribute('aria-live', 'polite');

    const head = document.createElement('div');
    head.className = 'c2-voice-head';

    const left = document.createElement('div');
    left.className = 'c2-voice-meta';
    const dot = document.createElement('span');
    dot.className = 'c2-voice-dot';
    dot.setAttribute('aria-hidden', 'true');
    const titleWrap = document.createElement('div');
    titleWrap.className = 'c2-int-title-wrap';
    const badge = document.createElement('span');
    badge.className = 'c2-int-badge';
    badge.textContent = t('live_voice_title');
    const phaseEl = document.createElement('div');
    phaseEl.className = 'c2-voice-phase';
    phaseEl.textContent = voicePhaseText(phase);
    titleWrap.append(badge, phaseEl);
    left.append(dot, titleWrap);

    const termBtn = document.createElement('button');
    termBtn.type = 'button';
    termBtn.className = 'c2-mini-btn c2-int-term-btn';
    termBtn.textContent = t('interact_show_terminal');
    termBtn.onclick = () => openDrawer();

    head.append(left, termBtn);
    card.appendChild(head);

    if (Array.isArray(lines) && lines.length) {
      const pre = document.createElement('pre');
      pre.className = 'c2-voice-preview';
      pre.textContent = lines.join('\n');
      card.appendChild(pre);
    } else {
      const hint = document.createElement('p');
      hint.className = 'c2-voice-hint';
      hint.textContent = t('live_voice_hint');
      card.appendChild(hint);
    }

    const acts = document.createElement('div');
    acts.className = 'c2-voice-actions';

    if (!connectingOnly) {
      const muteBtn = document.createElement('button');
      muteBtn.type = 'button';
      muteBtn.className = 'c2-voice-btn' + (phase === 'muted' ? ' is-muted' : '');
      muteBtn.textContent = phase === 'muted' ? t('live_voice_unmute') : t('live_voice_mute');
      muteBtn.onclick = () => {
        haptic();
        if (app().toggleLiveVoiceMute) app().toggleLiveVoiceMute();
        else app().sendKey?.('f6');
      };
      acts.appendChild(muteBtn);
    }

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'c2-voice-btn c2-voice-stop';
    stopBtn.textContent = t('live_voice_stop');
    stopBtn.onclick = () => {
      haptic();
      app().stopVoiceSession?.('escape');
    };

    acts.appendChild(stopBtn);
    card.appendChild(acts);
    return card;
  }

  function render({ force = false } = {}) {
    hostEl = hostEl || document.getElementById('chat-interact');
    drawerBtn = drawerBtn || document.getElementById('chat-drawer-btn');
    if (drawerBtn) {
      drawerBtn.classList.toggle('active', drawerOpen);
    }
    if (!hostEl) return;

    const cur = app().getCurrent?.();
    const st = cur?.id ? store()?.get?.(cur.id) : null;
    const rawInter = st?.interaction || null;
    const stVoice = st?.voice || null;
    const liveVoiceActive = !!app().isLiveVoiceActive?.() || !!(stVoice?.active && stVoice.mode === 'live');
    const liveVoiceConnecting = !!app().isLiveVoiceConnecting?.() || !!(stVoice?.active && stVoice.mode === 'live' && stVoice.phase === 'connecting');
    const showVoiceCard = liveVoiceActive || liveVoiceConnecting;
    const inter = (rawInter?.kind === 'overlay' && showVoiceCard) ? null : rawInter;

    const kit = global.DeckClaude;
    const offer = !inter && !showVoiceCard && cur && st ? kit?.offer?.(cur, st) : null;
    if (!isActiveChatView() || !cur || (!inter && !showVoiceCard && !offer)) {
      hostEl.hidden = true;
      if (renderedSig || renderedKey) {
        renderedSig = '';
        renderedKey = '';
        renderedSessionId = '';
        openFreeTextKey = null;
        clearPending();
        hostEl.innerHTML = '';
      }
      return;
    }

    if (sentSig && (!inter || sentSig !== inter.sig)) {
      clearPending();
    }
    const voicePhase = stVoice?.active && stVoice.mode === 'live'
      ? (stVoice.phase || 'active')
      : (liveVoiceConnecting && !liveVoiceActive ? 'connecting' : 'active');
    const voiceLines = Array.isArray(stVoice?.lines) ? stVoice.lines.slice(-4) : [];
    const voiceKey = showVoiceCard ? `v:${voicePhase}:${voiceLines.join('|')}` : '';
    const interKey = inter
      ? `i:${inter.sig}:${inter.kind || ''}:${inter.toolCallId || ''}:${inter.questions?.length || 0}:${inter.plan ? inter.plan.length : 0}:${(inter.options || []).map(o => `${o.checked ? 1 : 0}${o.description ? 'd' : ''}`).join(',')}`
      : '';
    const nextKey = `${voiceKey}::${interKey}${offer ? '::o:' + offer.key + (offer.files || '') : ''}${inter?.more ? '+' + inter.more : ''}`;
    if (!force && renderedSessionId === cur.id && renderedKey === nextKey && hostEl.childElementCount > 0) {
      hostEl.hidden = false;
      syncPendingUi();
      return;
    }

    renderedSessionId = cur.id;
    renderedSig = inter?.sig || '';
    renderedKey = nextKey;
    openFreeTextKey = null;
    hostEl.hidden = false;
    hostEl.innerHTML = '';

    if (showVoiceCard) {
      hostEl.appendChild(buildLiveVoiceCard(voicePhase, voiceLines, liveVoiceConnecting && !liveVoiceActive));
    }
    if (offer) hostEl.appendChild(kit.offerNode(cur, offer));
    if (!inter) return;
    const own = kit?.card?.(cur.id, inter);
    if (own) { hostEl.appendChild(own); return; }

    const card = document.createElement('div');
    card.className = `c2-int-card kind-${inter.kind || 'approval'}`;
    card.dataset.sig = inter.sig;

    if (inter.kind === 'overlay') {
      const banner = document.createElement('div');
      banner.className = 'c2-int-overlay-suggest';
      const msg = document.createElement('span');
      msg.textContent = t('interact_overlay_suggest');
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'c2-mini-btn';
      openBtn.textContent = t('interact_show_terminal');
      openBtn.onclick = () => openDrawer();
      banner.append(msg, openBtn);
      card.appendChild(banner);
    }

    // Header
    const head = document.createElement('div');
    head.className = 'c2-int-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'c2-int-title-wrap';

    const badge = document.createElement('span');
    badge.className = 'c2-int-badge';
    badge.textContent = t(`interact_kind_${inter.kind || 'approval'}`);

    const titleEl = document.createElement('div');
    titleEl.className = 'c2-int-title';
    titleEl.textContent = inter.title || badge.textContent;
    titleWrap.append(badge, titleEl);

    const termBtn = document.createElement('button');
    termBtn.type = 'button';
    termBtn.className = 'c2-mini-btn c2-int-term-btn';
    termBtn.textContent = t('interact_show_terminal');
    termBtn.onclick = () => openDrawer();

    if (inter.kind !== 'overlay') {
      head.append(titleWrap, termBtn);
    } else {
      head.append(titleWrap);
    }
    card.appendChild(head);

    // Context body per kind
    if (inter.kind === 'approval') {
      const ctxEl = buildApprovalContext(inter, st);
      if (ctxEl) card.appendChild(ctxEl);
    } else if (inter.kind === 'plan') {
      const toolItem = inter.toolCallId ? st.items.get(inter.toolCallId) : null;
      const planMd = toolItem?.tool?.input?.plan || inter.plan || '';
      if (planMd) {
        const planBox = document.createElement('div');
        planBox.className = 'c2-int-plan c2-prose';
        planBox.innerHTML = app().markdown ? app().markdown(planMd) : `<pre>${esc(planMd)}</pre>`;
        card.appendChild(planBox);
      }
    } else if (inter.kind === 'question' && Array.isArray(inter.questions) && inter.questions.length > 1) {
      const stepsBar = document.createElement('div');
      stepsBar.className = 'c2-int-qsteps';
      inter.questions.forEach((q, idx) => {
        const chip = document.createElement('span');
        chip.className = 'c2-int-qstep' + (q?.question === inter.title ? ' is-cur' : '');
        chip.textContent = `${idx + 1}/${inter.questions.length} ${q?.header || ''}`.trim();
        stepsBar.appendChild(chip);
      });
      card.appendChild(stepsBar);
    }

    // Inline free-text editor (hidden unless a non-esc freeText option is tapped)
    const freeWrap = document.createElement('div');
    freeWrap.className = 'c2-int-freewrap';
    freeWrap.hidden = true;
    const freeInp = document.createElement('input');
    freeInp.type = 'text';
    freeInp.className = 'c2-int-freeinput';
    freeInp.placeholder = t('interact_freetext_placeholder');
    const freeSend = document.createElement('button');
    freeSend.type = 'button';
    freeSend.className = 'btn small accent';
    freeSend.textContent = t('interact_send');
    freeWrap.append(freeInp, freeSend);

    const submitFree = () => {
      const val = freeInp.value.trim();
      if (!val || !openFreeTextKey) return;
      sendAnswer(cur.id, inter, { option: openFreeTextKey, text: val });
    };
    freeSend.onclick = submitFree;
    freeInp.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); submitFree(); }
      else if (e.key === 'Escape') { e.preventDefault(); freeWrap.hidden = true; openFreeTextKey = null; }
    };

    // Options list
    if (Array.isArray(inter.options) && inter.options.length) {
      const optsEl = document.createElement('div');
      optsEl.className = 'c2-int-opts';

      inter.options.forEach((opt, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        const isPrimary = idx === 0 && !inter.multiSelect && inter.kind !== 'overlay' && !opt.freeText;
        btn.className = 'c2-int-opt' +
          (isPrimary ? ' is-primary' : '') +
          (opt.selected ? ' is-selected' : '');
        btn.dataset.optKey = opt.key;

        if (inter.multiSelect) {
          const cb = document.createElement('span');
          cb.className = 'c2-int-chk' + (opt.checked ? ' is-checked' : '');
          cb.textContent = opt.checked ? '☑' : '☐';
          btn.appendChild(cb);
        } else {
          const num = document.createElement('span');
          num.className = 'c2-int-num';
          num.textContent = String(opt.key || idx + 1);
          btn.appendChild(num);
        }

        const txtCol = document.createElement('span');
        txtCol.className = 'c2-int-opt-txt';
        const lbl = document.createElement('span');
        lbl.className = 'c2-int-opt-lbl';
        lbl.textContent = opt.label;
        txtCol.appendChild(lbl);
        if (opt.description) {
          const desc = document.createElement('span');
          desc.className = 'c2-int-opt-desc';
          desc.textContent = opt.description;
          txtCol.appendChild(desc);
        }
        btn.appendChild(txtCol);

        btn.onclick = () => {
          if (inter.multiSelect && !opt.freeText) {
            const curSel = Number.isInteger(inter.selected) ? inter.selected : 0;
            const diff = idx - curSel;
            const keys = [];
            for (let k = 0; k < Math.abs(diff); k++) keys.push(diff > 0 ? 'down' : 'up');
            keys.push('space');
            sendAnswer(cur.id, inter, { keys });
            return;
          }
          if (opt.freeText) {
            if (/\(esc\)/i.test(opt.label)) {
              sendAnswer(cur.id, inter, { option: opt.key }, { focusComposerAfter: true });
            } else {
              openFreeTextKey = opt.key;
              freeWrap.hidden = false;
              freeInp.focus();
            }
            return;
          }
          sendAnswer(cur.id, inter, { option: opt.key });
        };
        optsEl.appendChild(btn);
      });

      card.appendChild(optsEl);
    }

    card.appendChild(freeWrap);

    if (inter.multiSelect) {
      const subRow = document.createElement('div');
      subRow.className = 'c2-int-submit-row';
      const subBtn = document.createElement('button');
      subBtn.type = 'button';
      subBtn.className = 'btn small accent';
      subBtn.textContent = t('interact_submit_answers');
      subBtn.onclick = () => {
        // In Claude multi-question / multiSelect, Right / Enter advances to next or Submit
        sendAnswer(cur.id, inter, { keys: ['right'] });
      };
      subRow.appendChild(subBtn);
      card.appendChild(subRow);
    }

    // Expanded keybar for overlays, multiSelect, or dialogs with no options
    const expandKeybar = inter.kind === 'overlay' || inter.multiSelect || !inter.options?.length;
    if (expandKeybar) {
      card.appendChild(buildKeyBar(cur.id, inter));
      if (inter.kind === 'overlay') {
        const footActs = document.createElement('div');
        footActs.className = 'c2-int-overlay-acts';
        const fullBtn = document.createElement('button');
        fullBtn.type = 'button';
        fullBtn.className = 'c2-mini-btn';
        fullBtn.textContent = t('interact_open_terminal_tab');
        fullBtn.onclick = () => app().setView?.('terminal');
        footActs.appendChild(fullBtn);
        card.appendChild(footActs);
      }
    }

    // Collapsible mini-view of raw cleaned terminal lines
    if (Array.isArray(inter.lines) && inter.lines.length) {
      const mini = document.createElement('details');
      mini.className = 'c2-int-mini';
      if (inter.kind === 'overlay' || inter.multiSelect) mini.open = true;
      const sum = document.createElement('summary');
      sum.textContent = t('interact_mini_view');
      const pre = document.createElement('pre');
      pre.textContent = inter.lines.join('\n');
      mini.append(sum, pre);
      card.appendChild(mini);
    }

    // Status row ("gesendet…" / 5s timeout fallback)
    const statusBox = document.createElement('div');
    statusBox.className = 'c2-int-status';
    statusBox.hidden = true;
    const statusTxt = document.createElement('span');
    statusTxt.className = 'c2-int-status-txt';
    const timeoutBtn = document.createElement('button');
    timeoutBtn.type = 'button';
    timeoutBtn.className = 'c2-mini-btn c2-int-timeout-btn';
    timeoutBtn.hidden = true;
    timeoutBtn.textContent = t('interact_show_terminal');
    timeoutBtn.onclick = () => openDrawer();
    statusBox.append(statusTxt, timeoutBtn);
    card.appendChild(statusBox);

    hostEl.appendChild(card);
    syncPendingUi();
  }

  function ensureDrawerDom() {
    drawerEl = drawerEl || document.getElementById('chat-term-drawer');
    if (!drawerEl) return false;
    if (drawerStageEl && drawerEl.contains(drawerStageEl)) return true;

    drawerEl.innerHTML = `
      <div class="c2-drawer-sheet" id="c2-drawer-panel" role="dialog" aria-modal="true" aria-label="${esc(t('interact_drawer_title'))}">
        <div class="c2-drawer-handle" id="c2-drawer-handle">
          <span class="c2-drawer-grip" aria-hidden="true"></span>
        </div>
        <div class="c2-drawer-head">
          <span class="c2-drawer-title">${esc(t('interact_drawer_title'))}</span>
          <div class="c2-drawer-head-acts">
            <button type="button" class="c2-mini-btn" id="c2-drawer-snap" aria-label="${esc(t('interact_drawer_height'))}">⤢</button>
            <button type="button" class="c2-mini-btn" id="c2-drawer-full">${esc(t('interact_open_terminal_tab'))}</button>
            <button type="button" class="c2-drawer-close" id="c2-drawer-close" aria-label="${esc(t('popup_close'))}">×</button>
          </div>
        </div>
        <div class="c2-drawer-stage" id="c2-drawer-stage"></div>
        <div class="c2-drawer-keys" id="c2-drawer-keys"></div>
      </div>`;

    drawerPanelEl = document.getElementById('c2-drawer-panel');
    drawerStageEl = document.getElementById('c2-drawer-stage');
    drawerSnapBtn = document.getElementById('c2-drawer-snap');

    drawerEl.addEventListener('click', e => {
      if (e.target === drawerEl) closeDrawer();
    });

    document.getElementById('c2-drawer-close').onclick = () => closeDrawer();
    document.getElementById('c2-drawer-full').onclick = () => {
      closeDrawer();
      drawerSpring.set(drawerFull());
      settleDrawer();                       // das Terminal wird gleich in der anderen Ansicht gebraucht
      app().setView?.('terminal');
    };
    drawerSnapBtn.onclick = () => { haptic(); moveDrawer(drawerTall ? 'half' : 'tall'); };

    // Drei Rasten: zu, halb, hoch. Während der Bewegung ist die Fläche immer 92 % hoch und wird nur verschoben;
    // die Tastenzeile bleibt dabei unten stehen. Das Terminal misst sich erst in der Ruhelage neu, also genau einmal.
    const M = global.DeckMotion, keysEl = document.getElementById('c2-drawer-keys');
    let base = 0;
    drawerSpring = M.spring({
      preset: 'settle',
      onUpdate: raw => {
        const x = Math.max(-24, raw), full = drawerFull();
        drawerPanelEl.style.transform = `translate3d(0,${x.toFixed(1)}px,0)`;
        keysEl.style.transform = `translate3d(0,${(-Math.min(Math.max(0, x), full * HALF)).toFixed(1)}px,0)`;
        drawerEl.style.setProperty('--drawer-dim', M.clamp(1 - (x - full * HALF) / (full * (1 - HALF)), 0, 1).toFixed(3));
      },
      onRest: () => settleDrawer()
    });
    for (const grip of [document.getElementById('c2-drawer-handle'), drawerPanelEl.querySelector('.c2-drawer-head')]) {
      M.pan(grip, {
        axis: 'y', slop: 4,
        isMoving: () => drawerSpring.moving,
        onStart: () => { base = drawerSpring.moving ? drawerSpring.grab() : liftDrawer(); },
        onMove: ({ dy }) => { const x = base + dy; drawerSpring.set(x < 0 ? -M.rubber(-x, 60) : x); },
        onEnd: ({ vy, cancelled }) => {
          const full = drawerFull(), p = M.project(drawerSpring.x, cancelled ? 0 : vy, 200);
          const stops = [['tall', 0], ['half', full * HALF], ['closed', full]];
          moveDrawer(stops.reduce((a, b) => (Math.abs(b[1] - p) < Math.abs(a[1] - p) ? b : a))[0], cancelled ? 0 : vy);
        }
      });
    }

    const keyBar = document.getElementById('c2-drawer-keys');
    const drawerKeys = [
      { key: 'escape', label: 'Esc' },
      { key: 'up', label: '↑' },
      { key: 'down', label: '↓' },
      { key: 'left', label: '←' },
      { key: 'right', label: '→' },
      { key: 'enter', label: '↵' },
      { key: 'tab', label: 'Tab' },
      { key: 'ctrl-c', label: '^C' }
    ];
    for (const dk of drawerKeys) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'c2-dkey';
      b.textContent = dk.label;
      b.onpointerdown = e => e.preventDefault();
      b.onclick = () => {
        haptic();
        app().sendKey?.(dk.key);
      };
      keyBar.appendChild(b);
    }

    return true;
  }

  const HALF = 37 / 92;                 // so weit liegt die halbe Raste unter der hohen
  let drawerSpring = null, drawerGoal = '';
  const drawerFull = () => global.innerHeight * 0.92;
  /** In die bewegliche Form wechseln; gibt die Stelle zurück, an der die Fläche gerade steht. */
  function liftDrawer() {
    const at = drawerTall ? 0 : drawerFull() * HALF;
    if (!drawerPanelEl.classList.contains('is-moving')) { drawerPanelEl.classList.add('is-moving'); drawerSpring.set(at); }
    return drawerSpring.x;
  }
  function moveDrawer(goal, velocity = 0) {
    if (goal === 'closed') { closeDrawer(velocity); return; }
    liftDrawer();
    if (drawerTall !== (goal === 'tall')) haptic();
    drawerTall = goal === 'tall';
    drawerGoal = goal;
    drawerSnapBtn.textContent = drawerTall ? '⤡' : '⤢';
    drawerSpring.to(drawerTall ? 0 : drawerFull() * HALF, { velocity });
  }
  function settleDrawer() {
    drawerPanelEl.classList.remove('is-moving');
    drawerPanelEl.style.transform = '';
    document.getElementById('c2-drawer-keys').style.transform = '';
    if (drawerGoal === 'closed') { drawerEl.hidden = true; drawerGoal = ''; app().detachTermFromDrawer?.(); app().sendViewState?.(); return; }
    drawerPanelEl.classList.toggle('is-tall', drawerTall);
    if (drawerOpen) app().attachTermToDrawer?.(drawerStageEl);
  }

  function openDrawer() {
    if (!app().getCurrent?.() || !ensureDrawerDom()) return false;
    haptic();
    drawerOpen = true;
    if (drawerEl.hidden) { drawerEl.hidden = false; drawerPanelEl.classList.add('is-moving'); drawerSpring.set(drawerFull()); }
    drawerPanelEl.classList.toggle('is-tall', drawerTall);
    moveDrawer(drawerTall ? 'tall' : 'half');
    app().attachTermToDrawer?.(drawerStageEl);
    app().sendViewState?.();
    render();
    return true;
  }

  function closeDrawer(velocity = 0) {
    if (!drawerOpen) return false;
    drawerOpen = false;
    drawerGoal = 'closed';
    liftDrawer();
    drawerSpring.to(drawerFull(), { velocity: typeof velocity === 'number' ? velocity : 0 });
    render();
    return true;
  }

  function toggleDrawer() {
    return drawerOpen ? closeDrawer() : openDrawer();
  }

  // Bind toolbar Terminal Drawer button
  const tbBtn = document.getElementById('chat-drawer-btn');
  if (tbBtn) {
    tbBtn.onclick = () => toggleDrawer();
  }

  global.DeckChat = global.DeckChat || {};
  global.DeckChat.interact = {
    render,
    openDrawer,
    closeDrawer,
    toggleDrawer,
    isDrawerOpen: () => drawerOpen
  };

  render();
})(typeof window !== 'undefined' ? window : globalThis);
