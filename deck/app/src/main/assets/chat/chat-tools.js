'use strict';
(function (global) {
  const TOOL_ICONS = {
    shell: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>',
    write: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/>',
    read: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
    search: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    web: '<circle cx="12" cy="12" r="9"/><line x1="3" y1="12" x2="21" y2="12"/><path d="M12 3a13.5 13.5 0 0 1 0 18 13.5 13.5 0 0 1 0-18z"/>',
    agent: '<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
    todo: '<polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
    question: '<circle cx="12" cy="12" r="9"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
    plan: '<polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/>',
    mcp: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
    other: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M9 9h6v6H9z"/>'
  };

  function app() {
    return global.DeckApp || {};
  }

  function esc(v) {
    return app().esc ? app().esc(v) : String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function t(key, vars) {
    return app().t ? app().t(key, vars) : key;
  }

  function toolIconSvg(kind) {
    const body = TOOL_ICONS[kind] || TOOL_ICONS.other;
    return `<svg class="c2-ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  }

  function statusIconSvg(status) {
    if (status === 'pending') {
      return '<svg class="c2-st-ico c2-st-pending" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';
    }
    if (status === 'error') {
      return '<svg class="c2-st-ico c2-st-err" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
    }
    if (status === 'interrupted') {
      return '<svg class="c2-st-ico c2-st-int" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';
    }
    return '<svg class="c2-st-ico c2-st-ok" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
  }

  function formatDuration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1000) return `${Math.max(1, Math.round(n / 100) / 10).toFixed(1)} s`;
    const totalSec = Math.round(n / 1000);
    if (totalSec < 60) return `${totalSec} s`;
    const mins = Math.floor(totalSec / 60);
    const secs = String(totalSec % 60).padStart(2, '0');
    return `${mins}:${secs}`;
  }

  function makeMediaStrip(mediaList, { sessionId, showCaption = true, onOpenImage } = {}) {
    if (!Array.isArray(mediaList) || !mediaList.length) return null;
    if (global.DeckChat?.media?.buildMediaGrid) {
      return global.DeckChat.media.buildMediaGrid(mediaList, {
        sessionId,
        showCaption,
        onOpen: onOpenImage ? (m, src) => onOpenImage(m, src) : null
      });
    }
    const wrap = document.createElement('div');
    wrap.className = 'c2-media-grid' + (mediaList.length > 1 ? ' multi' : '');

    for (const m of mediaList) {
      if (!m?.blob) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'c2-media-btn';
      const img = document.createElement('img');
      img.alt = m.path ? m.path.split('/').pop() : 'Bild';
      img.loading = 'lazy';
      if (m.w && m.h) {
        img.style.aspectRatio = `${m.w} / ${m.h}`;
      }
      btn.appendChild(img);

      if (m.stale) {
        const badge = document.createElement('span');
        badge.className = 'c2-media-stale';
        badge.textContent = t('chat2_image_stale');
        btn.appendChild(badge);
      }

      if (m.path) {
        const cap = document.createElement('span');
        cap.className = 'c2-media-cap';
        cap.textContent = m.path.split('/').pop();
        btn.appendChild(cap);
      }

      if (app().fetchChatBlob) {
        app().fetchChatBlob(sessionId, m.blob).then(url => {
          img.src = url;
        }).catch(() => {});
      }

      btn.onclick = () => onOpenImage?.(m, img.src);
      wrap.appendChild(btn);
    }
    return wrap.childElementCount ? wrap : null;
  }

  function buildNumberedLines(text, startLine = 1, meta = null) {
    const pre = document.createElement('pre');
    pre.className = 'c2-numbered-code';
    const lines = String(text ?? '').split('\n');
    const frag = document.createDocumentFragment();
    for (let idx = 0; idx < lines.length; idx++) {
      const row = document.createElement('div');
      row.className = 'c2-nc-row';
      const lnNum = startLine + idx;
      const ln = document.createElement('button');
      ln.type = 'button';
      ln.className = 'c2-nc-ln';
      ln.textContent = String(lnNum);
      ln.dataset.annotLn = String(lnNum);
      ln.dataset.annotSrc = meta?.source || 'code';
      if (meta?.file) ln.dataset.annotFile = meta.file;
      if (meta?.itemId) ln.dataset.annotItem = meta.itemId;
      ln.dataset.annotSnippet = lines[idx] || '';
      ln.title = t('annot_line_title', { n: lnNum });
      const code = document.createElement('span');
      code.className = 'c2-nc-txt';
      code.textContent = lines[idx] || ' ';
      row.append(ln, code);
      frag.appendChild(row);
    }
    pre.appendChild(frag);
    return pre;
  }

  function buildDiffTable(diffHunks, meta = null) {
    const wrap = document.createElement('div');
    wrap.className = 'c2-diff-wrap';
    const table = document.createElement('table');
    table.className = 'c2-diff';
    const tbody = document.createElement('tbody');

    for (let hi = 0; hi < diffHunks.length; hi++) {
      const h = diffHunks[hi];
      if (!h) continue;
      let oldLn = Number(h.oldStart) || 1;
      let newLn = Number(h.newStart) || 1;

      const hunkRow = document.createElement('tr');
      hunkRow.className = 'c2-diff-hunk';
      const hunkTd = document.createElement('td');
      hunkTd.colSpan = 3;
      hunkTd.textContent = `@@ -${h.oldStart || 1},${h.oldLines ?? 0} +${h.newStart || 1},${h.newLines ?? 0} @@`;
      hunkRow.appendChild(hunkTd);
      tbody.appendChild(hunkRow);

      for (const line of h.lines || []) {
        if (typeof line !== 'string') continue;
        const tr = document.createElement('tr');
        const tdOld = document.createElement('td');
        tdOld.className = 'c2-ln';
        const tdNew = document.createElement('td');
        tdNew.className = 'c2-ln';
        const tdCode = document.createElement('td');
        tdCode.className = 'c2-code';
        tdCode.textContent = line;

        if (line.startsWith('+')) {
          tr.className = 'c2-diff-add';
          tr.dataset.lineNew = String(newLn);
          tdNew.textContent = String(newLn);
          tdNew.dataset.annotLn = String(newLn);
          tdNew.dataset.annotSrc = 'diff';
          if (meta?.file) tdNew.dataset.annotFile = meta.file;
          if (meta?.itemId) tdNew.dataset.annotItem = meta.itemId;
          tdNew.dataset.annotSnippet = line;
          tdNew.title = t('annot_line_title', { n: newLn });
          newLn += 1;
        } else if (line.startsWith('-')) {
          tr.className = 'c2-diff-del';
          tr.dataset.lineOld = String(oldLn);
          tdOld.textContent = String(oldLn);
          tdOld.dataset.annotLn = String(oldLn);
          tdOld.dataset.annotSrc = 'diff';
          if (meta?.file) tdOld.dataset.annotFile = meta.file;
          if (meta?.itemId) tdOld.dataset.annotItem = meta.itemId;
          tdOld.dataset.annotSnippet = line;
          tdOld.title = t('annot_line_title', { n: oldLn });
          oldLn += 1;
        } else {
          tr.className = 'c2-diff-ctx';
          tr.dataset.lineOld = String(oldLn);
          tr.dataset.lineNew = String(newLn);
          tdOld.textContent = String(oldLn);
          tdOld.dataset.annotLn = String(oldLn);
          tdOld.dataset.annotSrc = 'diff';
          if (meta?.file) tdOld.dataset.annotFile = meta.file;
          if (meta?.itemId) tdOld.dataset.annotItem = meta.itemId;
          tdOld.dataset.annotSnippet = line;
          tdOld.title = t('annot_line_title', { n: oldLn });
          tdNew.textContent = String(newLn);
          tdNew.dataset.annotLn = String(newLn);
          tdNew.dataset.annotSrc = 'diff';
          if (meta?.file) tdNew.dataset.annotFile = meta.file;
          if (meta?.itemId) tdNew.dataset.annotItem = meta.itemId;
          tdNew.dataset.annotSnippet = line;
          tdNew.title = t('annot_line_title', { n: newLn });
          oldLn += 1;
          newLn += 1;
        }
        tr.append(tdOld, tdNew, tdCode);
        tbody.appendChild(tr);
      }
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  function makeLoadFullBtn(tool, onLoadFull) {
    if (!tool.truncated || typeof onLoadFull !== 'function') return null;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'c2-btn-more';
    const total = Number(tool.resultLines) || Number(tool.totalLines) || 0;
    btn.textContent = total > 0 ? t('chat2_show_all_lines', { n: total }) : t('chat2_loading');
    btn.onclick = () => {
      btn.disabled = true;
      btn.textContent = t('chat2_loading');
      onLoadFull();
    };
    return btn;
  }

  function buildStepDetail(item, ctx = {}) {
    const tool = ctx.fullItem?.tool || item.tool || {};
    const kind = tool.kind || 'other';
    const hasFull = !!ctx.fullItem;
    const root = document.createElement('div');
    root.className = `c2-detail c2-detail-${kind}`;

    // Header actions bar inside detail
    const bar = document.createElement('div');
    bar.className = 'c2-detail-bar';

    const leftMeta = document.createElement('span');
    leftMeta.className = 'c2-detail-meta';
    const badges = [];
    if (tool.status === 'error') badges.push(t('chat2_status_error'));
    else if (tool.status === 'interrupted') badges.push(t('chat2_status_interrupted'));
    if (tool.stat && (tool.stat.added || tool.stat.removed)) {
      badges.push(`+${tool.stat.added || 0} −${tool.stat.removed || 0}`);
    }
    leftMeta.textContent = badges.join(' · ') || (tool.subtitle || tool.name || '');

    const actions = document.createElement('div');
    actions.className = 'c2-detail-actions';

    if ((kind === 'edit' || kind === 'write' || kind === 'read') && tool.file) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'c2-mini-btn';
      openBtn.textContent = t('chat2_open_file');
      openBtn.onclick = () => ctx.onOpenFile?.(tool.file, tool.startLine);
      actions.appendChild(openBtn);
    }

    const copyText = kind === 'shell'
      ? (tool.fullOutput || tool.preview || tool.input?.command || '')
      : (tool.fullOutput || tool.preview || JSON.stringify(tool.input || {}, null, 2));
    if (copyText) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'c2-mini-btn';
      copyBtn.textContent = t('chat2_copy');
      copyBtn.onclick = () => app().copy?.(copyText);
      actions.appendChild(copyBtn);
    }

    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'c2-mini-btn';
    moreBtn.setAttribute('aria-label', t('chat2_more_actions'));
    moreBtn.textContent = '⋯ ' + t('chat2_raw_data');
    moreBtn.onclick = () => ctx.onOpenRaw?.(item.id);
    actions.appendChild(moreBtn);

    bar.append(leftMeta, actions);
    root.appendChild(bar);

    if (kind === 'shell') {
      const cmd = tool.input?.command || tool.input?.CommandLine || tool.title || '';
      if (cmd) {
        const preCmd = document.createElement('pre');
        preCmd.className = 'c2-cmd';
        preCmd.textContent = '$ ' + cmd;
        root.appendChild(preCmd);
      }
      if (tool.subtitle) {
        const sub = document.createElement('div');
        sub.className = 'c2-detail-sub';
        sub.textContent = tool.subtitle;
        root.appendChild(sub);
      }
      const outText = hasFull ? (tool.fullOutput || tool.preview || '') : (tool.preview || '');
      if (outText) {
        const numbered = buildNumberedLines(outText, 1, {
          file: String(cmd || '').slice(0, 64),
          itemId: item.id,
          source: 'bash'
        });
        if (tool.status === 'error') numbered.classList.add('is-error');
        root.appendChild(numbered);
      }
      if (tool.stderr) {
        const preErr = document.createElement('pre');
        preErr.className = 'c2-out is-error';
        preErr.textContent = tool.stderr;
        root.appendChild(preErr);
      }
      const mediaEl = makeMediaStrip(tool.media, ctx);
      if (mediaEl) root.appendChild(mediaEl);
      if (!hasFull) {
        const more = makeLoadFullBtn(tool, () => ctx.onLoadFull?.(item.id));
        if (more) root.appendChild(more);
      }
      return root;
    }

    if (kind === 'edit' || kind === 'write') {
      if (tool.file) {
        const pathEl = document.createElement('div');
        pathEl.className = 'c2-detail-path';
        pathEl.textContent = app().shortPath ? app().shortPath(tool.file) : tool.file;
        root.appendChild(pathEl);
      }
      if (Array.isArray(tool.diff) && tool.diff.length) {
        const wrapBtn = document.createElement('button');
        wrapBtn.type = 'button';
        wrapBtn.className = 'c2-mini-btn';
        wrapBtn.textContent = t('chat2_wrap');
        wrapBtn.setAttribute('aria-pressed', 'false');
        actions.insertBefore(wrapBtn, actions.firstChild);

        const diffEl = buildDiffTable(tool.diff, { file: tool.file || '', itemId: item.id });
        wrapBtn.onclick = () => {
          const on = diffEl.classList.toggle('is-wrapped');
          wrapBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
        };
        root.appendChild(diffEl);
      } else {
        const txt = hasFull ? (tool.fullOutput || tool.input?.content || tool.preview || '') : (tool.preview || '');
        if (txt) {
          const pre = document.createElement('pre');
          pre.className = 'c2-out';
          pre.textContent = txt;
          root.appendChild(pre);
        }
        if (!hasFull) {
          const more = makeLoadFullBtn(tool, () => ctx.onLoadFull?.(item.id));
          if (more) root.appendChild(more);
        }
      }
      const mediaEl = makeMediaStrip(tool.media, ctx);
      if (mediaEl) root.appendChild(mediaEl);
      return root;
    }

    if (kind === 'read') {
      if (tool.file) {
        const range = tool.totalLines
          ? ` (${tool.startLine || 1}–${(tool.startLine || 1) + Math.max(0, (tool.numLines || 1) - 1)} / ${tool.totalLines})`
          : '';
        const pathEl = document.createElement('div');
        pathEl.className = 'c2-detail-path';
        pathEl.textContent = (app().shortPath ? app().shortPath(tool.file) : tool.file) + range;
        root.appendChild(pathEl);
      }
      const mediaEl = makeMediaStrip(tool.media, ctx);
      if (mediaEl) {
        root.appendChild(mediaEl);
      } else {
        const content = hasFull ? (tool.fullOutput || tool.preview || '') : (tool.preview || '');
        if (content) {
          root.appendChild(buildNumberedLines(content, tool.startLine || 1, {
            file: tool.file || '',
            itemId: item.id,
            source: 'code'
          }));
        }
        if (!hasFull) {
          const more = makeLoadFullBtn(tool, () => ctx.onLoadFull?.(item.id));
          if (more) root.appendChild(more);
        }
      }
      return root;
    }

    if (kind === 'search') {
      const content = hasFull ? (tool.fullOutput || tool.preview || '') : (tool.preview || '');
      const list = document.createElement('div');
      list.className = 'c2-search-results';
      const lines = String(content).split('\n').filter(Boolean);
      for (const line of lines) {
        const m = line.match(/^([^\s:]+?\.[a-zA-Z0-9]{1,8})(?::(\d+))?(.*)$/);
        if (m) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'c2-search-hit-row';
          btn.textContent = line;
          btn.onclick = () => ctx.onOpenFile?.(m[1], m[2] ? Number(m[2]) : null);
          list.appendChild(btn);
        } else {
          const row = document.createElement('div');
          row.className = 'c2-search-hit-txt';
          row.textContent = line;
          list.appendChild(row);
        }
      }
      if (!lines.length && tool.title) {
        const row = document.createElement('div');
        row.className = 'c2-search-hit-txt';
        row.textContent = tool.title;
        list.appendChild(row);
      }
      root.appendChild(list);
      if (!hasFull) {
        const more = makeLoadFullBtn(tool, () => ctx.onLoadFull?.(item.id));
        if (more) root.appendChild(more);
      }
      return root;
    }

    if (kind === 'web') {
      const url = tool.input?.url || tool.input?.Url;
      if (url && /^https?:\/\//i.test(url)) {
        const link = document.createElement('a');
        link.className = 'c2-web-link';
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = url;
        root.appendChild(link);
      }
      const mdSrc = hasFull ? (tool.fullOutput || tool.preview || '') : (tool.preview || '');
      if (mdSrc) {
        const body = document.createElement('div');
        body.className = 'c2-prose';
        body.innerHTML = app().markdown ? app().markdown(mdSrc) : esc(mdSrc);
        root.appendChild(body);
      }
      return root;
    }

    if (kind === 'agent') {
      const promptTxt = tool.input?.prompt || tool.input?.description || '';
      if (promptTxt) {
        const desc = document.createElement('div');
        desc.className = 'c2-detail-sub';
        desc.textContent = promptTxt;
        root.appendChild(desc);
      }
      const subs = Array.isArray(ctx.sidechains) ? ctx.sidechains : [];
      if (subs.length) {
        const subBox = document.createElement('div');
        subBox.className = 'c2-substeps';
        const subHead = document.createElement('div');
        subHead.className = 'c2-substeps-head';
        subHead.textContent = t('chat2_substeps', { n: subs.length });
        subBox.appendChild(subHead);
        for (const s of subs) {
          const row = document.createElement('div');
          row.className = 'c2-substep-row';
          if (s.kind === 'tool' && s.tool) {
            row.innerHTML = `${toolIconSvg(s.tool.kind)}<span class="c2-sub-title">${esc(s.tool.title)}</span>${statusIconSvg(s.tool.status)}`;
          } else {
            row.textContent = s.text || s.kind;
          }
          subBox.appendChild(row);
        }
        root.appendChild(subBox);
      }
      const out = hasFull ? (tool.fullOutput || tool.preview || '') : (tool.preview || '');
      if (out) {
        const body = document.createElement('div');
        body.className = 'c2-prose';
        body.innerHTML = app().markdown ? app().markdown(out) : esc(out);
        root.appendChild(body);
      }
      return root;
    }

    if (kind === 'todo') {
      const todos = Array.isArray(tool.todos) ? tool.todos : (Array.isArray(tool.input?.todos) ? tool.input.todos : []);
      const ul = document.createElement('ul');
      ul.className = 'c2-todo-list';
      for (const td of todos) {
        const li = document.createElement('li');
        const st = td?.status || 'pending';
        li.className = `c2-todo-item status-${st}`;
        const mark = st === 'completed'
          ? statusIconSvg('ok')
          : (st === 'in_progress' ? statusIconSvg('pending') : '<span class="c2-todo-circle" aria-hidden="true"></span>');
        li.innerHTML = `${mark}<span>${esc(td?.content || td?.activeForm || '')}</span>`;
        ul.appendChild(li);
      }
      root.appendChild(ul);
      return root;
    }

    if (kind === 'question') {
      const qs = Array.isArray(tool.input?.questions) ? tool.input.questions : [];
      for (const q of qs) {
        const box = document.createElement('div');
        box.className = 'c2-q-box';
        if (q.question) {
          const title = document.createElement('div');
          title.className = 'c2-q-title';
          title.textContent = q.question;
          box.appendChild(title);
        }
        if (Array.isArray(q.options)) {
          const opts = document.createElement('div');
          opts.className = 'c2-q-opts';
          for (const o of q.options) {
            const chip = document.createElement('div');
            chip.className = 'c2-q-opt';
            chip.innerHTML = `<strong>${esc(o.label || '')}</strong>${o.description ? ` <span class="muted">${esc(o.description)}</span>` : ''}`;
            opts.appendChild(chip);
          }
          box.appendChild(opts);
        }
        root.appendChild(box);
      }
      const ans = hasFull ? (tool.fullOutput || tool.preview || '') : (tool.preview || '');
      if (ans) {
        const ansEl = document.createElement('div');
        ansEl.className = 'c2-detail-sub';
        ansEl.textContent = `${t('chat2_answer_label')}: ${ans}`;
        root.appendChild(ansEl);
      }
      return root;
    }

    if (kind === 'plan') {
      const planMd = tool.input?.plan || (hasFull ? tool.fullOutput : '') || tool.preview || '';
      if (planMd) {
        const body = document.createElement('div');
        body.className = 'c2-prose';
        body.innerHTML = app().markdown ? app().markdown(planMd) : esc(planMd);
        root.appendChild(body);
      }
      return root;
    }

    // mcp / generic fallback
    const inp = tool.input && Object.keys(tool.input).length ? JSON.stringify(tool.input, null, 2) : '';
    if (inp) {
      const preIn = document.createElement('pre');
      preIn.className = 'c2-out';
      preIn.textContent = inp;
      root.appendChild(preIn);
    }
    const out = hasFull ? (tool.fullOutput || tool.preview || '') : (tool.preview || '');
    if (out) {
      const preOut = document.createElement('pre');
      preOut.className = 'c2-out' + (tool.status === 'error' ? ' is-error' : '');
      preOut.textContent = out;
      root.appendChild(preOut);
    }
    const mediaEl = makeMediaStrip(tool.media, ctx);
    if (mediaEl) root.appendChild(mediaEl);
    if (!hasFull) {
      const more = makeLoadFullBtn(tool, () => ctx.onLoadFull?.(item.id));
      if (more) root.appendChild(more);
    }
    return root;
  }

  global.DeckChatTools = {
    toolIconSvg,
    statusIconSvg,
    formatDuration,
    buildDiffTable,
    makeMediaStrip,
    buildStepDetail
  };
})(typeof window !== 'undefined' ? window : globalThis);
