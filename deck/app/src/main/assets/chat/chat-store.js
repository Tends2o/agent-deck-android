'use strict';
(function (global) {
  const MAX_CACHED_SESSIONS = 5;
  const MAX_RENDER_ITEMS = 400;

  function sortIdsByOrder(itemsMap) {
    return [...itemsMap.keys()].sort((a, b) => {
      const ia = itemsMap.get(a);
      const ib = itemsMap.get(b);
      return (ia?.order || 0) - (ib?.order || 0);
    });
  }

  function createEmptyState(sessionId) {
    return {
      id: sessionId,
      rev: 0,
      items: new Map(),
      order: [],
      hasMore: false,
      loadingMore: false,
      supported: null,
      meta: {},
      interaction: null,
      voice: null,
      outbox: [],
      subscribed: false,
      expandedGroups: new Map(),
      manualGroups: new Set(),
      expandedSteps: new Set(),
      expandedThinking: new Set(),
      fullItems: new Map(),
      localOptimistic: new Map(),
      doneClientIds: new Set(),
      unreadCount: 0,
      lastAccess: Date.now()
    };
  }

  function summarizeGroup(runItems, isWorking) {
    let steps = 0;
    let errors = 0;
    let running = 0;
    let totalDurMs = 0;
    let minTime = Infinity;
    let maxTime = 0;
    const editedFiles = new Set();

    for (const it of runItems) {
      steps += 1;
      if (it.time) {
        if (it.time < minTime) minTime = it.time;
        if (it.time > maxTime) maxTime = it.time;
      }
      if (it.kind === 'tool' && it.tool) {
        if (it.tool.status === 'error') errors += 1;
        else if (it.tool.status === 'pending') running += 1;
        if (Number.isFinite(it.tool.durationMs) && it.tool.durationMs > 0) {
          totalDurMs += it.tool.durationMs;
        }
        if (it.tool.kind === 'edit' || it.tool.kind === 'write') {
          const fp = it.tool.file || it.tool.title;
          if (fp) editedFiles.add(fp);
        }
      } else if (it.kind === 'thinking' && Number.isFinite(it.thinkingDurationMs)) {
        totalDurMs += it.thinkingDurationMs;
      }
    }

    const spanMs = (Number.isFinite(minTime) && maxTime > minTime) ? (maxTime - minTime) : 0;
    const durationMs = totalDurMs > 0 ? totalDurMs : spanMs;
    return {
      steps,
      filesChanged: editedFiles.size,
      errors,
      running: isWorking ? running : 0,
      durationMs
    };
  }

  function blockSig(b) {
    if (b.type === 'group') {
      const part = b.items.map(it => {
        const sc = b.sidechains.get(it.id);
        const scSig = sc ? sc.map(x => `${x.id}@${x.rev || 0}`).join(',') : '';
        return `${it.id}@${it.rev || 0}${scSig ? '[' + scSig + ']' : ''}`;
      }).join('|');
      const medSig = (b.media || []).map(m => `${m.blob || ''}:${m.stale ? 1 : 0}`).join(',');
      return `G:${b.id}:${b.isOpen ? 1 : 0}:${b.showAgentHeader ? 1 : 0}:${b.groupActive ? 1 : 0}:${part}|M:${medSig}`;
    }
    const it = b.item;
    const medSig = b.type === 'assistant'
      ? ':M:' + (b.media || []).map(m => `${m.blob || ''}:${m.stale ? 1 : 0}`).join(',')
      : '';
    return `B:${b.type}:${b.id}@${it.rev || 0}:${b.showAgentHeader ? 1 : 0}:${b.stepCount || 0}${medSig}`;
  }

  function buildBlocks(state, { isWorking = false, alwaysExpandSteps = false, maxRenderItems = MAX_RENDER_ITEMS } = {}) {
    if (!state || !state.order.length) return [];

    const sidechains = new Map();
    const topItems = [];
    for (const id of state.order) {
      const it = state.items.get(id);
      if (!it) continue;
      if (it.meta?.sidechain && it.meta?.parentToolId) {
        let arr = sidechains.get(it.meta.parentToolId);
        if (!arr) {
          arr = [];
          sidechains.set(it.meta.parentToolId, arr);
        }
        arr.push(it);
      } else {
        topItems.push(it);
      }
    }

    const windowed = topItems.length > maxRenderItems
      ? topItems.slice(topItems.length - maxRenderItems)
      : topItems;

    // Identify the start index of the trailing active turn (after last turn-end and after last user message)
    let lastTurnBoundaryIdx = -1;
    for (let i = windowed.length - 1; i >= 0; i--) {
      if (windowed[i].kind === 'turn-end') {
        lastTurnBoundaryIdx = i;
        break;
      }
    }
    let lastUserIdx = -1;
    for (let i = windowed.length - 1; i >= 0; i--) {
      if (windowed[i].kind === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    const activeTurnFloor = Math.max(lastTurnBoundaryIdx + 1, lastUserIdx);

    const blocks = [];
    let turnHeaderShown = false;
    let turnStepCount = 0;
    let lastGroupBlobs = new Set();

    let i = 0;
    while (i < windowed.length) {
      const it = windowed[i];

      if (it.kind === 'user') {
        lastGroupBlobs = new Set();
        turnHeaderShown = false;
        turnStepCount = 0;
        blocks.push({
          type: 'user',
          id: it.id,
          item: it,
          showAgentHeader: false,
          stepCount: 0
        });
        i += 1;
        continue;
      }

      if (it.kind === 'tool' || it.kind === 'thinking') {
        const startIdx = i;
        const run = [];
        while (i < windowed.length && (windowed[i].kind === 'tool' || windowed[i].kind === 'thinking')) {
          run.push(windowed[i]);
          i += 1;
        }
        const hasTool = run.some(x => x.kind === 'tool');
        const showHeader = !turnHeaderShown;
        turnHeaderShown = true;

        if (!hasTool && run.length === 1) {
          lastGroupBlobs = new Set();
          const single = run[0];
          blocks.push({
            type: 'thinking',
            id: single.id,
            item: single,
            showAgentHeader: showHeader,
            stepCount: 0
          });
          continue;
        }

        turnStepCount += run.filter(x => x.kind === 'tool').length;
        const groupId = 'grp:' + run[0].id;
        const inActiveSlice = startIdx >= activeTurnFloor && lastTurnBoundaryIdx < startIdx;
        const hasPending = run.some(x => x.kind === 'tool' && x.tool?.status === 'pending');
        const groupActive = inActiveSlice && (isWorking || hasPending);

        let isOpen;
        if (state.manualGroups.has(groupId)) {
          isOpen = !!state.expandedGroups.get(groupId);
        } else if (alwaysExpandSteps) {
          isOpen = true;
        } else {
          isOpen = groupActive;
        }

        const groupMedia = [];
        const seenGroupBlobs = new Set();
        for (const sItem of run) {
          for (const m of sItem.tool?.media || []) {
            if (!m?.blob || seenGroupBlobs.has(m.blob)) continue;
            seenGroupBlobs.add(m.blob);
            groupMedia.push({
              ...m,
              itemId: sItem.id,
              time: m.time || sItem.time || 0,
              source: m.source || sItem.tool?.title || sItem.tool?.name || ''
            });
          }
        }
        lastGroupBlobs = seenGroupBlobs;

        const block = {
          type: 'group',
          id: groupId,
          items: run,
          sidechains,
          media: groupMedia,
          summary: summarizeGroup(run, isWorking),
          groupActive,
          isOpen,
          showAgentHeader: showHeader
        };
        block.sig = blockSig(block);
        blocks.push(block);
        continue;
      }

      if (it.kind === 'media') {
        lastGroupBlobs = new Set();
        const block = {
          type: 'media',
          id: it.id,
          item: it,
          showAgentHeader: false,
          stepCount: 0
        };
        block.sig = blockSig(block);
        blocks.push(block);
        i += 1;
        continue;
      }

      if (it.kind === 'assistant') {
        const showHeader = !turnHeaderShown;
        turnHeaderShown = true;
        const dedupMedia = (it.media || []).filter(m => !m?.blob || !lastGroupBlobs.has(m.blob));
        lastGroupBlobs = new Set();
        const block = {
          type: 'assistant',
          id: it.id,
          item: it,
          media: dedupMedia,
          showAgentHeader: showHeader,
          stepCount: 0
        };
        block.sig = blockSig(block);
        blocks.push(block);
        i += 1;
        continue;
      }

      if (it.kind === 'turn-end') {
        lastGroupBlobs = new Set();
        const steps = turnStepCount;
        const dur = Number(it.meta?.durationMs) || 0;
        if (dur > 0 || steps > 0) {
          const block = {
            type: 'turn-end',
            id: it.id,
            item: it,
            showAgentHeader: false,
            stepCount: steps
          };
          block.sig = blockSig(block);
          blocks.push(block);
        }
        turnHeaderShown = false;
        turnStepCount = 0;
        i += 1;
        continue;
      }

      if (it.kind === 'system') {
        lastGroupBlobs = new Set();
        const block = {
          type: 'system',
          id: it.id,
          item: it,
          showAgentHeader: false,
          stepCount: 0
        };
        block.sig = blockSig(block);
        blocks.push(block);
      }
      i += 1;
    }

    for (const b of blocks) {
      if (!b.sig) b.sig = blockSig(b);
    }
    return blocks;
  }

  function createStore(deps = {}) {
    const cache = new Map();

    function evictIfNeeded() {
      while (cache.size > MAX_CACHED_SESSIONS) {
        const oldestKey = cache.keys().next().value;
        cache.delete(oldestKey);
      }
    }

    function touch(sessionId) {
      if (!sessionId) return null;
      let st = cache.get(sessionId);
      if (!st) {
        st = createEmptyState(sessionId);
      } else {
        cache.delete(sessionId);
      }
      st.lastAccess = Date.now();
      cache.set(sessionId, st);
      evictIfNeeded();
      return st;
    }

    function get(sessionId) {
      return cache.get(sessionId) || null;
    }

    function remove(sessionId) {
      cache.delete(sessionId);
    }

    function upsertItem(st, it) {
      if (!it || !it.id) return false;
      const existed = st.items.has(it.id);
      st.items.set(it.id, it);
      if (st.fullItems.has(it.id)) {
        const cachedFull = st.fullItems.get(it.id);
        if ((it.rev || 0) > (cachedFull.rev || 0)) {
          st.fullItems.delete(it.id);
        }
      }
      return !existed;
    }

    function applyInit(sessionId, payload, { isDelta = false } = {}) {
      const st = touch(sessionId);
      if (!st || !payload) return { addedIds: [], changedIds: [], hadNewTurnEnd: false };
      if (typeof payload.supported === 'boolean') st.supported = payload.supported;
      if (payload.meta && typeof payload.meta === 'object') st.meta = { ...payload.meta };
      if ('interaction' in payload) st.interaction = payload.interaction;
      if ('voice' in payload) st.voice = payload.voice || null;
      if (Array.isArray(payload.outbox)) applyOutbox(sessionId, payload.outbox);

      const addedIds = [];
      const changedIds = [];
      let hadNewTurnEnd = false;

      if (!isDelta) {
        st.items.clear();
        st.order = [];
        st.hasMore = !!payload.hasMore;
      }

      const incoming = Array.isArray(payload.items) ? payload.items : [];
      for (const it of incoming) {
        if (!it || !it.id) continue;
        const isNew = upsertItem(st, it);
        changedIds.push(it.id);
        if (isNew) {
          addedIds.push(it.id);
          if (it.kind === 'turn-end') hadNewTurnEnd = true;
        }
      }
      st.order = sortIdsByOrder(st.items);
      if (Number.isFinite(Number(payload.rev))) {
        st.rev = Math.max(st.rev, Number(payload.rev));
      }
      return { addedIds, changedIds, hadNewTurnEnd };
    }

    function applyItems(sessionId, items, rev) {
      const st = touch(sessionId);
      if (!st) return { addedIds: [], changedIds: [], hadNewTurnEnd: false };
      const addedIds = [];
      const changedIds = [];
      let hadNewTurnEnd = false;
      let orderDirty = false;
      let lastOrder = st.order.length ? (st.items.get(st.order[st.order.length - 1])?.order ?? -Infinity) : -Infinity;

      for (const it of items || []) {
        if (!it || !it.id) continue;
        const isNew = upsertItem(st, it);
        changedIds.push(it.id);
        if (isNew) {
          addedIds.push(it.id);
          if (it.kind === 'turn-end') hadNewTurnEnd = true;
          if (!orderDirty && (it.order || 0) >= lastOrder) {
            st.order.push(it.id);
            lastOrder = it.order || 0;
          } else {
            orderDirty = true;
          }
        }
      }
      if (orderDirty) st.order = sortIdsByOrder(st.items);
      if (Number.isFinite(Number(rev))) {
        st.rev = Math.max(st.rev, Number(rev));
      }
      return { addedIds, changedIds, hadNewTurnEnd };
    }

    function applyMeta(sessionId, meta) {
      const st = touch(sessionId);
      if (!st || !meta) return;
      st.meta = { ...st.meta, ...meta };
    }

    function markDoneClientId(st, cid) {
      if (!cid) return;
      st.doneClientIds.add(cid);
      if (st.doneClientIds.size > 120) {
        st.doneClientIds.delete(st.doneClientIds.values().next().value);
      }
    }

    function applyInteraction(sessionId, interaction) {
      const st = touch(sessionId);
      if (!st) return;
      st.interaction = interaction || null;
    }

    function getInteraction(sessionId) {
      return get(sessionId)?.interaction || null;
    }

    function applyVoice(sessionId, voice) {
      const st = touch(sessionId);
      if (!st) return;
      st.voice = voice && voice.active ? voice : null;
    }

    function getVoice(sessionId) {
      return get(sessionId)?.voice || null;
    }

    function applyOutbox(sessionId, entries) {
      const st = touch(sessionId);
      if (!st) return;
      const prevIds = new Set((st.outbox || []).map(x => x.clientMsgId));
      const nextList = Array.isArray(entries) ? entries : [];
      const nextIds = new Set(nextList.map(x => x.clientMsgId));
      for (const id of prevIds) {
        if (!nextIds.has(id)) markDoneClientId(st, id);
      }
      for (const id of nextIds) {
        st.localOptimistic.delete(id);
      }
      st.outbox = nextList;
    }

    function addOptimistic(sessionId, entry) {
      const st = touch(sessionId);
      if (!st || !entry?.clientMsgId) return null;
      st.localOptimistic.set(entry.clientMsgId, entry);
      return entry;
    }

    function resolveOptimistic(sessionId, clientMsgId, patch = {}) {
      const st = get(sessionId);
      if (!st || !clientMsgId) return;
      if (patch.state === 'delivered' || st.doneClientIds.has(clientMsgId) || st.outbox.some(x => x.clientMsgId === clientMsgId)) {
        st.localOptimistic.delete(clientMsgId);
        if (patch.state === 'delivered') markDoneClientId(st, clientMsgId);
        return;
      }
      const existing = st.localOptimistic.get(clientMsgId);
      if (existing) Object.assign(existing, patch);
    }

    function removeOptimistic(sessionId, clientMsgId) {
      const st = get(sessionId);
      if (!st || !clientMsgId) return;
      st.localOptimistic.delete(clientMsgId);
      markDoneClientId(st, clientMsgId);
    }

    function getVisibleOutbox(sessionId) {
      const st = get(sessionId);
      if (!st) return [];
      const merged = new Map();
      for (const e of st.localOptimistic.values()) merged.set(e.clientMsgId, e);
      for (const e of st.outbox || []) merged.set(e.clientMsgId, e);
      return [...merged.values()].sort((a, b) => (a.created || 0) - (b.created || 0));
    }

    function getMediaGallery(sessionId) {
      const st = get(sessionId);
      if (!st) return [];
      const byTurnBlob = new Map();
      const out = [];
      for (let i = 0; i < st.order.length; i++) {
        const it = st.items.get(st.order[i]);
        if (!it) continue;
        const toolTitle = it.tool?.title || it.tool?.name || '';
        const turnKey = it.turn || it.id;
        const attachList = (arr, isTool) => {
          for (const m of arr || []) {
            if (!m?.blob) continue;
            const key = `${turnKey}:${m.blob}`;
            const existing = byTurnBlob.get(key);
            if (existing) {
              if (isTool && !existing.source && toolTitle) existing.source = toolTitle;
              if (isTool) existing.itemId = it.id;
              continue;
            }
            const entry = {
              ...m,
              itemId: it.id,
              time: m.time || it.time || 0,
              source: m.source || (isTool ? toolTitle : '')
            };
            byTurnBlob.set(key, entry);
            out.push(entry);
          }
        };
        attachList(it.tool?.media, true);
        attachList(it.media, false);
      }
      return out;
    }

    function prependPage(sessionId, payload) {
      const st = touch(sessionId);
      if (!st || !payload) return 0;
      st.hasMore = !!payload.hasMore;
      let addedCount = 0;
      for (const it of payload.items || []) {
        if (!it || !it.id) continue;
        if (upsertItem(st, it)) addedCount += 1;
      }
      if (addedCount > 0) st.order = sortIdsByOrder(st.items);
      return addedCount;
    }

    async function loadOlder(sessionId) {
      const st = get(sessionId);
      if (!st || !st.hasMore || st.loadingMore) return 0;
      const app = deps.getApp ? deps.getApp() : global.DeckApp;
      if (!app?.data) return 0;
      let minOrder = null;
      for (const id of st.order) {
        const it = st.items.get(id);
        if (it && Number.isFinite(it.order)) {
          minOrder = minOrder === null ? it.order : Math.min(minOrder, it.order);
        }
      }
      if (minOrder === null) return 0;
      st.loadingMore = true;
      try {
        const pg = await app.data(`/sessions/${encodeURIComponent(sessionId)}/chat?before=${minOrder}&limit=80`);
        return prependPage(sessionId, pg);
      } finally {
        st.loadingMore = false;
      }
    }

    async function loadFullItem(sessionId, itemId) {
      const st = touch(sessionId);
      if (!st || !itemId) return null;
      if (st.fullItems.has(itemId)) return st.fullItems.get(itemId);
      const app = deps.getApp ? deps.getApp() : global.DeckApp;
      if (!app?.data) return null;
      const full = await app.data(`/sessions/${encodeURIComponent(sessionId)}/chat/item/${encodeURIComponent(itemId)}`);
      if (full) st.fullItems.set(itemId, full);
      return full;
    }

    function cachedSessionIds() {
      return [...cache.keys()];
    }

    return {
      touch,
      get,
      remove,
      applyInit,
      applyItems,
      applyMeta,
      applyInteraction,
      getInteraction,
      applyVoice,
      getVoice,
      applyOutbox,
      addOptimistic,
      resolveOptimistic,
      removeOptimistic,
      getVisibleOutbox,
      getMediaGallery,
      prependPage,
      loadOlder,
      loadFullItem,
      buildBlocks,
      cachedSessionIds,
      MAX_CACHED_SESSIONS,
      MAX_RENDER_ITEMS
    };
  }

  global.DeckChatStoreFactory = createStore;
  global.DeckChatStoreBuildBlocks = buildBlocks;
  global.DeckChatStore = createStore();
})(typeof window !== 'undefined' ? window : globalThis);
