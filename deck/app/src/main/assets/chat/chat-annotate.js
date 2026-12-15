'use strict';
(function (global) {
  const MAX_EXPORT_SIDE = 2560;
  const MAX_PIXEL_BUDGET = 40000000;
  const COLORS = ['#EF4444', '#FACC15', '#22C55E', '#3B82F6', '#FFFFFF'];
  const WIDTHS = [
    { key: 'thin', factor: 2.5, dot: 6 },
    { key: 'med', factor: 5, dot: 10 },
    { key: 'thick', factor: 10, dot: 15 }
  ];
  const TOOLS = [
    { id: 'pen', key: 'annot_tool_pen', icon: '<path d="M12 19l7-7 3 3-7 7-3-3z"/><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/>' },
    { id: 'highlighter', key: 'annot_tool_highlighter', icon: '<path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>' },
    { id: 'arrow', key: 'annot_tool_arrow', icon: '<line x1="5" y1="19" x2="19" y2="5"/><polyline points="10 5 19 5 19 14"/>' },
    { id: 'rect', key: 'annot_tool_rect', icon: '<rect x="4" y="5" width="16" height="14" rx="2"/>' },
    { id: 'ellipse', key: 'annot_tool_ellipse', icon: '<circle cx="12" cy="12" r="8"/>' },
    { id: 'text', key: 'annot_tool_text', icon: '<polyline points="4 7 4 4 20 4 20 7"/><line x1="9" y1="20" x2="15" y2="20"/><line x1="12" y1="4" x2="12" y2="20"/>' },
    { id: 'pin', key: 'annot_tool_pin', icon: '<circle cx="12" cy="12" r="9"/><path d="M10.5 9.5L12 8v8"/>' },
    { id: 'eraser', key: 'annot_tool_eraser', icon: '<path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/>' }
  ];

  let rootEl = null;
  let stageEl = null;
  let canvasEl = null;
  let ctx = null;
  let promptEl = null;
  let confirmEl = null;
  let undoBtn = null;
  let redoBtn = null;
  let doneBtn = null;

  let isOpen = false;
  let sessionId = null;
  let sourceMedia = null;
  let imgEl = null;
  let imgW = 0;
  let imgH = 0;
  let ownedUrl = '';

  let activeTool = 'arrow';
  let activeColor = COLORS[0];
  let activeWidthIdx = 1;
  let objects = [];
  let undoStack = [];
  let redoStack = [];
  let draftObj = null;

  let stageW = 300;
  let stageH = 300;
  let fitScale = 1;
  let userZoom = 1;
  let panX = 0;
  let panY = 0;
  let dirty = false;
  let rafId = 0;

  const pointers = new Map();
  let drawGesture = null;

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

  function unitScale() {
    if (!imgW || !imgH) return 1;
    return Math.max(0.5, Math.min(2.5, Math.min(imgW, imgH) / 360));
  }

  function strokePx(factor) {
    return Math.max(1.5, factor * unitScale());
  }

  function markDirty() {
    dirty = true;
    if (!rafId && isOpen) {
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  function syncButtons() {
    if (undoBtn) undoBtn.disabled = undoStack.length === 0;
    if (redoBtn) redoBtn.disabled = redoStack.length === 0;
    if (!rootEl) return;
    for (const b of rootEl.querySelectorAll('.c2-ann-tool')) {
      b.classList.toggle('is-active', b.dataset.tool === activeTool);
    }
    for (const b of rootEl.querySelectorAll('.c2-ann-swatch')) {
      b.classList.toggle('is-active', b.dataset.color === activeColor);
    }
    for (const b of rootEl.querySelectorAll('.c2-ann-wbtn')) {
      b.classList.toggle('is-active', Number(b.dataset.widx) === activeWidthIdx);
    }
  }

  function pushUndoSnapshot() {
    undoStack.push(objects.map(o => ({ ...o, points: o.points ? o.points.map(p => ({ ...p })) : undefined })));
    if (undoStack.length > 60) undoStack.shift();
    redoStack = [];
    syncButtons();
  }

  function undo() {
    if (!undoStack.length) return;
    redoStack.push(objects.map(o => ({ ...o, points: o.points ? o.points.map(p => ({ ...p })) : undefined })));
    objects = undoStack.pop();
    syncButtons();
    markDirty();
  }

  function redo() {
    if (!redoStack.length) return;
    undoStack.push(objects.map(o => ({ ...o, points: o.points ? o.points.map(p => ({ ...p })) : undefined })));
    objects = redoStack.pop();
    syncButtons();
    markDirty();
  }

  function clearAll() {
    if (!objects.length) return;
    pushUndoSnapshot();
    objects = [];
    markDirty();
  }

  function nextPinNumber() {
    let maxN = 0;
    for (const o of objects) {
      if (o.type === 'pin' && Number(o.num) > maxN) maxN = Number(o.num);
    }
    return maxN + 1;
  }

  function viewScale() {
    return fitScale * userZoom;
  }

  function updateCanvasLayout() {
    if (!stageEl || !canvasEl || !imgW || !imgH) return;
    const rect = stageEl.getBoundingClientRect();
    stageW = Math.max(100, rect.width || window.innerWidth);
    stageH = Math.max(100, rect.height || (window.innerHeight - 180));
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    canvasEl.width = Math.round(stageW * dpr);
    canvasEl.height = Math.round(stageH * dpr);
    canvasEl.style.width = `${stageW}px`;
    canvasEl.style.height = `${stageH}px`;
    fitScale = Math.min((stageW - 16) / imgW, (stageH - 16) / imgH);
    if (!Number.isFinite(fitScale) || fitScale <= 0) fitScale = 1;
    markDirty();
  }

  function screenToImage(clientX, clientY) {
    const rect = stageEl.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const vs = viewScale();
    return {
      x: (sx - stageW / 2 - panX) / vs + imgW / 2,
      y: (sy - stageH / 2 - panY) / vs + imgH / 2
    };
  }

  function drawSingleObject(c, o) {
    if (!o) return;
    c.save();
    c.strokeStyle = o.color || '#EF4444';
    c.fillStyle = o.color || '#EF4444';
    c.lineCap = 'round';
    c.lineJoin = 'round';
    const lw = o.width || 4;
    c.lineWidth = lw;

    if (o.type === 'pen' || o.type === 'highlighter') {
      if (o.type === 'highlighter') {
        c.globalAlpha = 0.38;
        c.lineWidth = lw * 3;
      }
      const pts = o.points || [];
      if (pts.length === 1) {
        c.beginPath();
        c.arc(pts[0].x, pts[0].y, c.lineWidth / 2, 0, Math.PI * 2);
        c.fill();
      } else if (pts.length > 1) {
        c.beginPath();
        c.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) c.lineTo(pts[i].x, pts[i].y);
        c.stroke();
      }
    } else if (o.type === 'arrow') {
      const dx = o.x2 - o.x1;
      const dy = o.y2 - o.y1;
      const len = Math.hypot(dx, dy);
      if (len >= 1) {
        const angle = Math.atan2(dy, dx);
        const head = Math.max(lw * 3, Math.min(len * 0.45, lw * 4.5));
        const endX = o.x2 - Math.cos(angle) * (head * 0.55);
        const endY = o.y2 - Math.sin(angle) * (head * 0.55);
        c.beginPath();
        c.moveTo(o.x1, o.y1);
        c.lineTo(endX, endY);
        c.stroke();
        c.beginPath();
        c.moveTo(o.x2, o.y2);
        c.lineTo(o.x2 - head * Math.cos(angle - Math.PI / 6), o.y2 - head * Math.sin(angle - Math.PI / 6));
        c.lineTo(o.x2 - head * Math.cos(angle + Math.PI / 6), o.y2 - head * Math.sin(angle + Math.PI / 6));
        c.closePath();
        c.fill();
      }
    } else if (o.type === 'rect') {
      c.strokeRect(
        Math.min(o.x1, o.x2),
        Math.min(o.y1, o.y2),
        Math.abs(o.x2 - o.x1),
        Math.abs(o.y2 - o.y1)
      );
    } else if (o.type === 'ellipse') {
      const cx = (o.x1 + o.x2) / 2;
      const cy = (o.y1 + o.y2) / 2;
      const rx = Math.max(1, Math.abs(o.x2 - o.x1) / 2);
      const ry = Math.max(1, Math.abs(o.y2 - o.y1) / 2);
      c.beginPath();
      c.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      c.stroke();
    } else if (o.type === 'text') {
      const fs = Math.max(10, Math.round(lw * 3.5));
      c.font = `700 ${fs}px sans-serif`;
      c.textBaseline = 'middle';
      const txt = String(o.text || '');
      c.lineWidth = Math.max(2, fs * 0.18);
      c.strokeStyle = 'rgba(0, 0, 0, 0.78)';
      c.strokeText(txt, o.x, o.y);
      c.fillText(txt, o.x, o.y);
    } else if (o.type === 'pin') {
      const r = Math.max(6, Math.round(14 * unitScale()));
      c.beginPath();
      c.arc(o.x, o.y, r, 0, Math.PI * 2);
      c.fill();
      c.lineWidth = Math.max(1.5, r * 0.16);
      c.strokeStyle = '#FFFFFF';
      c.stroke();
      c.fillStyle = o.color === '#FFFFFF' || o.color === '#FACC15' ? '#111118' : '#FFFFFF';
      c.font = `700 ${Math.max(8, Math.round(r * 1.15))}px sans-serif`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(String(o.num || 1), o.x, o.y + 0.5);
    }
    c.restore();
  }

  function renderFrame() {
    rafId = 0;
    if (!dirty || !isOpen || !ctx || !imgEl) return;
    dirty = false;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, stageW, stageH);

    const vs = viewScale();
    ctx.translate(stageW / 2 + panX, stageH / 2 + panY);
    ctx.scale(vs, vs);
    ctx.translate(-imgW / 2, -imgH / 2);

    ctx.drawImage(imgEl, 0, 0, imgW, imgH);
    for (const o of objects) drawSingleObject(ctx, o);
    if (draftObj) drawSingleObject(ctx, draftObj);
    ctx.restore();
  }

  function distToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(px - x1, py - y1);
    const u = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    return Math.hypot(px - (x1 + u * dx), py - (y1 + u * dy));
  }

  function hitTestObject(o, pt) {
    const tol = Math.max(10, 14 * unitScale(), (o.width || 4) * 2);
    if (o.type === 'pin') {
      return Math.hypot(pt.x - o.x, pt.y - o.y) <= Math.max(14, 18 * unitScale());
    }
    if (o.type === 'text') {
      const w = Math.max(30, String(o.text || '').length * (o.width || 4) * 2);
      const h = (o.width || 4) * 4;
      return pt.x >= o.x - tol && pt.x <= o.x + w + tol && pt.y >= o.y - h && pt.y <= o.y + h;
    }
    if (o.type === 'pen' || o.type === 'highlighter') {
      const pts = o.points || [];
      const t2 = o.type === 'highlighter' ? tol * 1.5 : tol;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[i + 1] || a;
        if (distToSegment(pt.x, pt.y, a.x, a.y, b.x, b.y) <= t2) return true;
      }
      return false;
    }
    if (o.type === 'arrow') {
      return distToSegment(pt.x, pt.y, o.x1, o.y1, o.x2, o.y2) <= tol;
    }
    if (o.type === 'rect' || o.type === 'ellipse') {
      const minX = Math.min(o.x1, o.x2) - tol;
      const maxX = Math.max(o.x1, o.x2) + tol;
      const minY = Math.min(o.y1, o.y2) - tol;
      const maxY = Math.max(o.y1, o.y2) + tol;
      return pt.x >= minX && pt.x <= maxX && pt.y >= minY && pt.y <= maxY;
    }
    return false;
  }

  function eraseAt(pt) {
    for (let i = objects.length - 1; i >= 0; i--) {
      if (hitTestObject(objects[i], pt)) {
        pushUndoSnapshot();
        objects.splice(i, 1);
        markDirty();
        return true;
      }
    }
    return false;
  }

  function openInlinePrompt(title, defaultVal, onSubmit) {
    if (!promptEl) return;
    promptEl.hidden = false;
    const lbl = promptEl.querySelector('#c2-ann-prompt-lbl');
    const inp = promptEl.querySelector('#c2-ann-prompt-inp');
    const form = promptEl.querySelector('#c2-ann-prompt-form');
    const cancel = promptEl.querySelector('#c2-ann-prompt-cancel');
    lbl.textContent = title;
    inp.value = defaultVal || '';
    cancel.onclick = () => { promptEl.hidden = true; };
    form.onsubmit = e => {
      e.preventDefault();
      const val = inp.value.trim();
      promptEl.hidden = true;
      onSubmit(val);
    };
    inp.focus();
  }

  function ensureDom() {
    if (rootEl) return;
    rootEl = document.createElement('div');
    rootEl.id = 'c2-annotate';
    rootEl.className = 'c2-ann';
    rootEl.hidden = true;
    rootEl.setAttribute('role', 'dialog');
    rootEl.setAttribute('aria-modal', 'true');

    rootEl.innerHTML = `
      <div class="c2-ann-head">
        <button type="button" class="c2-ann-hbtn" id="c2-ann-cancel"></button>
        <div class="c2-ann-hgroup">
          <button type="button" class="c2-ann-hbtn" id="c2-ann-undo"></button>
          <button type="button" class="c2-ann-hbtn" id="c2-ann-redo"></button>
          <button type="button" class="c2-ann-hbtn" id="c2-ann-clear"></button>
        </div>
        <button type="button" class="c2-ann-done" id="c2-ann-done"></button>
      </div>
      <div class="c2-ann-confirm" id="c2-ann-confirm" hidden>
        <span id="c2-ann-confirm-txt"></span>
        <div class="c2-ann-confirm-acts">
          <button type="button" class="c2-mini-btn" id="c2-ann-keep"></button>
          <button type="button" class="c2-mini-btn c2-ann-danger" id="c2-ann-discard"></button>
        </div>
      </div>
      <div class="c2-ann-stage" id="c2-ann-stage">
        <canvas id="c2-ann-canvas"></canvas>
      </div>
      <div class="c2-ann-prompt" id="c2-ann-prompt" hidden>
        <form id="c2-ann-prompt-form" class="c2-ann-prompt-box">
          <label class="c2-ann-prompt-lbl" id="c2-ann-prompt-lbl" for="c2-ann-prompt-inp"></label>
          <input id="c2-ann-prompt-inp" class="c2-ann-prompt-inp" type="text" autocomplete="off">
          <div class="c2-ann-prompt-acts">
            <button type="button" class="btn small" id="c2-ann-prompt-cancel"></button>
            <button type="submit" class="btn small accent" id="c2-ann-prompt-ok"></button>
          </div>
        </form>
      </div>
      <div class="c2-ann-toolbar">
        <div class="c2-ann-tools" id="c2-ann-tools"></div>
        <div class="c2-ann-opts">
          <div class="c2-ann-colors" id="c2-ann-colors"></div>
          <div class="c2-ann-widths" id="c2-ann-widths"></div>
        </div>
      </div>`;

    document.body.appendChild(rootEl);
    stageEl = document.getElementById('c2-ann-stage');
    canvasEl = document.getElementById('c2-ann-canvas');
    ctx = canvasEl.getContext('2d');
    promptEl = document.getElementById('c2-ann-prompt');
    confirmEl = document.getElementById('c2-ann-confirm');
    undoBtn = document.getElementById('c2-ann-undo');
    redoBtn = document.getElementById('c2-ann-redo');
    doneBtn = document.getElementById('c2-ann-done');

    const toolsBox = document.getElementById('c2-ann-tools');
    for (const tl of TOOLS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'c2-ann-tool';
      b.dataset.tool = tl.id;
      b.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${tl.icon}</svg><span data-k="${tl.key}"></span>`;
      b.onclick = () => { activeTool = tl.id; syncButtons(); };
      toolsBox.appendChild(b);
    }

    const colorsBox = document.getElementById('c2-ann-colors');
    for (const c of COLORS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'c2-ann-swatch';
      b.dataset.color = c;
      b.style.backgroundColor = c;
      b.setAttribute('aria-label', c);
      b.onclick = () => { activeColor = c; syncButtons(); };
      colorsBox.appendChild(b);
    }

    const widthsBox = document.getElementById('c2-ann-widths');
    WIDTHS.forEach((w, idx) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'c2-ann-wbtn';
      b.dataset.widx = String(idx);
      b.setAttribute('aria-label', w.key);
      b.innerHTML = `<i style="width:${w.dot}px;height:${w.dot}px"></i>`;
      b.onclick = () => { activeWidthIdx = idx; syncButtons(); };
      widthsBox.appendChild(b);
    });

    undoBtn.onclick = () => undo();
    redoBtn.onclick = () => redo();
    document.getElementById('c2-ann-clear').onclick = () => clearAll();
    document.getElementById('c2-ann-cancel').onclick = () => requestClose();
    document.getElementById('c2-ann-keep').onclick = () => { confirmEl.hidden = true; };
    document.getElementById('c2-ann-discard').onclick = () => closeEditor({ force: true });
    doneBtn.onclick = () => exportAndSave();

    stageEl.style.touchAction = 'none';
    const pinchDist = () => {
      const pts = [...pointers.values()];
      if (pts.length < 2) return null;
      const [a, b] = pts;
      return {
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        dist: Math.max(10, Math.hypot(b.x - a.x, b.y - a.y))
      };
    };

    stageEl.addEventListener('pointerdown', e => {
      const pid = e.pointerId ?? 1;
      pointers.set(pid, { x: e.clientX, y: e.clientY });
      try { stageEl.setPointerCapture(pid); } catch {}
      if (pointers.size === 2) {
        draftObj = null;
        const pd = pinchDist();
        drawGesture = {
          mode: 'pinch',
          startDist: pd.dist,
          startZoom: userZoom,
          startMidX: pd.x,
          startMidY: pd.y,
          startPanX: panX,
          startPanY: panY
        };
        markDirty();
        return;
      }
      if (pointers.size === 1) {
        const pt = screenToImage(e.clientX, e.clientY);
        const w = strokePx(WIDTHS[activeWidthIdx].factor);
        drawGesture = { mode: 'draw', startPt: pt, moved: false };
        if (activeTool === 'eraser') {
          eraseAt(pt);
        } else if (activeTool === 'pen' || activeTool === 'highlighter') {
          draftObj = { type: activeTool, color: activeColor, width: w, points: [pt] };
          markDirty();
        } else if (activeTool === 'arrow' || activeTool === 'rect' || activeTool === 'ellipse') {
          draftObj = { type: activeTool, color: activeColor, width: w, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
          markDirty();
        }
      }
    });

    stageEl.addEventListener('pointermove', e => {
      const pid = e.pointerId ?? 1;
      if (!pointers.has(pid)) return;
      pointers.set(pid, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2 && drawGesture?.mode === 'pinch') {
        const pd = pinchDist();
        if (pd) {
          userZoom = Math.max(0.5, Math.min(5, drawGesture.startZoom * (pd.dist / drawGesture.startDist)));
          panX = drawGesture.startPanX + (pd.x - drawGesture.startMidX);
          panY = drawGesture.startPanY + (pd.y - drawGesture.startMidY);
          markDirty();
        }
        return;
      }
      if (pointers.size === 1 && drawGesture?.mode === 'draw') {
        const pt = screenToImage(e.clientX, e.clientY);
        if (Math.hypot(pt.x - drawGesture.startPt.x, pt.y - drawGesture.startPt.y) > 2) {
          drawGesture.moved = true;
        }
        if (activeTool === 'eraser') {
          eraseAt(pt);
        } else if (draftObj && (draftObj.type === 'pen' || draftObj.type === 'highlighter')) {
          const prev = draftObj.points[draftObj.points.length - 1];
          if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 1) {
            draftObj.points.push(pt);
            markDirty();
          }
        } else if (draftObj) {
          draftObj.x2 = pt.x;
          draftObj.y2 = pt.y;
          markDirty();
        }
      }
    });

    const onUp = e => {
      const pid = e.pointerId ?? 1;
      const had = pointers.has(pid);
      pointers.delete(pid);
      if (!had) return;
      if (pointers.size === 0 && drawGesture?.mode === 'draw') {
        const pt = screenToImage(e.clientX, e.clientY);
        const w = strokePx(WIDTHS[activeWidthIdx].factor);
        if (draftObj) {
          if (draftObj.type === 'pen' || draftObj.type === 'highlighter') {
            pushUndoSnapshot();
            objects.push(draftObj);
          } else if (Math.hypot(draftObj.x2 - draftObj.x1, draftObj.y2 - draftObj.y1) >= 2) {
            pushUndoSnapshot();
            objects.push(draftObj);
          }
          draftObj = null;
          markDirty();
        } else if (activeTool === 'pin') {
          const num = nextPinNumber();
          pushUndoSnapshot();
          const pinObj = { type: 'pin', num, x: pt.x, y: pt.y, color: activeColor, width: w, note: '' };
          objects.push(pinObj);
          markDirty();
          openInlinePrompt(t('annot_pin_prompt', { n: num }), '', note => {
            pinObj.note = note || '';
          });
        } else if (activeTool === 'text') {
          openInlinePrompt(t('annot_text_prompt'), '', txt => {
            if (!txt) return;
            pushUndoSnapshot();
            objects.push({ type: 'text', x: pt.x, y: pt.y, text: txt, color: activeColor, width: w });
            markDirty();
          });
        }
        drawGesture = null;
      } else if (pointers.size === 0) {
        drawGesture = null;
      }
    };

    stageEl.addEventListener('pointerup', onUp);
    stageEl.addEventListener('pointercancel', onUp);
    global.addEventListener('resize', () => {
      if (isOpen) updateCanvasLayout();
    });
  }

  function refreshLabels() {
    if (!rootEl) return;
    document.getElementById('c2-ann-cancel').textContent = t('annot_cancel');
    undoBtn.textContent = t('annot_undo');
    redoBtn.textContent = t('annot_redo');
    document.getElementById('c2-ann-clear').textContent = t('annot_clear_all');
    doneBtn.textContent = t('annot_done');
    document.getElementById('c2-ann-confirm-txt').textContent = t('annot_discard_confirm');
    document.getElementById('c2-ann-keep').textContent = t('annot_cancel');
    document.getElementById('c2-ann-discard').textContent = t('annot_delete');
    document.getElementById('c2-ann-prompt-cancel').textContent = t('annot_cancel');
    document.getElementById('c2-ann-prompt-ok').textContent = t('annot_done');
    for (const span of rootEl.querySelectorAll('.c2-ann-tool span[data-k]')) {
      span.textContent = t(span.dataset.k);
    }
  }

  async function resolveEditorSrc(mediaItem, sid) {
    if (mediaItem?.url) return mediaItem.url;
    if (mediaItem?.previewUrl) return mediaItem.previewUrl;
    if (mediaItem?.blob && sid && app().fetchChatBlob) {
      return app().fetchChatBlob(sid, mediaItem.blob);
    }
    if (mediaItem?.path && sid && app().api) {
      const r = await app().api(`/sessions/${encodeURIComponent(sid)}/file?path=${encodeURIComponent(mediaItem.path)}`);
      const u = URL.createObjectURL(await r.blob());
      ownedUrl = u;
      return u;
    }
    return mediaItem?.src || '';
  }

  async function open(mediaItem, opts = {}) {
    const sid = opts.sessionId || mediaItem?.sessionId || app().getCurrent?.()?.id;
    if (!sid || !mediaItem) return false;
    ensureDom();
    refreshLabels();

    if (ownedUrl) {
      try { URL.revokeObjectURL(ownedUrl); } catch {}
      ownedUrl = '';
    }
    const srcUrl = await resolveEditorSrc(mediaItem, sid).catch(() => '');
    if (!srcUrl) return false;

    const loadedImg = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = reject;
      im.src = srcUrl;
    }).catch(() => null);
    if (!loadedImg) return false;

    let natW = loadedImg.naturalWidth || 800;
    let natH = loadedImg.naturalHeight || 600;
    if (natW * natH > MAX_PIXEL_BUDGET) {
      app().toast?.(t('annot_40mp_warn'));
    }
    const maxScale = Math.min(1, MAX_EXPORT_SIDE / Math.max(natW, natH));
    imgW = Math.max(1, Math.round(natW * maxScale));
    imgH = Math.max(1, Math.round(natH * maxScale));
    imgEl = loadedImg;

    sessionId = sid;
    sourceMedia = mediaItem;
    objects = [];
    undoStack = [];
    redoStack = [];
    draftObj = null;
    userZoom = 1;
    panX = 0;
    panY = 0;
    confirmEl.hidden = true;
    promptEl.hidden = true;
    isOpen = true;
    rootEl.hidden = false;

    syncButtons();
    requestAnimationFrame(() => updateCanvasLayout());
    return true;
  }

  function closeEditor({ force = false } = {}) {
    if (!isOpen || !rootEl) return false;
    if (!force && objects.length > 0 && confirmEl) {
      confirmEl.hidden = false;
      return true;
    }
    isOpen = false;
    rootEl.hidden = true;
    if (confirmEl) confirmEl.hidden = true;
    if (promptEl) promptEl.hidden = true;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    pointers.clear();
    draftObj = null;
    imgEl = null;
    if (ownedUrl) {
      try { URL.revokeObjectURL(ownedUrl); } catch {}
      ownedUrl = '';
    }
    return true;
  }

  function requestClose() {
    if (!isOpen) return false;
    if (promptEl && !promptEl.hidden) {
      promptEl.hidden = true;
      return true;
    }
    if (confirmEl && !confirmEl.hidden) {
      confirmEl.hidden = true;
      return true;
    }
    return closeEditor({ force: objects.length === 0 });
  }

  async function exportAndSave() {
    if (!isOpen || !imgEl || !sessionId) return;
    doneBtn.disabled = true;
    try {
      app().toast?.(t('annot_uploading'));
      const off = document.createElement('canvas');
      off.width = imgW;
      off.height = imgH;
      const offCtx = off.getContext('2d');
      offCtx.drawImage(imgEl, 0, 0, imgW, imgH);
      for (const o of objects) drawSingleObject(offCtx, o);

      const pngBlob = await new Promise(resolve => off.toBlob(resolve, 'image/png'));
      if (!pngBlob) throw new Error('PNG export failed');

      const d = new Date();
      const pad = n => String(n).padStart(2, '0');
      const fname = `annotiert-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.png`;

      const form = new FormData();
      form.append('file', pngBlob, fname);
      const uploaded = await app().data?.(`/sessions/${encodeURIComponent(sessionId)}/uploads`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(120000)
      });
      const item = Array.isArray(uploaded) ? uploaded[0] : uploaded;
      if (!item?.path) throw new Error('Upload failed');

      chat().composer?.addAttachments?.([item], [pngBlob]);

      const markers = objects
        .filter(o => o.type === 'pin')
        .sort((a, b) => a.num - b.num)
        .map(o => ({ num: o.num, note: o.note || `Markierung ${o.num}` }));

      chat().select?.add?.(sessionId, {
        kind: 'image',
        imagePath: item.path,
        originalPath: sourceMedia?.path || '',
        markers,
        note: ''
      });

      closeEditor({ force: true });
      app().setView?.('chat');
      chat().composer?.focus?.();
    } catch (e) {
      if (global.Android?.haptic) try { global.Android.haptic(); } catch {}
      app().error?.(e);
    } finally {
      doneBtn.disabled = false;
    }
  }

  global.DeckChat = global.DeckChat || {};
  global.DeckChat.annotate = {
    open,
    closeIfOpen: () => requestClose(),
    closeForce: () => closeEditor({ force: true }),
    isOpen: () => isOpen,
    setTool: id => { activeTool = id; syncButtons(); },
    setColor: col => { activeColor = col; syncButtons(); },
    undo,
    redo,
    clearAll,
    exportAndSave
  };
})(typeof window !== 'undefined' ? window : globalThis);
