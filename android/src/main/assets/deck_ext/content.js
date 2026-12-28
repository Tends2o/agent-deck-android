(() => {
  'use strict';
  if (window !== window.top) return;

  const ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox',
    'checkbox', 'radio', 'tab', 'menuitem', 'switch', 'option'
  ]);
  const refs = new Map();
  let port = null;
  let pageUnloading = false;
  let reconnectTimer = null;
  let reconnectDelay = 200;

  const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
  const cut = (s, n = 120) => {
    const t = norm(s);
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
  };

  function isVisible(el, rect) {
    if (!rect || rect.width < 4 || rect.height < 4) return false;
    const win = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window;
    const st = win.getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
    return true;
  }

  function isInteractive(el, st) {
    const tag = el.tagName;
    if (tag === 'INPUT') return (el.getAttribute('type') || 'text').toLowerCase() !== 'hidden';
    if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true;
    if (tag === 'A') return el.hasAttribute('href') || !!el.getAttribute('role');
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (ROLES.has(role)) return true;
    const ce = el.getAttribute('contenteditable');
    if (ce === '' || ce === 'true') return true;
    if (el.hasAttribute('onclick')) return true;
    if (st && st.cursor === 'pointer' && el.children.length <= 3) {
      const txtLen = norm(el.innerText || '').length;
      if (txtLen > 0 && txtLen <= 80) return true;
    }
    return false;
  }

  function labelFor(el) {
    const doc = el.ownerDocument || document;
    let lbl = el.getAttribute('aria-label') || '';
    if (!lbl && el.id) {
      try {
        const forEl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (forEl) lbl = forEl.innerText || forEl.textContent || '';
      } catch {}
    }
    if (!lbl && el.closest) {
      const wrap = el.closest('label');
      if (wrap) lbl = wrap.innerText || wrap.textContent || '';
    }
    return cut(lbl || el.getAttribute('title') || el.getAttribute('alt') || '', 100);
  }

  function findTarget(target) {
    if (/^e\d+$/.test(target)) {
      const entry = refs.get(target);
      if (!entry) return { error: 'Element-Ref "' + target + '" nicht gefunden. Bitte zuerst snapshot ausführen.' };
      if (!entry.el || !entry.el.isConnected) return { error: 'Element-Ref "' + target + '" ist nicht mehr im DOM. Bitte snapshot wiederholen.' };
      return entry;
    }
    function findShadow(root, sel) {
      try {
        const d = root.querySelector(sel);
        if (d) return { el: d, offX: 0, offY: 0 };
      } catch (e) {
        return { error: 'Ungültiger CSS-Selektor: ' + e.message };
      }
      const stack = [root.body || root.documentElement].filter(Boolean);
      while (stack.length) {
        const node = stack.pop();
        if (node.shadowRoot) {
          try {
            const hit = node.shadowRoot.querySelector(sel);
            if (hit) return { el: hit, offX: 0, offY: 0 };
          } catch {}
          for (let i = node.shadowRoot.children.length - 1; i >= 0; i--) {
            stack.push(node.shadowRoot.children[i]);
          }
        }
        for (let i = node.children.length - 1; i >= 0; i--) {
          stack.push(node.children[i]);
        }
      }
      return null;
    }
    const found = findShadow(document, target);
    if (!found) return { error: 'Element nicht gefunden: ' + target };
    return found;
  }

  function opSnapshot(msg) {
    const maxEl = msg.maxElements || 80;
    const maxTxt = msg.maxText || 2500;
    const includeAll = !!msg.includeAll;
    refs.clear();

    const candidates = [];
    const seen = new Set();

    function walk(root, offX, offY) {
      if (!root) return;
      const doc = root.ownerDocument || (root.nodeType === 9 ? root : document);
      const win = doc.defaultView || window;
      const stack = [root];
      while (stack.length && candidates.length < 450) {
        const node = stack.pop();
        if (!node || node.nodeType !== 1) continue;
        if (node.tagName === 'SCRIPT' || node.tagName === 'STYLE' || node.tagName === 'NOSCRIPT' || node.tagName === 'SVG') continue;
        if (!seen.has(node)) {
          seen.add(node);
          const rect = node.getBoundingClientRect();
          const st = win.getComputedStyle(node);
          if (st && st.display !== 'none' && st.visibility !== 'hidden') {
            if (isInteractive(node, st) && isVisible(node, rect)) {
              const absRect = {
                x: Math.round(rect.left + offX),
                y: Math.round(rect.top + offY),
                w: Math.round(rect.width),
                h: Math.round(rect.height)
              };
              const inView = absRect.y + absRect.h > 0 && absRect.x + absRect.w > 0
                && absRect.y < window.innerHeight && absRect.x < window.innerWidth;
              candidates.push({ el: node, rect: absRect, inView, offX, offY });
            }
            if (node.shadowRoot) {
              const ch = node.shadowRoot.children;
              for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i]);
            }
            if (node.tagName === 'IFRAME') {
              try {
                const sd = node.contentDocument;
                if (sd && sd.body) walk(sd.body, offX + rect.left, offY + rect.top);
              } catch {}
            }
          }
        }
        const children = node.children;
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      }
    }

    if (document.body) walk(document.body, 0, 0);

    const prioritized = [
      ...candidates.filter(c => c.inView),
      ...(includeAll
        ? candidates.filter(c => !c.inView)
        : candidates.filter(c => !c.inView).slice(0, maxEl))
    ].slice(0, maxEl);

    const elements = prioritized.map((item, idx) => {
      const ref = 'e' + (idx + 1);
      const el = item.el;
      refs.set(ref, { el, offX: item.offX, offY: item.offY });
      const tag = el.tagName.toLowerCase();
      const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
      let value = '';
      if (tag === 'input' || tag === 'textarea') {
        value = type === 'password' ? (el.value ? '***' : '') : cut(el.value, 80);
      } else if (tag === 'select') {
        const opt = el.options && el.options[el.selectedIndex];
        value = cut(opt ? (opt.textContent || opt.value) : el.value, 80);
      }
      const text = cut(
        el.innerText || el.textContent || (tag === 'input' && (type === 'submit' || type === 'button') ? el.value : ''),
        100
      );
      const obj = {
        ref,
        tag,
        role: (el.getAttribute('role') || '').toLowerCase(),
        type,
        text,
        label: labelFor(el),
        placeholder: cut(el.getAttribute('placeholder') || '', 60),
        value,
        disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
        href: tag === 'a' ? cut(el.getAttribute('href') || '', 120) : '',
        inView: item.inView,
        rect: item.rect
      };
      if (type === 'checkbox' || type === 'radio') obj.checked = !!el.checked;
      return obj;
    });

    const rawText = (document.body ? document.body.innerText : '') || '';
    const cleanedText = rawText.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    const text = cleanedText.length > maxTxt ? cleanedText.slice(0, maxTxt - 1) + '…' : cleanedText;
    const iframeSrcs = Array.from(document.querySelectorAll('iframe')).map(f => f.src || '').join(' ');
    const hintHaystack = location.href + ' ' + document.title + ' ' + iframeSrcs + ' ' + cleanedText.slice(0, 6000);
    const captchaHint = /recaptcha|hcaptcha|turnstile|challenges\.cloudflare|captcha|verify you are human|bist du ein mensch|bot-?pr[üu]fung|zugriff verweigert/i.test(hintHaystack);

    return {
      url: location.href,
      title: document.title || '',
      scroll: {
        x: Math.round(window.scrollX),
        y: Math.round(window.scrollY),
        width: Math.round((document.documentElement && document.documentElement.scrollWidth) || 0),
        height: Math.round((document.documentElement && document.documentElement.scrollHeight) || 0),
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight
      },
      captchaHint,
      totalFound: candidates.length,
      elements,
      text
    };
  }

  function opInspectTarget(msg) {
    const entry = findTarget(msg.target || '');
    if (entry.error) return { ok: false, reason: entry.error };
    const el = entry.el;
    if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = el.getBoundingClientRect();
    const x = Math.round(rect.left + entry.offX + rect.width / 2);
    const y = Math.round(rect.top + entry.offY + rect.height / 2);
    const owner = el.closest ? (el.closest('button, a, [role="button"], input[type="submit"]') || el) : el;
    const labelText = [
      el.innerText, el.textContent, el.value,
      el.getAttribute && el.getAttribute('aria-label'),
      el.getAttribute && el.getAttribute('title'),
      owner !== el ? (owner.innerText || (owner.getAttribute && owner.getAttribute('aria-label')) || '') : ''
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    return {
      ok: true,
      tag: el.tagName.toLowerCase(),
      disabled: !!el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true'),
      x,
      y,
      innerWidth: window.innerWidth || 0,
      innerHeight: window.innerHeight || 0,
      labelText
    };
  }

  function opInspectPoint(msg) {
    const el = document.elementFromPoint(msg.x || 0, msg.y || 0);
    const iw = window.innerWidth || 0;
    const ih = window.innerHeight || 0;
    if (!el) return { labelText: '', innerWidth: iw, innerHeight: ih };
    const owner = el.closest ? (el.closest('button, a, [role="button"], input[type="submit"]') || el) : el;
    const labelText = [
      owner.innerText, owner.textContent, owner.value,
      owner.getAttribute && owner.getAttribute('aria-label'),
      owner.getAttribute && owner.getAttribute('title')
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    return { labelText, innerWidth: iw, innerHeight: ih };
  }

  function opDomClick(msg) {
    const target = msg.target || '';
    const x = msg.x || 0;
    const y = msg.y || 0;
    const dbl = !!msg.dbl;
    let el = null;
    if (target) {
      const entry = findTarget(target);
      if (entry.error) return { ok: false, reason: entry.error };
      el = entry.el;
    } else {
      el = document.elementFromPoint(x, y);
      if (!el) return { ok: false, reason: 'Kein Element an Punkt ' + x + ',' + y };
    }
    if (el.focus) el.focus();
    for (let i = 0; i < (dbl ? 2 : 1); i++) {
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      if (typeof el.click === 'function') el.click();
      else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    }
    if (dbl) el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    return { ok: true };
  }

  function opInspectFormSubmit(msg) {
    let el = document.activeElement;
    if (msg.target) {
      const e = findTarget(msg.target);
      if (e && !e.error) el = e.el;
    }
    const form = el && el.closest ? el.closest('form') : null;
    if (!form) return { submitLabel: '' };
    const btn = form.querySelector('button[type="submit"], button:not([type]), input[type="submit"]');
    const txt = btn
      ? [btn.innerText, btn.textContent, btn.value, btn.getAttribute('aria-label')].filter(Boolean).join(' ')
      : '';
    return { submitLabel: txt.replace(/\s+/g, ' ').trim() };
  }

  function opType(msg) {
    const target = msg.target || '';
    const text = String(msg.text || '');
    const clear = !!msg.clear;
    const submit = !!msg.submit;
    let el = document.activeElement;
    if (target) {
      const entry = findTarget(target);
      if (entry.error) return { ok: false, reason: entry.error };
      el = entry.el;
    }
    if (!el) return { ok: false, reason: 'Kein aktives Eingabefeld.' };
    if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    if (el.focus) el.focus();
    if (el.isContentEditable) {
      if (clear) el.textContent = '';
      el.textContent = (el.textContent || '') + text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      const nextVal = clear ? text : ((el.value || '') + text);
      let setOk = false;
      try {
        const pageWin = window.wrappedJSObject || window;
        const rawEl = el.wrappedJSObject || el;
        const proto = el.tagName === 'TEXTAREA'
          ? (pageWin.HTMLTextAreaElement && pageWin.HTMLTextAreaElement.prototype)
          : (el.tagName === 'INPUT' ? (pageWin.HTMLInputElement && pageWin.HTMLInputElement.prototype) : null);
        const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) {
          desc.set.call(rawEl, nextVal);
          setOk = true;
        }
      } catch {}
      if (!setOk) el.value = nextVal;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (submit) {
      const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      const kdOk = el.dispatchEvent(new KeyboardEvent('keydown', opts));
      el.dispatchEvent(new KeyboardEvent('keypress', opts));
      el.dispatchEvent(new KeyboardEvent('keyup', opts));
      const form = el.closest ? el.closest('form') : null;
      if (kdOk && form) {
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else form.submit();
      }
    }
    return { ok: true };
  }

  function opSelect(msg) {
    const target = msg.target || '';
    const wanted = String(msg.value || '');
    const entry = findTarget(target);
    if (entry.error) return { ok: false, reason: entry.error };
    const el = entry.el;
    if (!el || !el.isConnected) return { ok: false, reason: 'Select-Element nicht gefunden: ' + target };
    if (el.tagName !== 'SELECT') return { ok: false, reason: 'Element ist kein <select>: ' + el.tagName };
    const opts = Array.from(el.options || []);
    const low = wanted.trim().toLowerCase();
    const match = opts.find(o => o.value === wanted)
      || opts.find(o => o.textContent.trim().toLowerCase() === low)
      || opts.find(o => o.textContent.trim().toLowerCase().includes(low));
    if (!match) return { ok: false, reason: 'Option nicht gefunden: ' + wanted };
    el.value = match.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: match.value, label: match.textContent.trim() };
  }

  function opDomKey(msg) {
    const k = String(msg.key || '');
    const el = document.activeElement || document.body;
    if (!el) return false;
    const opts = { key: k, code: k, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
    return true;
  }

  function opScroll(msg) {
    const dir = String(msg.dir || 'down');
    if (dir === 'top') { window.scrollTo({ top: 0, behavior: 'instant' }); return { ok: true }; }
    if (dir === 'bottom') {
      window.scrollTo({ top: (document.documentElement && document.documentElement.scrollHeight) || 0, behavior: 'instant' });
      return { ok: true };
    }
    const dy = dir === 'down'
      ? Math.round((window.innerHeight || 700) * 0.75)
      : (dir === 'up' ? -Math.round((window.innerHeight || 700) * 0.75) : Number(dir));
    if (!Number.isFinite(dy)) return { ok: false, reason: 'Ungültiger Scrollwert: ' + dir };
    window.scrollBy({ top: dy, behavior: 'instant' });
    return { ok: true };
  }

  function opWaitFor(msg) {
    const q = String(msg.query || '').trim();
    if (!q) return { found: false };
    try {
      if (document.querySelector(q)) return { found: true, matched: 'selector' };
    } catch {}
    const txt = (document.body ? document.body.innerText : '') || '';
    if (txt.toLowerCase().includes(q.toLowerCase())) return { found: true, matched: 'text' };
    return { found: false };
  }

  function opEval(msg) {
    const expr = String(msg.expr || '');
    // Run in content script sandbox (immune to page CSP, full DOM access)
    const fn = new Function('return (' + expr + ')');
    const r = fn();
    if (r === undefined || r === null) return null;
    try {
      return JSON.parse(JSON.stringify(r));
    } catch {
      return String(r);
    }
  }

  function handleRequest(msg) {
    if (!msg || typeof msg !== 'object') return;
    const id = msg.id;
    let reply;
    try {
      let value = null;
      switch (msg.op) {
        case 'readyState': value = document.readyState; break;
        case 'meta': value = { url: location.href, title: document.title || '' }; break;
        case 'snapshot': value = opSnapshot(msg); break;
        case 'inspectTarget': value = opInspectTarget(msg); break;
        case 'inspectPoint': value = opInspectPoint(msg); break;
        case 'domClick': value = opDomClick(msg); break;
        case 'inspectFormSubmit': value = opInspectFormSubmit(msg); break;
        case 'type': value = opType(msg); break;
        case 'select': value = opSelect(msg); break;
        case 'domKey': value = opDomKey(msg); break;
        case 'scroll': value = opScroll(msg); break;
        case 'waitFor': value = opWaitFor(msg); break;
        case 'eval': value = opEval(msg); break;
        default: throw new Error('Unknown bridge op: ' + msg.op);
      }
      reply = { id, ok: true, value };
    } catch (e) {
      reply = { id, ok: false, error: String((e && e.message) || e) };
    }
    try {
      if (port) port.postMessage(reply);
    } catch {}
  }

  function connect() {
    if (pageUnloading || port) return;
    try {
      const p = browser.runtime.connectNative('deckBrowser');
      port = p;
      reconnectDelay = 200;
      p.onMessage.addListener(handleRequest);
      p.onDisconnect.addListener(() => {
        if (port === p) port = null;
        if (!pageUnloading) {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect();
          }, reconnectDelay);
          reconnectDelay = Math.min(3000, Math.round(reconnectDelay * 1.8));
        }
      });
    } catch {
      if (!pageUnloading && !reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, reconnectDelay);
        reconnectDelay = Math.min(3000, Math.round(reconnectDelay * 1.8));
      }
    }
  }

  window.addEventListener('pagehide', () => {
    pageUnloading = true;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  });
  window.addEventListener('pageshow', () => {
    pageUnloading = false;
    if (!port) connect();
  });

  connect();
})();
