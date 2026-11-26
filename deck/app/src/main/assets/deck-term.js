'use strict';
// DeckTerm: natively scrolling modern DOM mirror of the hidden xterm.js VT engine.
// Preserves full Android momentum scrolling in normal scrollback AND translates
// vertical touch swipes into SGR/legacy mouse-wheel events for fullscreen TUI agents
// (Claude Code, Grok, Antigravity) while keeping long-press text selection intact.
(function () {
  const HTML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  const esc = s => s.replace(/[&<>"]/g, c => HTML[c]);
  const URLS = /https?:\/\/[^\s"'<>`│┃]+[^\s"'<>`│┃.,;:!?)\]}]/g;
  let FG = '#F4F3EE', BG = '#070709';
  const DARK_BASE = [
    '#09090B', '#F43F5E', '#14B8A6', '#F59E0B',
    '#3B82F6', '#A78BFA', '#22D3EE', '#F4F3EE',
    '#6B6B78', '#FB7185', '#2DD4BF', '#FBBF24',
    '#60A5FA', '#C4B5FD', '#67E8F9', '#FFFFFF'
  ];
  const LIGHT_BASE = [
    '#18181B', '#DC2626', '#0F766E', '#B45309',
    '#1D4ED8', '#7C3AED', '#0E7490', '#3F3F46',
    '#52525B', '#E11D48', '#0D9488', '#D97706',
    '#2563EB', '#6D28D9', '#0891B2', '#09090B'
  ];
  const hex = n => '#' + n.toString(16).padStart(6, '0');
  function buildPalette(base) {
    return Array.from({ length: 256 }, (_, i) => {
      if (i < 16) return base[i];
      if (i < 232) {
        i -= 16;
        const v = [0, 95, 135, 175, 215, 255];
        return hex((v[Math.floor(i / 36)] << 16) | (v[Math.floor(i / 6) % 6] << 8) | v[i % 6]);
      }
      const g = 8 + (i - 232) * 10;
      return hex((g << 16) | (g << 8) | g);
    });
  }
  let PALETTE = buildPalette(DARK_BASE);

  class DeckTerm {
    constructor(term, root, opts = {}) {
      this.term = term;
      this.root = root;
      this.opts = opts;
      root.innerHTML =
        '<div class="dterm-scroll"><div class="dterm-space"></div><div class="dterm-rows" aria-live="off"><span class="dterm-comp" hidden></span></div></div>' +
        '<div class="dterm-rail" hidden><i></i></div>' +
        '<div class="dterm-badge" hidden></div>' +
        '<span class="dterm-probe" aria-hidden="true"></span>';
      this.scroller = root.querySelector('.dterm-scroll');
      this.space = root.querySelector('.dterm-space');
      this.rowsEl = root.querySelector('.dterm-rows');
      this.compEl = root.querySelector('.dterm-comp');
      this.rail = root.querySelector('.dterm-rail');
      this.thumb = this.rail.firstChild;
      this.badge = root.querySelector('.dterm-badge');
      this.probe = root.querySelector('.dterm-probe');
      this.rows = new Map();
      this.pool = [];
      this.gen = 0;
      this.pane = null;
      this.follow = true;
      this.active = false;
      this.alt = false;
      this.hit = null;
      this.wheelUp = 0;
      this.pendingWheel = 0;
      this.trimShift = 0;
      this.lastClientH = 0;
      this.resizeGuardUntil = 0;
      this.touching = false;
      this.atomic = false;
      this.lastScrollTop = 0;
      this.compText = '';
      this.fontSize = Number(localStorage.getItem('deck-dfont')) || (window.innerWidth < 700 ? 11.5 : 13);
      this.lh = Math.round(this.fontSize * 1.32);
      this.cw = this.fontSize * 0.6;

      term.onWriteParsed(() => this.schedule());
      term.onResize(() => { this.gen++; this.schedule(); });
      term.onCursorMove(() => this.schedule());
      term.buffer.onBufferChange(() => { this.gen++; this.schedule(); });
      this.hookTrim();

      this.scroller.addEventListener('scroll', () => this.onScroll(), { passive: true });
      this.scroller.addEventListener('touchstart', e => this.touchStart(e), { passive: true });
      this.scroller.addEventListener('touchmove', e => this.touchMove(e), { passive: false });
      this.scroller.addEventListener('touchend', e => this.touchEnd(e), { passive: true });
      this.scroller.addEventListener('touchcancel', e => this.touchEnd(e), { passive: true });
      this.scroller.addEventListener('wheel', e => this.onWheel(e), { passive: false });
      this.scroller.addEventListener('click', e => this.onClick(e));
      this.rail.addEventListener('pointerdown', e => this.railDrag(e));
      document.addEventListener('selectionchange', () => this.onSelection());
    }

    hookTrim() {
      try {
        this.trimHook?.dispose();
        this.trimHook = this.term._core._bufferService.buffers.normal.lines.onTrim(n => {
          this.gen++;
          if (this.alt) return;
          this.trimShift += n;
          if (this.hit) {
            this.hit.y -= n;
            if (this.hit.y < 0) this.hit = null;
          }
        });
      } catch {}
    }

    setActive(on) {
      this.active = on;
      if (on) { this.lastClientH = 0; this.refresh(true); }
      else { this.touching = false; this.stopMomentum(); }
    }

    setPaneMode(mode) {
      this.pane = mode || null;
      this.gen++;
      this.schedule();
    }

    reset(keepMode) {
      if (!keepMode) this.pane = null;
      this.follow = true;
      this.touching = false;
      this.atomic = false;
      this.hit = null;
      this.wheelUp = 0;
      this.pendingWheel = 0;
      this.trimShift = 0;
      this.lastBase = 0;
      this.gen++;
      this.setComposition('');
      this.stopMomentum();
      this.hookTrim();
      this.schedule();
    }

    beginAtomic() {
      const wasFollow = this.follow;
      const scrollTop = this.scroller.scrollTop;
      const height = this.height || this.scroller.scrollHeight;
      const view = this.scroller.clientHeight;
      this.atomic = true;
      if (this.frame) { cancelAnimationFrame(this.frame); this.frame = 0; }
      return { wasFollow, scrollTop, height, view };
    }

    endAtomic(saved) {
      this.atomic = false;
      this.trimShift = 0;
      this.lastBase = 0;
      this.gen++;
      this.hookTrim();
      if (saved) this.follow = saved.wasFollow;
      if (!this.active) return;
      if (saved && !saved.wasFollow && !this.alt) {
        const total = this.term.buffer.active.length;
        const nextHeight = total * this.lh + 12;
        const view = this.scroller.clientHeight || saved.view || 0;
        const maxTop = Math.max(0, nextHeight - view);
        const targetTop = Math.max(0, Math.min(maxTop, saved.scrollTop));
        this.height = nextHeight;
        this.space.style.height = nextHeight + 'px';
        this.scroller.scrollTop = targetTop;
        this.lastScrollTop = targetTop;
      }
      this.render();
    }

    setComposition(text) {
      const next = text || '';
      if (next === this.compText && (!next || !this.compEl.hidden)) return;
      this.compText = next;
      if (!next) {
        this.compEl.hidden = true;
        this.compEl.textContent = '';
        return;
      }
      this.compEl.textContent = next;
      this.positionComposition();
      this.compEl.hidden = false;
    }

    positionComposition() {
      if (!this.compText) return;
      const buf = this.term.buffer.active;
      const y = this.alt ? buf.cursorY : buf.baseY + buf.cursorY;
      this.compEl.style.left = Math.round(buf.cursorX * this.cw) + 'px';
      this.compEl.style.top = (y * this.lh) + 'px';
    }

    setFont(delta) {
      this.fontSize = Math.max(8, Math.min(24, Math.round((this.fontSize + delta) * 10) / 10));
      localStorage.setItem('deck-dfont', this.fontSize);
      this.gen++;
    }

    setTheme(mode) {
      if (mode === 'light') {
        FG = '#141418';
        BG = '#FAF9F6';
        PALETTE = buildPalette(LIGHT_BASE);
      } else if (mode === 'amoled') {
        FG = '#F6F6F4';
        BG = '#000000';
        PALETTE = buildPalette(DARK_BASE);
      } else {
        FG = '#F4F3EE';
        BG = '#070709';
        PALETTE = buildPalette(DARK_BASE);
      }
      this.gen++;
      if (this.active) this.refresh(true);
    }

    onViewportResize() {
      if (!this.active) return;
      const view = this.scroller.clientHeight;
      if (view <= 0) return;
      const prev = this.lastClientH;
      this.lastClientH = view;
      if (prev > 0 && view !== prev) {
        this.resizeGuardUntil = performance.now() + 450;
        if (!this.alt) {
          if (this.follow) {
            this.scroller.scrollTop = this.scroller.scrollHeight;
            this.lastScrollTop = this.scroller.scrollTop;
          } else if (view < prev) {
            this.scroller.scrollTop = Math.max(0, this.scroller.scrollTop + (prev - view));
            this.lastScrollTop = this.scroller.scrollTop;
          }
        }
        this.schedule();
      }
    }

    layout() {
      const fs = this.fontSize;
      const dpr = window.devicePixelRatio || 1;
      this.lh = Math.max(10, Math.round(fs * 1.32 * dpr) / dpr);
      this.root.style.setProperty('--df', fs + 'px');
      this.root.style.setProperty('--dl', this.lh + 'px');
      this.probe.textContent = '0'.repeat(64);
      const w = this.probe.getBoundingClientRect().width / 64;
      this.cw = w > 2 ? w : fs * 0.6;
      const width = this.scroller.clientWidth - 26;
      const scrollerH = this.scroller.clientHeight;
      if (scrollerH > 0) this.onViewportResize();
      const height = scrollerH - 10;
      if (width <= 0 || height <= 0) return null;
      return {
        cols: Math.max(20, Math.floor(width / this.cw)),
        rows: Math.max(5, Math.floor(height / this.lh))
      };
    }

    schedule() {
      if (this.frame || !this.active) return;
      this.frame = requestAnimationFrame(() => { this.frame = 0; this.render(); });
    }

    refresh(force) {
      if (force) this.gen++;
      if (this.frame) { cancelAnimationFrame(this.frame); this.frame = 0; }
      if (this.active) this.render();
    }

    cursorHidden() {
      try { return this.term._core.coreService.isCursorHidden; } catch { return false; }
    }

    mouseMode() {
      return this.pane ? this.pane.mouse : this.term.modes.mouseTrackingMode;
    }

    mouseScroll() {
      return this.alt && this.mouseMode() !== 'none';
    }

    screenTop(buf) {
      return buf.type === 'alternate' ? 0 : buf.baseY;
    }

    render() {
      if (!this.active || this.paused || this.atomic) return;
      const buf = this.term.buffer.active;
      const alt = !!this.pane?.alt || buf.type === 'alternate';
      const lh = this.lh;
      if (alt !== this.alt) {
        this.alt = alt;
        this.root.classList.toggle('alt', alt);
        this.gen++;
        this.wheelUp = 0;
        if (!alt) this.follow = true;
      }
      const mouse = this.mouseScroll();
      if (alt !== this.badgeAlt || mouse !== this.badgeMouse) {
        this.badgeAlt = alt;
        this.badgeMouse = mouse;
        this.showBadge();
      }
      // Batch DOM reads BEFORE any DOM writes to avoid forced synchronous reflows
      const view = this.scroller.clientHeight;
      if (view <= 0) return;
      const prevView = this.lastClientH;
      const viewChanged = prevView > 0 && view !== prevView;
      this.lastClientH = view;
      let curTop = this.scroller.scrollTop;

      const total = alt ? this.term.rows : buf.length;
      const height = total * lh + 12;
      const heightChanged = height !== this.height;
      if (heightChanged) {
        this.height = height;
        this.space.style.height = height + 'px';
      }
      let top = curTop;
      if (viewChanged) {
        this.resizeGuardUntil = Math.max(this.resizeGuardUntil, performance.now() + 450);
        if (!this.follow && !alt && view < prevView) {
          top = Math.max(0, Math.min(Math.max(0, height - view), curTop + (prevView - view)));
          this.scroller.scrollTop = top;
          curTop = top;
        }
      }
      if (this.trimShift) {
        if (!this.follow && !alt) {
          top = Math.max(0, curTop - this.trimShift * lh);
          this.scroller.scrollTop = top;
        }
        this.trimShift = 0;
      }
      if (alt) {
        if (curTop !== 0) this.scroller.scrollTop = 0;
        top = 0;
      } else if (this.follow && !this.touching) {
        const targetTop = Math.max(0, height - view);
        if (heightChanged || viewChanged || Math.abs(curTop - targetTop) > 1) {
          this.scroller.scrollTop = height;
          this.lastScrollTop = targetTop;
        }
        top = targetTop;
      } else {
        top = curTop;
      }
      const over = Math.ceil(view / lh / 2) + 4;
      const first = Math.max(0, Math.floor(top / lh) - over);
      const last = Math.min(total, Math.ceil((top + view) / lh) + over);
      const cursor = this.cursorHidden() ? -1 : alt ? buf.cursorY : buf.baseY + buf.cursorY;
      const offset = alt ? this.screenTop(buf) : 0;
      if (!alt && this.lastBase !== undefined && buf.baseY < this.lastBase) {
        this.gen++;
      }
      const fixed = alt ? 0 : Math.min(buf.baseY, this.lastBase ?? buf.baseY);
      this.lastBase = alt ? 0 : buf.baseY;
      const cols = this.term.cols;

      const keep = new Map();
      for (let y = first; y < last; y++) {
        let r = this.rows.get(y);
        if (!r) {
          r = this.pool.pop() || this.makeRow();
          r.html = null;
          r.gen = -1;
          r.snapValid = false;
          r.top = -1;
          if (!r.el.parentNode) this.rowsEl.append(r.el);
        }
        const topPx = y * lh;
        if (r.top !== topPx) {
          r.el.style.top = topPx + 'px';
          r.top = topPx;
        }
        const curX = y === cursor ? buf.cursorX : -1;
        const hitKey = this.hit?.y === y ? (this.hit.s + ':' + this.hit.e) : '';
        const needsCheck = r.gen !== this.gen || y >= fixed || curX !== r.curX || hitKey !== r.hitKey;
        if (needsCheck) {
          const line = buf.getLine(y + offset);
          const raw = line?._line;
          const skip = r.gen === this.gen && r.curX === curX && r.hitKey === hitKey && !r.hasHttp && this.sameLineData(raw, r, cols);
          if (!skip) {
            this.snapshotLineData(raw, r, cols);
            const html = this.line(buf, y, offset, curX, line, r);
            if (html !== r.html) { r.el.innerHTML = html; r.html = html; }
            r.curX = curX;
            r.hitKey = hitKey;
            r.gen = this.gen;
          }
        }
        keep.set(y, r);
      }
      for (const [y, r] of this.rows) {
        if (!keep.has(y)) { r.el.remove(); this.pool.push(r); }
      }
      this.rows = keep;
      if (this.compText) this.positionComposition();
      this.updateRail(height, view, top);
      this.opts.onState?.({
        follow: this.follow,
        alt,
        mouse,
        wheelUp: this.wheelUp,
        behind: alt ? 0 : Math.max(0, Math.round((height - top - view) / lh))
      });
    }

    makeRow() {
      const el = document.createElement('div');
      el.className = 'drow';
      return { el, html: null, gen: -1, top: -1, curX: -1, hitKey: '', hasHttp: false, snap: null, snapLen: 0, snapValid: false };
    }

    sameLineData(raw, r, cols) {
      if (!r.snapValid || !raw || !raw._data) return false;
      const data = raw._data;
      const n = Math.min(cols * 3, data.length);
      if (n !== r.snapLen || !r.snap) return false;
      const snap = r.snap;
      for (let i = 0; i < n; i += 3) {
        const c = data[i], f = data[i + 1], b = data[i + 2];
        if (c !== snap[i] || f !== snap[i + 1] || b !== snap[i + 2] || (c & 2097152) || (b & 268435456)) {
          return false;
        }
      }
      return true;
    }

    snapshotLineData(raw, r, cols) {
      if (!raw || !raw._data) { r.snapValid = false; return; }
      const data = raw._data;
      const n = Math.min(cols * 3, data.length);
      if (!r.snap || r.snap.length < n) r.snap = new Uint32Array(n);
      const snap = r.snap;
      let complex = false;
      for (let i = 0; i < n; i += 3) {
        const c = data[i], f = data[i + 1], b = data[i + 2];
        snap[i] = c;
        snap[i + 1] = f;
        snap[i + 2] = b;
        if ((c & 2097152) || (b & 268435456)) complex = true;
      }
      r.snapLen = n;
      r.snapValid = !complex;
    }

    lineHasColon(raw, end) {
      if (!raw || !raw._data) return true;
      const data = raw._data;
      const limit = Math.min(end * 3, data.length);
      for (let i = 0; i < limit; i += 3) {
        const c = data[i];
        if ((c & 2097151) === 58 || (c & 2097152)) return true;
      }
      return false;
    }

    line(buf, y, offset, cursorX, lineArg, rowRec) {
      const by = y + offset;
      const line = lineArg || buf.getLine(by);
      if (!line) { if (rowRec) rowRec.hasHttp = false; return ''; }
      const cols = this.term.cols;
      const cell = this.cell || (this.cell = buf.getNullCell());
      let end = cols;
      while (end > 0) {
        line.getCell(end - 1, cell);
        if (end - 1 === cursorX || (cell.getChars() && cell.getChars() !== ' ') || !cell.isBgDefault() || cell.isInverse() || cell.getWidth() === 0) break;
        end--;
      }
      const raw = line._line;
      const maybeUrl = this.lineHasColon(raw, end) || line.isWrapped || !!buf.getLine(by + 1)?.isWrapped;
      const marks = maybeUrl ? this.links(buf, by, line) : [];
      if (rowRec) rowRec.hasHttp = marks.length > 0;
      if (this.hit?.y === y) marks.push({ s: this.hit.s, e: this.hit.e, hit: true });
      const rawData = raw?._data;
      let out = '', run = '', key = null, si = 0;
      let prevFg = -1, prevBg = -1, prevMark = null, prevCur = false;
      const flush = () => { if (run) { out += key.open + run + key.close; run = ''; } };
      for (let x = 0; x < end;) {
        line.getCell(x, cell);
        const w = cell.getWidth() || 1;
        const ch = cell.getChars() || ' ';
        const len = ch.length;
        const mark = marks.length ? marks.find(m => si < m.e && si + len > m.s) : null;
        const isCur = x === cursorX;
        const idx3 = 3 * x;
        const sameFast = rawData && key && !isCur && !prevCur && mark === prevMark &&
          rawData[idx3 + 1] === prevFg && rawData[idx3 + 2] === prevBg && !(rawData[idx3 + 2] & 268435456);
        if (!sameFast) {
          const k = this.attrs(cell, mark, isCur);
          if (!key || k.id !== key.id) { flush(); key = k; }
          if (rawData) {
            prevFg = rawData[idx3 + 1];
            prevBg = rawData[idx3 + 2];
          }
          prevMark = mark;
          prevCur = isCur;
        }
        const cp = ch.codePointAt(0);
        run += (w === 1 && ch.length === 1 && cp >= 32 && cp < 127)
          ? (HTML[ch] || ch)
          : (w === 1 && ch.length === 1 && cp < 0x2500)
            ? esc(ch)
            : `<i class="g${w}">${esc(ch)}</i>`;
        if (isCur) { flush(); key = null; prevCur = false; }
        si += len;
        x += w;
      }
      flush();
      return out;
    }

    links(buf, y, line) {
      let a = y, b = y;
      while (a > 0 && a > y - 20 && buf.getLine(a)?.isWrapped) a--;
      while (b < y + 20 && buf.getLine(b + 1)?.isWrapped) b++;
      let joined = '', offset = 0;
      for (let i = a; i <= b; i++) {
        const t = (i === y ? line : buf.getLine(i)).translateToString(i !== b);
        if (i === y) offset = joined.length;
        joined += t;
      }
      const marks = [];
      if (!joined.includes('http')) return marks;
      URLS.lastIndex = 0;
      let m;
      while ((m = URLS.exec(joined))) {
        const s = m.index - offset, e = s + m[0].length;
        if (e > 0 && s < joined.length) marks.push({ s, e, url: m[0] });
      }
      return marks;
    }

    attrs(cell, mark, isCursor) {
      let fg = null, bg = null;
      if (cell.isFgRGB()) fg = hex(cell.getFgColor());
      else if (cell.isFgPalette()) {
        let c = cell.getFgColor();
        if (c < 8 && cell.isBold()) c += 8;
        fg = PALETTE[c];
      }
      if (cell.isBgRGB()) bg = hex(cell.getBgColor());
      else if (cell.isBgPalette()) bg = PALETTE[cell.getBgColor()];
      if (cell.isInverse()) { const f = fg; fg = bg || BG; bg = f || FG; }
      const cls = [];
      if (cell.isBold()) cls.push('b');
      if (cell.isItalic()) cls.push('it');
      if (cell.isDim()) cls.push('dm');
      const u = cell.isUnderline(), s = cell.isStrikethrough();
      if (u && s) cls.push('us');
      else if (u) cls.push('ul');
      else if (s) cls.push('st');
      if (cell.isInvisible()) fg = 'transparent';
      if (mark?.hit) cls.push('dhit');
      if (mark?.url) cls.push('dlink');
      if (isCursor) cls.push('dcur');
      const id = (fg || '') + '|' + (bg || '') + '|' + cls.join(' ') + '|' + (mark?.url || '');
      if (!fg && !bg && !cls.length) return { id, open: '', close: '' };
      const style = (fg ? 'color:' + fg + ';' : '') + (bg ? 'background:' + bg + ';box-shadow:0 .5px 0 ' + bg + ';' : '');
      return {
        id,
        open: `<span${cls.length ? ` class="${cls.join(' ')}"` : ''}${style ? ` style="${style}"` : ''}${mark?.url ? ` data-url="${esc(mark.url)}"` : ''}>`,
        close: '</span>'
      };
    }

    onScroll() {
      const view = this.scroller.clientHeight;
      const cur = this.scroller.scrollTop;
      const prevTop = this.lastScrollTop;
      this.lastScrollTop = cur;
      if (!this.alt && view > 0) {
        if (this.lastClientH > 0 && view !== this.lastClientH) {
          const prev = this.lastClientH;
          this.lastClientH = view;
          this.resizeGuardUntil = performance.now() + 450;
          if (this.follow) {
            this.scroller.scrollTop = this.scroller.scrollHeight;
            this.lastScrollTop = this.scroller.scrollTop;
          } else if (view < prev) {
            this.scroller.scrollTop = Math.max(0, cur + (prev - view));
            this.lastScrollTop = this.scroller.scrollTop;
          }
        } else if (!this.touching && performance.now() < this.resizeGuardUntil) {
          if (this.follow) {
            const gap = this.scroller.scrollHeight - cur - view;
            if (gap > 2) {
              this.scroller.scrollTop = this.scroller.scrollHeight;
              this.lastScrollTop = this.scroller.scrollTop;
            }
          }
        } else {
          const gap = this.scroller.scrollHeight - cur - view;
          if (cur < prevTop && gap > 2) {
            // User scrolled upward — immediately detach from bottom, even on very slow drags
            this.follow = false;
          } else if (!this.touching && gap <= 4) {
            this.follow = true;
          } else if (gap > this.lh * 1.2) {
            this.follow = false;
          }
        }
      }
      this.root.classList.add('scrolling');
      clearTimeout(this.scrollTimer);
      this.scrollTimer = setTimeout(() => this.root.classList.remove('scrolling'), 900);
      this.schedule();
    }

    updateRail(shArg, chArg, topArg) {
      const sh = shArg ?? this.scroller.scrollHeight;
      const ch = chArg ?? this.scroller.clientHeight;
      const show = !this.alt && sh > ch * 1.5;
      if (this.rail.hidden === show) this.rail.hidden = !show;
      if (!show) return;
      const th = Math.max(36, (ch * ch) / sh);
      const scrollTop = topArg ?? this.scroller.scrollTop;
      const top = Math.round((scrollTop / Math.max(1, sh - ch)) * (ch - th));
      const thKey = Math.round(th);
      if (this.lastThumbH !== thKey) {
        this.lastThumbH = thKey;
        this.thumb.style.height = th + 'px';
      }
      if (this.lastThumbY !== top) {
        this.lastThumbY = top;
        this.thumb.style.transform = `translateY(${top}px)`;
      }
    }

    railDrag(e) {
      e.preventDefault();
      this.resizeGuardUntil = 0;
      this.rail.setPointerCapture(e.pointerId);
      this.rail.classList.add('drag');
      const rect = this.rail.getBoundingClientRect(), th = this.thumb.getBoundingClientRect().height;
      const move = ev => {
        const ratio = Math.max(0, Math.min(1, (ev.clientY - rect.top - th / 2) / Math.max(1, rect.height - th)));
        this.scroller.scrollTop = ratio * (this.scroller.scrollHeight - this.scroller.clientHeight);
      };
      move(e);
      const up = () => {
        this.rail.classList.remove('drag');
        this.rail.removeEventListener('pointermove', move);
        this.rail.removeEventListener('pointerup', up);
        this.rail.removeEventListener('pointercancel', up);
      };
      this.rail.addEventListener('pointermove', move);
      this.rail.addEventListener('pointerup', up);
      this.rail.addEventListener('pointercancel', up);
    }

    jumpLive() {
      if (this.alt) {
        if (this.opts.agent?.() === 'claude') this.opts.send?.('\x1b[1;5F');
        else if (this.wheelUp > 0) this.queueWheel(this.wheelUp);
        this.wheelUp = 0;
        this.schedule();
        return;
      }
      this.follow = true;
      this.touching = false;
      this.scroller.scrollTop = this.scroller.scrollHeight;
      this.lastScrollTop = this.scroller.scrollTop;
      this.schedule();
    }

    touchStart(e) {
      this.touching = true;
      this.resizeGuardUntil = 0;
      this.lastScrollTop = this.scroller.scrollTop;
      this.stopMomentum();
      if (e.touches.length === 2) {
        this.touch = null;
        const a = e.touches[0], b = e.touches[1];
        this.pinch = { dist: Math.max(10, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)), size: this.fontSize, changed: false };
        return;
      }
      this.pinch = null;
      if (!this.mouseScroll() || e.touches.length !== 1) return;
      const t = e.touches[0];
      this.touch = { x: t.clientX, y: t.clientY, lastY: t.clientY, t0: performance.now(), last: performance.now(), moved: false, hold: false, v: 0 };
      this.acc = 0;
      this.pointer = t;
    }

    touchMove(e) {
      if (this.pinch && e.touches.length === 2) {
        e.preventDefault();
        const a = e.touches[0], b = e.touches[1];
        const dist = Math.max(10, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
        const next = Math.max(8, Math.min(24, Math.round((this.pinch.size * (dist / this.pinch.dist)) * 2) / 2));
        if (next !== this.fontSize) {
          this.fontSize = next;
          this.pinch.changed = true;
          localStorage.setItem('deck-dfont', this.fontSize);
          this.gen++;
          this.showBadge(window.DeckI18n ? DeckI18n.t('deckterm_font_badge', { size: this.fontSize.toFixed(1) }) : `FONT · ${this.fontSize.toFixed(1)} PX`);
          this.opts.onLayout?.();
        }
        return;
      }
      const t = this.touch;
      if (!t || !this.mouseScroll() || e.touches.length !== 1) return;
      const p = e.touches[0], now = performance.now();
      if (!t.moved) {
        if (Math.abs(p.clientY - t.y) < 7) return;
        t.moved = true;
        t.hold = now - t.t0 > 450;
      }
      if (t.hold) return;
      e.preventDefault();
      const dy = t.lastY - p.clientY, dt = Math.max(1, now - t.last);
      t.v = 0.7 * (dy / dt) + 0.3 * t.v;
      t.lastY = p.clientY;
      t.last = now;
      this.pointer = p;
      this.scrollPixels(dy);
    }

    touchEnd(e) {
      if (this.pinch && (e?.touches?.length || 0) < 2) {
        const changed = this.pinch.changed;
        this.pinch = null;
        if (changed) this.opts.onLayout?.();
      }
      this.touching = (e?.touches?.length || 0) > 0;
      if (!this.touching && !this.alt) {
        const gap = this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight;
        if (gap <= 4) this.follow = true;
      }
      if (!this.touching && !this.paused) this.opts.onIdleReady?.();
      const t = this.touch;
      this.touch = null;
      if (t?.moved && !t.hold && performance.now() - t.last < 80 && Math.abs(t.v) > 0.25) this.momentum(t.v);
    }

    momentum(v) {
      let last = performance.now();
      const step = now => {
        const dt = Math.min(40, now - last);
        last = now;
        this.scrollPixels(v * dt);
        v *= Math.pow(0.94, dt / 16);
        if (Math.abs(v) > 0.04 && this.mouseScroll()) this.fling = requestAnimationFrame(step);
        else this.fling = 0;
      };
      this.fling = requestAnimationFrame(step);
    }

    stopMomentum() { if (this.fling) cancelAnimationFrame(this.fling); this.fling = 0; }

    onWheel(e) {
      this.resizeGuardUntil = 0;
      if (!this.mouseScroll()) return;
      e.preventDefault();
      this.pointer = e;
      this.scrollPixels(e.deltaMode === 1 ? e.deltaY * this.lh : e.deltaMode === 2 ? e.deltaY * this.scroller.clientHeight : e.deltaY);
    }

    scrollPixels(dy) {
      this.acc = (this.acc || 0) + dy;
      const n = Math.trunc(this.acc / this.lh);
      if (n) { this.acc -= n * this.lh; this.queueWheel(n); }
    }

    queueWheel(n) {
      this.pendingWheel = Math.max(-40, Math.min(40, this.pendingWheel + n));
      if (this.wheelTimer) return;
      this.wheelTimer = setTimeout(() => {
        this.wheelTimer = 0;
        const n = this.pendingWheel;
        if (!n) return;
        const send = Math.max(-10, Math.min(10, n));
        this.pendingWheel = n - send;
        const { col, row } = this.cellAt(this.pointer);
        let data = '';
        for (let i = 0; i < Math.abs(send); i++) data += this.mouse(send < 0 ? 64 : 65, col, row, true);
        this.wheelUp = Math.max(0, this.wheelUp - send);
        this.badge.classList.add('fade');
        this.opts.send?.(data);
        this.schedule();
        if (this.pendingWheel) this.queueWheel(0);
      }, 70);
    }

    mouse(button, col, row, press) {
      let enc = 'SGR';
      try { enc = this.term._core.coreMouseService.activeEncoding || 'SGR'; } catch {}
      if (this.pane) enc = this.pane.sgr ? 'SGR' : 'DEFAULT';
      if (enc === 'DEFAULT') return '\x1b[M' + String.fromCharCode(32 + (press ? button : 3), 32 + Math.min(col, 223), 32 + Math.min(row, 223));
      if (enc === 'SGR_PIXELS') { col = Math.round((col - 0.5) * this.cw); row = Math.round((row - 0.5) * this.lh); }
      return `\x1b[<${button};${col};${row}${press ? 'M' : 'm'}`;
    }

    cellAt(p) {
      const rect = this.rowsEl.getBoundingClientRect();
      if (!p) return { col: Math.ceil(this.term.cols / 2), row: Math.ceil(this.term.rows / 2) };
      const col = Math.max(1, Math.min(this.term.cols, Math.floor((p.clientX - rect.left) / this.cw) + 1));
      const row = Math.max(1, Math.min(this.term.rows, Math.floor((p.clientY - rect.top) / this.lh) + 1 - (this.alt ? 0 : this.term.buffer.active.baseY)));
      return { col, row };
    }

    onClick(e) {
      const link = e.target.closest?.('[data-url]');
      if (link) { e.preventDefault(); this.opts.openURL?.(link.dataset.url); return; }
      if (!getSelection().isCollapsed) return;
      if (this.mouseScroll()) {
        const { col, row } = this.cellAt(e);
        this.opts.send?.(this.mouse(0, col, row, true) + (this.mouseMode() === 'x10' ? '' : this.mouse(0, col, row, false)));
      }
      this.opts.onTap?.();
    }

    onSelection() {
      const sel = getSelection();
      const inside = sel && !sel.isCollapsed && this.root.contains(sel.anchorNode);
      if (inside && !this.paused) {
        this.paused = true;
        this.showBadge(window.DeckI18n ? DeckI18n.t('deckterm_selection_paused') : 'SELECTION · LIVE PAUSED', true);
      }
      else if (!inside && this.paused) { this.paused = false; this.showBadge(); this.refresh(true); this.opts.onIdleReady?.(); }
    }

    showBadge(text, sticky) {
      if (!text) {
        if (this.alt) {
          text = this.mouseScroll()
            ? (window.DeckI18n ? DeckI18n.t('deckterm_alt_mouse') : 'FULLSCREEN · SWIPE SCROLLS AGENT')
            : (window.DeckI18n ? DeckI18n.t('deckterm_alt_keys') : 'FULLSCREEN · PG↑/↓ IN KEY DECK');
        } else { this.badge.hidden = true; return; }
      }
      this.badge.textContent = text;
      this.badge.hidden = false;
      this.badge.classList.remove('fade');
      clearTimeout(this.badgeTimer);
      if (!sticky) this.badgeTimer = setTimeout(() => this.badge.classList.add('fade'), 4500);
    }

    find(query, { caseSensitive = false, previous = false } = {}) {
      if (!query) return false;
      const buf = this.term.buffer.active;
      const n = this.alt ? this.term.rows : buf.length;
      const offset = this.alt ? this.screenTop(buf) : 0;
      const norm = s => (caseSensitive ? s : s.toLowerCase());
      const q = norm(query);
      let y, from;
      if (this.hit && this.hit.y < n) {
        y = this.hit.y;
        from = previous ? this.hit.s - 1 : this.hit.s + 1;
      } else {
        y = previous ? n - 1 : this.alt ? 0 : Math.min(n - 1, Math.floor(this.scroller.scrollTop / this.lh));
        from = previous ? Infinity : 0;
      }
      for (let i = 0; i <= n; i++) {
        const text = norm(buf.getLine(y + offset)?.translateToString(true) || '');
        const at = previous ? (from < 0 ? -1 : text.lastIndexOf(q, from)) : text.indexOf(q, from);
        if (at < 0) {
          y = previous ? (y - 1 + n) % n : (y + 1) % n;
          from = previous ? Infinity : 0;
          continue;
        }
        this.hit = { y, s: at, e: at + q.length };
        this.gen++;
        if (!this.alt) {
          this.follow = false;
          this.scroller.scrollTop = Math.max(0, y * this.lh - this.scroller.clientHeight / 3);
        }
        this.refresh();
        return true;
      }
      this.hit = null;
      this.refresh(true);
      return false;
    }

    clearFind() { if (this.hit) { this.hit = null; this.refresh(true); } }
  }

  window.DeckTerm = DeckTerm;
})();
