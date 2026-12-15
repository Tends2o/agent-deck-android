'use strict';
(function (global) {
  let lbEl = null;
  let lbStage = null;
  let lbImg = null;
  let lbCount = null;
  let lbTitle = null;
  let lbPrev = null;
  let lbNext = null;
  let lbBar = null;
  let lbInfo = null;
  let galEl = null;

  let lbOpen = false;
  let lbItems = [];
  let lbIndex = 0;
  let lbSessionId = null;
  let lbInfoOpen = false;
  let lbReqSeq = 0;
  const lbTransientUrls = new Set();

  let scale = 1;
  let tx = 0;
  let ty = 0;
  const pointers = new Map();
  let gesture = null;
  let lastTapAt = 0;
  let lastTapX = 0;
  let lastTapY = 0;

  function app() {
    return global.DeckApp || {};
  }

  function store() {
    return global.DeckChatStore;
  }

  function t(key, vars) {
    return app().t ? app().t(key, vars) : key;
  }

  function esc(v) {
    return app().esc ? app().esc(v) : String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fileNameOf(m) {
    if (m?.name) return m.name;
    if (m?.path) return m.path.split('/').pop() || m.path;
    return 'image';
  }

  function extFromMime(mime) {
    const map = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/jpg': '.jpg',
      'image/webp': '.webp',
      'image/gif': '.gif',
      'image/svg+xml': '.svg',
      'image/bmp': '.bmp',
      'image/avif': '.avif'
    };
    return map[String(mime || '').toLowerCase()] || '.png';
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

  function formatSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    return app().size ? app().size(bytes) : `${bytes} B`;
  }

  function revokeTransientUrls() {
    for (const u of lbTransientUrls) {
      try { URL.revokeObjectURL(u); } catch {}
    }
    lbTransientUrls.clear();
  }

  async function resolveMediaUrl(item, sessionId) {
    if (!item) return '';
    if (item.url) return item.url;
    if (item.src && !item.blob && !item.path) return item.src;
    const sid = sessionId || app().getCurrent?.()?.id || '';
    if (item.blob && sid && app().fetchChatBlob) {
      return app().fetchChatBlob(sid, item.blob);
    }
    if (item.path && app().fileBlob) {
      return app().fileBlob({
        path: item.path,
        name: fileNameOf(item),
        modified: item.modified,
        size: item.size
      });
    }
    if (item.path && sid && app().api) {
      const r = await app().api(`/sessions/${encodeURIComponent(sid)}/file?path=${encodeURIComponent(item.path)}`);
      const u = URL.createObjectURL(await r.blob());
      lbTransientUrls.add(u);
      return u;
    }
    return item.src || '';
  }

  function applyTransform({ animate = false } = {}) {
    if (!lbImg) return;
    lbImg.style.transition = animate ? 'transform 180ms ease-out' : 'none';
    lbImg.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
    if (lbEl) {
      const alpha = scale <= 1.05 && ty > 0 ? Math.max(0.35, 1 - ty / 360) : 1;
      lbEl.style.backgroundColor = `rgba(0, 0, 0, ${0.98 * alpha})`;
    }
  }

  function resetTransform(animate = false) {
    scale = 1;
    tx = 0;
    ty = 0;
    applyTransform({ animate });
  }

  function clampPan(nx, ny, nextScale = scale) {
    if (nextScale <= 1.02) return { x: 0, y: 0 };
    const vw = lbStage?.clientWidth || window.innerWidth;
    const vh = lbStage?.clientHeight || window.innerHeight;
    const iw = lbImg?.clientWidth || vw;
    const ih = lbImg?.clientHeight || vh;
    const maxX = Math.max(0, (iw * nextScale - vw) / 2 + 40);
    const maxY = Math.max(0, (ih * nextScale - vh) / 2 + 40);
    return {
      x: Math.max(-maxX, Math.min(maxX, nx)),
      y: Math.max(-maxY, Math.min(maxY, ny))
    };
  }

  function zoomTo(targetScale, cx = null, cy = null) {
    const nextScale = Math.max(1, Math.min(5, targetScale));
    if (nextScale <= 1.02) {
      resetTransform(true);
      return;
    }
    if (cx !== null && cy !== null && lbStage) {
      const rect = lbStage.getBoundingClientRect();
      const ox = cx - (rect.left + rect.width / 2);
      const oy = cy - (rect.top + rect.height / 2);
      const ratio = nextScale / scale;
      const clamped = clampPan(tx * ratio - ox * (ratio - 1), ty * ratio - oy * (ratio - 1), nextScale);
      scale = nextScale;
      tx = clamped.x;
      ty = clamped.y;
    } else {
      scale = nextScale;
      const clamped = clampPan(tx, ty, nextScale);
      tx = clamped.x;
      ty = clamped.y;
    }
    applyTransform({ animate: true });
  }

  function pointerCenterAndDist() {
    const pts = [...pointers.values()];
    if (pts.length < 2) return null;
    const [a, b] = pts;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    return {
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      dist: Math.max(10, Math.hypot(dx, dy))
    };
  }

  function buildMediaGrid(mediaList, { sessionId, showCaption = true, maxVisible = 4, onOpen } = {}) {
    const items = Array.isArray(mediaList) ? mediaList.filter(m => m && (m.blob || m.path)) : [];
    if (!items.length) return null;
    const sid = sessionId || app().getCurrent?.()?.id || '';
    const n = items.length;
    const layoutClass = n === 1 ? 'c2-mgrid-1' : n === 2 ? 'c2-mgrid-2' : 'c2-mgrid-grid';

    const wrap = document.createElement('div');
    wrap.className = `c2-mgrid ${layoutClass}`;

    const visible = items.slice(0, maxVisible);
    visible.forEach((m, idx) => {
      const cell = document.createElement('div');
      cell.className = 'c2-mgrid-item';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'c2-media-tile';
      if (m.blob) btn.dataset.blob = m.blob;
      if (m.path) btn.dataset.path = m.path;
      const name = fileNameOf(m);
      btn.setAttribute('aria-label', name);

      if (m.w && m.h) {
        if (n === 1) {
          btn.style.aspectRatio = `${m.w} / ${m.h}`;
        }
      }

      const img = document.createElement('img');
      img.alt = name;
      img.loading = 'lazy';
      img.decoding = 'async';
      if (m.w && m.h) {
        img.width = m.w;
        img.height = m.h;
        if (n === 1) img.style.aspectRatio = `${m.w} / ${m.h}`;
      }
      btn.appendChild(img);

      if (m.stale) {
        const badge = document.createElement('span');
        badge.className = 'c2-media-stale';
        badge.textContent = t('chat2_image_stale');
        btn.appendChild(badge);
      }

      if (n > maxVisible && idx === visible.length - 1) {
        const over = document.createElement('span');
        over.className = 'c2-mgrid-more';
        over.textContent = `+${n - visible.length}`;
        btn.appendChild(over);
      }

      cell.appendChild(btn);

      if (showCaption) {
        const capParts = [name];
        if (m.source && m.source !== 'turn-artifact') capParts.push(m.source);
        const tm = formatTime(m.time);
        if (tm) capParts.push(tm);
        const cap = document.createElement('div');
        cap.className = 'c2-media-cap';
        cap.textContent = capParts.filter(Boolean).join(' · ');
        cell.appendChild(cap);
      }

      resolveMediaUrl(m, sid).then(u => {
        if (u) img.src = u;
      }).catch(() => {});

      btn.onclick = () => {
        if (typeof onOpen === 'function') {
          onOpen(m, img.src, idx);
        } else {
          openSessionImage(sid, m);
        }
      };

      wrap.appendChild(cell);
    });

    return wrap;
  }

  function renderInfoDrawer(cur) {
    if (!lbInfo) return;
    if (!lbInfoOpen || !cur) {
      lbInfo.hidden = true;
      lbInfo.innerHTML = '';
      return;
    }
    const rows = [];
    if (cur.path) rows.push([t('media_info_path'), cur.path]);
    if (cur.w && cur.h) rows.push([t('media_info_dimensions'), `${cur.w} × ${cur.h}`]);
    const sz = formatSize(cur.bytes || cur.size);
    if (sz) rows.push([t('media_info_size'), sz]);
    const tm = cur.time || cur.modified;
    if (tm) {
      try {
        const loc = global.DeckI18n?.getLocale?.() || undefined;
        rows.push([t('media_info_time'), new Date(tm).toLocaleString(loc)]);
      } catch {}
    }
    const src = cur.source || cur.origin || '';
    if (src) rows.push([t('media_info_source'), src]);
    if (cur.stale) rows.push([t('media_info_stale'), t('chat2_image_stale')]);

    lbInfo.hidden = false;
    lbInfo.innerHTML = rows.map(([k, v]) => `
      <div class="c2-lb-info-row">
        <span class="c2-lb-info-k">${esc(k)}</span>
        <span class="c2-lb-info-v">${esc(v)}</span>
      </div>`).join('') || `<div class="c2-lb-info-row"><span>${esc(fileNameOf(cur))}</span></div>`;
  }

  function renderLightboxItem() {
    if (!lbEl || !lbItems.length) return;
    lbIndex = Math.max(0, Math.min(lbItems.length - 1, lbIndex));
    const cur = lbItems[lbIndex];
    resetTransform(false);

    lbCount.textContent = `${lbIndex + 1} / ${lbItems.length}`;
    lbTitle.textContent = fileNameOf(cur);
    lbPrev.hidden = lbItems.length <= 1 || lbIndex === 0;
    lbNext.hidden = lbItems.length <= 1 || lbIndex >= lbItems.length - 1;

    const seq = ++lbReqSeq;
    lbImg.removeAttribute('src');
    resolveMediaUrl(cur, lbSessionId).then(u => {
      if (lbOpen && seq === lbReqSeq && u) {
        lbImg.src = u;
        lbImg.alt = fileNameOf(cur);
      }
    }).catch(() => {});

    lbBar.innerHTML = '';
    const mkBtn = (label, onClick, { active = false } = {}) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'c2-lb-btn' + (active ? ' is-active' : '');
      b.textContent = label;
      b.onclick = onClick;
      return b;
    };

    lbBar.appendChild(mkBtn(t('media_action_annotate'), () => {
      if (global.DeckChat?.annotate?.open) {
        closeLightbox();
        global.DeckChat.annotate.open({ ...cur, sessionId: lbSessionId });
      } else {
        app().toast?.(t('media_action_annotate'));
      }
    }));

    lbBar.appendChild(mkBtn(t('media_action_save'), () => {
      const sid = lbSessionId || app().getCurrent?.()?.id;
      const fname = cur.path ? fileNameOf(cur) : `image${extFromMime(cur.mime)}`;
      if (cur.blob && sid) {
        app().download?.(`/sessions/${encodeURIComponent(sid)}/chat/blob/${cur.blob}`, fname);
      } else if (cur.path && sid) {
        app().download?.(`/sessions/${encodeURIComponent(sid)}/file?path=${encodeURIComponent(cur.path)}`, fname);
      }
    }));

    if (cur.path) {
      lbBar.appendChild(mkBtn(t('media_action_copy_path'), () => app().copy?.(cur.path)));
    }
    if (cur.itemId) {
      lbBar.appendChild(mkBtn(t('media_action_jump_chat'), () => {
        const targetId = cur.itemId;
        closeLightbox();
        app().setView?.('chat');
        requestAnimationFrame(() => global.DeckChat?.scrollToItem?.(targetId));
      }));
    }
    if (cur.path && app().openInFiles) {
      lbBar.appendChild(mkBtn(t('media_action_open_files'), () => {
        const targetPath = cur.path;
        closeLightbox();
        app().openInFiles(targetPath);
      }));
    }
    lbBar.appendChild(mkBtn(t('media_action_info'), () => {
      lbInfoOpen = !lbInfoOpen;
      renderLightboxBarInfoState(cur);
    }, { active: lbInfoOpen }));

    renderInfoDrawer(cur);
  }

  function renderLightboxBarInfoState(cur) {
    renderInfoDrawer(cur);
    const btns = lbBar?.querySelectorAll('.c2-lb-btn');
    if (btns && btns.length) {
      const last = btns[btns.length - 1];
      last.classList.toggle('is-active', lbInfoOpen);
    }
  }

  function ensureLightboxDom() {
    if (lbEl) return;
    lbEl = document.createElement('div');
    lbEl.id = 'c2-lightbox';
    lbEl.className = 'c2-lb';
    lbEl.hidden = true;
    lbEl.setAttribute('role', 'dialog');
    lbEl.setAttribute('aria-modal', 'true');
    lbEl.innerHTML = `
      <div class="c2-lb-head">
        <span class="c2-lb-count" id="c2-lb-count"></span>
        <span class="c2-lb-title" id="c2-lb-title"></span>
        <button type="button" class="c2-lb-close" id="c2-lb-close" aria-label="Close">×</button>
      </div>
      <div class="c2-lb-stage" id="c2-lb-stage">
        <button type="button" class="c2-lb-nav c2-lb-prev" id="c2-lb-prev" aria-label="Previous">‹</button>
        <img class="c2-lb-img" id="c2-lb-img" alt="" draggable="false">
        <button type="button" class="c2-lb-nav c2-lb-next" id="c2-lb-next" aria-label="Next">›</button>
      </div>
      <div class="c2-lb-info" id="c2-lb-info" hidden></div>
      <div class="c2-lb-bar" id="c2-lb-bar"></div>`;

    document.body.appendChild(lbEl);
    lbStage = document.getElementById('c2-lb-stage');
    lbImg = document.getElementById('c2-lb-img');
    lbCount = document.getElementById('c2-lb-count');
    lbTitle = document.getElementById('c2-lb-title');
    lbPrev = document.getElementById('c2-lb-prev');
    lbNext = document.getElementById('c2-lb-next');
    lbBar = document.getElementById('c2-lb-bar');
    lbInfo = document.getElementById('c2-lb-info');

    document.getElementById('c2-lb-close').onclick = () => closeLightbox();
    lbPrev.onclick = e => { e.stopPropagation(); goTo(lbIndex - 1); };
    lbNext.onclick = e => { e.stopPropagation(); goTo(lbIndex + 1); };

    lbStage.style.touchAction = 'none';
    lbStage.addEventListener('pointerdown', e => {
      if (e.target.closest('.c2-lb-nav')) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try { lbStage.setPointerCapture(e.pointerId); } catch {}
      if (pointers.size === 1) {
        gesture = {
          mode: scale > 1.05 ? 'pan' : 'undecided',
          startX: e.clientX,
          startY: e.clientY,
          startTx: tx,
          startTy: ty,
          dx: 0,
          dy: 0,
          moved: false
        };
      } else if (pointers.size === 2) {
        const pd = pointerCenterAndDist();
        if (pd) {
          gesture = {
            mode: 'pinch',
            startDist: pd.dist,
            startScale: scale,
            startMidX: pd.x,
            startMidY: pd.y,
            startTx: tx,
            startTy: ty,
            moved: true
          };
        }
      }
    });

    lbStage.addEventListener('pointermove', e => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2 && gesture?.mode === 'pinch') {
        const pd = pointerCenterAndDist();
        if (!pd) return;
        const nextScale = Math.max(1, Math.min(5, gesture.startScale * (pd.dist / gesture.startDist)));
        if (nextScale <= 1.02) {
          scale = 1; tx = 0; ty = 0;
        } else {
          const clamped = clampPan(
            gesture.startTx + (pd.x - gesture.startMidX),
            gesture.startTy + (pd.y - gesture.startMidY),
            nextScale
          );
          scale = nextScale;
          tx = clamped.x;
          ty = clamped.y;
        }
        applyTransform({ animate: false });
        return;
      }
      if (pointers.size === 1 && gesture && gesture.mode !== 'pinch') {
        const dx = e.clientX - gesture.startX;
        const dy = e.clientY - gesture.startY;
        gesture.dx = dx;
        gesture.dy = dy;
        if (Math.hypot(dx, dy) > 8) gesture.moved = true;
        if (scale > 1.05) {
          const clamped = clampPan(gesture.startTx + dx, gesture.startTy + dy, scale);
          tx = clamped.x;
          ty = clamped.y;
          applyTransform({ animate: false });
          return;
        }
        if (gesture.mode === 'undecided' && Math.hypot(dx, dy) > 10) {
          gesture.mode = Math.abs(dx) >= Math.abs(dy) ? 'swipe-x' : 'swipe-y';
        }
        if (gesture.mode === 'swipe-x') {
          const atEdge = (dx > 0 && lbIndex === 0) || (dx < 0 && lbIndex >= lbItems.length - 1);
          tx = atEdge ? dx * 0.25 : dx;
          ty = 0;
          applyTransform({ animate: false });
        } else if (gesture.mode === 'swipe-y' && dy > 0) {
          tx = 0;
          ty = dy;
          applyTransform({ animate: false });
        }
      }
    });

    const onPointerEnd = e => {
      const had = pointers.has(e.pointerId);
      pointers.delete(e.pointerId);
      if (!had) return;
      if (pointers.size === 1 && gesture?.mode === 'pinch') {
        const rem = [...pointers.values()][0];
        gesture = {
          mode: scale > 1.05 ? 'pan' : 'undecided',
          startX: rem.x,
          startY: rem.y,
          startTx: tx,
          startTy: ty,
          dx: 0,
          dy: 0,
          moved: true
        };
        return;
      }
      if (pointers.size === 0 && gesture) {
        const g = gesture;
        gesture = null;
        if (g.mode === 'swipe-y' && g.dy > 90 && scale <= 1.05) {
          closeLightbox();
          return;
        }
        if (g.mode === 'swipe-x' && Math.abs(g.dx) > 60 && scale <= 1.05) {
          if (g.dx < 0 && lbIndex < lbItems.length - 1) {
            goTo(lbIndex + 1);
            return;
          }
          if (g.dx > 0 && lbIndex > 0) {
            goTo(lbIndex - 1);
            return;
          }
        }
        if (scale <= 1.05 && (tx !== 0 || ty !== 0)) {
          resetTransform(true);
        }
        if (!g.moved) {
          const now = Date.now();
          if (now - lastTapAt < 320 && Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY) < 32) {
            lastTapAt = 0;
            if (scale > 1.05) resetTransform(true);
            else zoomTo(2, e.clientX, e.clientY);
          } else {
            lastTapAt = now;
            lastTapX = e.clientX;
            lastTapY = e.clientY;
          }
        }
      }
    };

    lbStage.addEventListener('pointerup', onPointerEnd);
    lbStage.addEventListener('pointercancel', onPointerEnd);
    lbStage.addEventListener('dblclick', e => {
      if (e.target.closest('.c2-lb-nav')) return;
      if (scale > 1.05) resetTransform(true);
      else zoomTo(2, e.clientX, e.clientY);
    });

    window.addEventListener('keydown', e => {
      if (!lbOpen) return;
      if (e.key === 'Escape') { e.preventDefault(); closeLightbox(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); goTo(lbIndex - 1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); goTo(lbIndex + 1); }
      else if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomTo(scale + 0.5); }
      else if (e.key === '-') { e.preventDefault(); zoomTo(scale - 0.5); }
      else if (e.key === '0') { e.preventDefault(); resetTransform(true); }
    });
  }

  function goTo(nextIdx) {
    if (!lbItems.length) return;
    if (nextIdx < 0 || nextIdx >= lbItems.length) return;
    lbIndex = nextIdx;
    renderLightboxItem();
  }

  function openLightbox(list, startIndex = 0, { sessionId = null } = {}) {
    const items = Array.isArray(list) ? list.filter(Boolean) : [];
    if (!items.length) return;
    ensureLightboxDom();
    lbItems = items;
    lbIndex = Math.max(0, Math.min(items.length - 1, Number(startIndex) || 0));
    lbSessionId = sessionId || app().getCurrent?.()?.id || null;
    lbInfoOpen = false;
    lbOpen = true;
    lbEl.hidden = false;
    lbEl.style.backgroundColor = '';
    renderLightboxItem();
  }

  function closeLightbox() {
    if (!lbOpen || !lbEl) return false;
    lbOpen = false;
    lbEl.hidden = true;
    lbImg?.removeAttribute('src');
    pointers.clear();
    gesture = null;
    resetTransform(false);
    revokeTransientUrls();
    return true;
  }

  function openSessionImage(sessionId, mediaOrBlob) {
    const sid = sessionId || app().getCurrent?.()?.id || '';
    const gallery = store()?.getMediaGallery?.(sid) || [];
    const targetBlob = typeof mediaOrBlob === 'string'
      ? mediaOrBlob
      : mediaOrBlob?.blob;
    const targetPath = typeof mediaOrBlob === 'object' ? mediaOrBlob?.path : '';
    const targetItemId = typeof mediaOrBlob === 'object' ? mediaOrBlob?.itemId : '';

    if (gallery.length) {
      let idx = -1;
      if (targetItemId && targetBlob) {
        idx = gallery.findIndex(x => x.itemId === targetItemId && x.blob === targetBlob);
      }
      if (idx < 0 && targetBlob) {
        idx = gallery.findIndex(x => x.blob === targetBlob);
      }
      if (idx < 0 && targetPath) {
        idx = gallery.findIndex(x => x.path === targetPath);
      }
      if (idx >= 0) {
        openLightbox(gallery, idx, { sessionId: sid });
        return;
      }
    }

    const single = typeof mediaOrBlob === 'object' && mediaOrBlob
      ? mediaOrBlob
      : (targetBlob ? { blob: targetBlob } : { path: String(mediaOrBlob || '') });
    openLightbox([single], 0, { sessionId: sid });
  }

  function openFileLightbox(fileObj, list = null) {
    if (!fileObj) return;
    const items = Array.isArray(list) && list.length ? list : [fileObj];
    const idx = Math.max(0, items.findIndex(x => x?.path === fileObj.path));
    openLightbox(items, idx, { sessionId: app().getCurrent?.()?.id || null });
  }

  function ensureGalleryDom() {
    if (galEl) return;
    galEl = document.createElement('div');
    galEl.id = 'c2-gallery';
    galEl.className = 'c2-gal-overlay';
    galEl.hidden = true;
    galEl.setAttribute('role', 'dialog');
    galEl.setAttribute('aria-modal', 'true');
    galEl.innerHTML = `
      <div class="c2-gal-head">
        <span class="c2-gal-title" id="c2-gal-title"></span>
        <button type="button" class="c2-gal-close" id="c2-gal-close" aria-label="Close">×</button>
      </div>
      <div class="c2-gal-body" id="c2-gal-body"></div>`;
    document.body.appendChild(galEl);
    document.getElementById('c2-gal-close').onclick = () => closeGallery();
  }

  function openGallery(sessionId) {
    const sid = sessionId || app().getCurrent?.()?.id || '';
    const items = store()?.getMediaGallery?.(sid) || [];
    ensureGalleryDom();
    document.getElementById('c2-gal-title').textContent = t('media_gallery_title');
    const body = document.getElementById('c2-gal-body');
    body.innerHTML = '';

    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'c2-empty';
      empty.textContent = t('media_gallery_empty');
      body.appendChild(empty);
    } else {
      const grid = document.createElement('div');
      grid.className = 'c2-gallery-grid';
      items.forEach((m, idx) => {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'c2-gal-card';
        const img = document.createElement('img');
        img.alt = fileNameOf(m);
        img.loading = 'lazy';
        img.decoding = 'async';
        if (m.w && m.h) { img.width = m.w; img.height = m.h; }
        const cap = document.createElement('span');
        cap.className = 'c2-gal-cap';
        cap.textContent = fileNameOf(m);
        card.append(img, cap);
        resolveMediaUrl(m, sid).then(u => { if (u) img.src = u; }).catch(() => {});
        card.onclick = () => {
          closeGallery();
          openLightbox(items, idx, { sessionId: sid });
        };
        grid.appendChild(card);
      });
      body.appendChild(grid);
    }

    galEl.hidden = false;
  }

  function closeGallery() {
    if (!galEl || galEl.hidden) return false;
    galEl.hidden = true;
    const body = document.getElementById('c2-gal-body');
    if (body) body.innerHTML = '';
    return true;
  }

  function closeIfOpen() {
    if (closeLightbox()) return true;
    if (closeGallery()) return true;
    return false;
  }

  global.DeckChat = global.DeckChat || {};
  global.DeckChat.media = {
    buildMediaGrid,
    openLightbox,
    closeLightbox,
    openSessionImage,
    openFileLightbox,
    openGallery,
    closeGallery,
    closeIfOpen,
    zoomTo: s => zoomTo(s),
    getLightboxState: () => ({ open: lbOpen, index: lbIndex, total: lbItems.length, scale })
  };
})(typeof window !== 'undefined' ? window : globalThis);
