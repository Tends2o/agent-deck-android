import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { claudeAdapter } from './adapters/claude.mjs';
import { codexAdapter } from './adapters/codex.mjs';
import { antigravityAdapter } from './adapters/antigravity.mjs';
import { grokAdapter } from './adapters/grok.mjs';
import { opencodeAdapter } from './adapters/opencode.mjs';

const CHUNK_SIZE = 256 * 1024;
const YIELD_BYTES = 2 * 1024 * 1024;

export function createJsonlTailer({
  file,
  offset: initialOffset = 0,
  ino: initialIno = null,
  pollOnly = false,
  debounceMs = 40,
  pollFastMs = 1000,
  pollSlowMs = 5000,
  isWorking = () => false,
  onLines,
  onReset,
  onError
} = {}) {
  let offset = Number(initialOffset) || 0;
  let ino = initialIno ?? null;
  let remainder = Buffer.alloc(0);
  let stopped = false;
  let reading = false;
  let pendingRead = false;
  let fileWatcher = null;
  let dirWatcher = null;
  let debounceTimer = null;
  let pollTimer = null;
  let readResolvers = [];

  function resolveWaiters() {
    const list = readResolvers;
    readResolvers = [];
    for (const r of list) r();
  }

  function closeWatchers() {
    if (fileWatcher) { try { fileWatcher.close(); } catch {} fileWatcher = null; }
    if (dirWatcher) { try { dirWatcher.close(); } catch {} dirWatcher = null; }
  }

  function scheduleRead(delay = debounceMs) {
    if (stopped) return;
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      triggerRead().catch(err => onError?.(err));
    }, delay);
    debounceTimer.unref?.();
  }

  function ensureWatcher() {
    if (stopped || pollOnly) return;
    if (fs.existsSync(file)) {
      if (dirWatcher) { try { dirWatcher.close(); } catch {} dirWatcher = null; }
      if (!fileWatcher) {
        try {
          fileWatcher = fs.watch(file, { persistent: false }, evt => {
            if (evt === 'rename') {
              try { fileWatcher.close(); } catch {}
              fileWatcher = null;
            }
            scheduleRead(debounceMs);
          });
          fileWatcher.on('error', () => {
            try { fileWatcher?.close(); } catch {}
            fileWatcher = null;
          });
        } catch {}
      }
    } else if (!dirWatcher) {
      const dir = path.dirname(file);
      const base = path.basename(file);
      try {
        dirWatcher = fs.watch(dir, { persistent: false }, (_evt, name) => {
          if (!name || name === base || fs.existsSync(file)) {
            scheduleRead(debounceMs);
          }
        });
        dirWatcher.on('error', () => {
          try { dirWatcher?.close(); } catch {}
          dirWatcher = null;
        });
      } catch {}
    }
  }

  function schedulePoll() {
    if (stopped) return;
    if (pollTimer) clearTimeout(pollTimer);
    const delay = pollOnly ? Math.min(pollFastMs, 750) : (isWorking() ? pollFastMs : pollSlowMs);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      triggerRead().catch(err => onError?.(err)).finally(() => schedulePoll());
    }, delay);
    pollTimer.unref?.();
  }

  async function doRead() {
    if (stopped) return;
    let st;
    try {
      st = await fsp.stat(file);
    } catch (e) {
      if (e.code === 'ENOENT') {
        if (ino !== null || offset > 0 || remainder.length > 0) {
          offset = 0;
          ino = null;
          remainder = Buffer.alloc(0);
          await onReset?.();
        }
        ensureWatcher();
        return;
      }
      throw e;
    }

    if ((ino !== null && st.ino !== ino) || st.size < offset) {
      if (ino !== null && st.ino !== ino && fileWatcher) {
        try { fileWatcher.close(); } catch {}
        fileWatcher = null;
      }
      offset = 0;
      ino = st.ino;
      remainder = Buffer.alloc(0);
      await onReset?.();
    } else if (ino === null) {
      ino = st.ino;
    }

    ensureWatcher();

    if (st.size === offset) return;

    let fh;
    let bytesSinceYield = 0;
    try {
      fh = await fsp.open(file, 'r');
      const chunk = Buffer.allocUnsafe(CHUNK_SIZE);
      while (!stopped) {
        const { bytesRead } = await fh.read(chunk, 0, CHUNK_SIZE, offset);
        if (bytesRead <= 0) break;

        const slice = chunk.subarray(0, bytesRead);
        const startOffset = offset - remainder.length;
        const combined = remainder.length ? Buffer.concat([remainder, slice]) : slice;

        let pos = 0;
        let nl;
        const batch = [];
        while ((nl = combined.indexOf(0x0a, pos)) >= 0) {
          let end = nl;
          if (end > pos && combined[end - 1] === 0x0d) end -= 1;
          const lineLen = nl - pos;
          if (end > pos) {
            batch.push({
              text: combined.subarray(pos, end).toString('utf8'),
              offset: startOffset + pos,
              length: lineLen
            });
          }
          pos = nl + 1;
        }

        remainder = pos < combined.length ? Buffer.from(combined.subarray(pos)) : Buffer.alloc(0);
        offset += bytesRead;
        bytesSinceYield += bytesRead;

        const committedOffset = offset - remainder.length;
        if (batch.length) {
          await onLines(batch, { offset: committedOffset, ino, size: st.size });
        }

        if (bytesSinceYield >= YIELD_BYTES) {
          bytesSinceYield = 0;
          await new Promise(r => setImmediate(r));
        }
      }
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  async function triggerRead() {
    if (stopped) return;
    if (reading) {
      pendingRead = true;
      return new Promise(resolve => readResolvers.push(resolve));
    }
    reading = true;
    try {
      do {
        pendingRead = false;
        await doRead();
      } while (pendingRead && !stopped);
    } finally {
      reading = false;
      resolveWaiters();
    }
  }

  ensureWatcher();
  schedulePoll();

  return {
    read: () => triggerRead(),
    state: () => ({ offset: offset - remainder.length, ino }),
    stop() {
      stopped = true;
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      closeWatchers();
      resolveWaiters();
    }
  };
}

export function createTranscriptHub({
  STATE,
  HOME,
  log = null,
  perf = null,
  blobStore,
  env = process.env,
  pollOnly = process.env.DECK_TRANSCRIPT_POLL === '1',
  detachDelayMs = 120000,
  allowFileFn = null,
  isSessionWorking = () => false,
  isLinked = () => false,
  getAllSessions = () => [],
  onSessionSwitch = null
} = {}) {
  const emitter = new EventEmitter();
  const cacheDir = path.join(STATE, 'chat-cache');
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });

  // Der eingebaute Agent schreibt seinen Verlauf im Format von Claude Code, aber an einen eigenen Ort.
  const localHome = { DECK_CLAUDE_HOME: path.join(STATE, 'local', 'chats') };
  const localAdapter = { ...claudeAdapter, name: 'local', locate: s => claudeAdapter.locate(s, localHome), listCandidates: (cwd, since) => claudeAdapter.listCandidates(cwd, since, localHome) };
  const adapters = new Map([
    ['claude', claudeAdapter],
    ['local', localAdapter],
    ['fake', claudeAdapter],
    ['codex', codexAdapter],
    ['antigravity', antigravityAdapter],
    ['grok', grokAdapter],
    ['opencode', opencodeAdapter]
  ]);

  const entries = new Map();

  function hasAdapter(agent) {
    return adapters.has(agent);
  }

  async function listCandidates(agent, cwd = '', sinceMs = 0, customEnv = env) {
    const adapter = adapters.get(agent);
    if (!adapter || typeof adapter.listCandidates !== 'function') return [];
    return adapter.listCandidates(cwd, sinceMs, customEnv);
  }

  /** Verlaufsliste eines Agenten, wie sie history.py für die anderen liefert. */
  const chats = async agent => (await listCandidates(agent)).filter(c => c.firstPrompt).map(c => ({ id: c.id, title: c.firstPrompt.slice(0, 140), cwd: c.cwd || HOME, updated: Math.round(c.updatedMs), agent }));

  async function canLocate(agent, nativeId, customEnv = env) {
    const adapter = adapters.get(agent);
    if (!adapter || !nativeId || typeof adapter.locate !== 'function') return false;
    const found = await adapter.locate({ agent, nativeId }, customEnv).catch(() => null);
    return !!found;
  }

  function cacheFileFor(sessionId) {
    return path.join(cacheDir, sessionId + '.json');
  }

  function insertOrdered(orderList, id, orderVal, itemsMap) {
    if (!orderList.length) {
      orderList.push(id);
      return;
    }
    const lastId = orderList[orderList.length - 1];
    if (orderVal >= (itemsMap.get(lastId)?.order ?? -1)) {
      orderList.push(id);
      return;
    }
    let lo = 0;
    let hi = orderList.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const midOrder = itemsMap.get(orderList[mid])?.order ?? 0;
      if (midOrder <= orderVal) lo = mid + 1;
      else hi = mid;
    }
    orderList.splice(lo, 0, id);
  }

  function cachePayload(entry) {
    return JSON.stringify({
      v: 1,
      adapter: entry.adapter.name,
      nativeId: entry.session.nativeId || null,
      file: entry.file || null,
      ino: entry.ino ?? null,
      size: entry.size ?? 0,
      offset: entry.offset ?? 0,
      orderBase: entry.orderBase ?? 0,
      rev: entry.rev,
      items: entry.order.map(id => entry.items.get(id)).filter(Boolean),
      meta: entry.meta,
      parserState: entry.parser
        ? entry.parser.getState()
        : (entry.poller ? entry.poller.getState() : null)
    });
  }

  function saveCacheSync(entry) {
    if (!entry || !entry.dirty) return;
    entry.dirty = false;
    entry.saveSeq = (entry.saveSeq || 0) + 1;            // ein noch laufendes Speichern im Hintergrund ist damit überholt
    try {
      const fp = cacheFileFor(entry.session.id);
      fs.writeFileSync(fp + '.tmp', cachePayload(entry), { mode: 0o600 });
      fs.renameSync(fp + '.tmp', fp);
    } catch {}
  }

  async function saveCache(entry) {
    if (!entry.dirty || entry.stopped) return;
    entry.dirty = false;
    const seq = entry.saveSeq = (entry.saveSeq || 0) + 1;
    const fp = cacheFileFor(entry.session.id), tmp = `${fp}.${seq % 2}.tmp`;
    try {
      await fs.promises.writeFile(tmp, cachePayload(entry), { mode: 0o600 });
      if (entry.saveSeq === seq && !entry.stopped) fs.renameSync(tmp, fp);
      else fs.rmSync(tmp, { force: true });
    } catch {}
  }

  // Der Zwischenspeicher enthält immer den ganzen Chat (oft 2–4 MB). Während eine Antwort läuft, genügt alle
  // 30 Sekunden ein Stand: Nach einem Absturz liest der Server ab der gespeicherten Stelle einfach weiter.
  function scheduleSave(entry, delayMs = isSessionWorking(entry.session.id) ? 30000 : 3000) {
    entry.dirty = true;
    const due = Date.now() + delayMs;
    if (entry.saveTimer && entry.saveDue <= due) return;
    clearTimeout(entry.saveTimer);
    entry.saveDue = due;
    entry.saveTimer = setTimeout(() => {
      entry.saveTimer = null;
      saveCache(entry);
    }, delayMs);
    entry.saveTimer.unref?.();
  }

  function attachMediaRef(item, ref, target) {
    if (!item || !ref) return false;
    if (target === 'tool' && item.tool) {
      item.tool.media ||= [];
      if (item.tool.media.some(m => m.blob === ref.blob && m.path === ref.path)) return false;
      item.tool.media.push(ref);
      return true;
    }
    item.media ||= [];
    if (item.media.some(m => m.blob === ref.blob && m.path === ref.path)) return false;
    item.media.push(ref);
    return true;
  }

  async function applyOps(entry, ops, { rawSrc = null, lineOffset = null } = {}) {
    const changedIds = new Set();
    let metaChanged = false;
    const blobTasks = [];
    const turnEnds = [];
    const queues = [];

    for (const op of ops) {
      if (op.op === 'upsert') {
        const item = op.item;
        const prev = entry.items.get(item.id);
        // Preserve raw file coordinates for loadFull across /clear switches
        if (rawSrc) {
          if (item.src && !item.src.file && !item.src.dbPath) item.src = { ...rawSrc };
          if (item.srcResult && !item.srcResult.file && !item.srcResult.dbPath) item.srcResult = { ...rawSrc };
          if (!item.src) item.src = rawSrc;
        }
        if (prev) {
          if (prev.src && !item.src) item.src = prev.src;
          if (prev.media && !item.media) item.media = prev.media;
          if (prev.tool?.media && item.tool && !item.tool.media) item.tool.media = prev.tool.media;
          if (prev.order !== undefined) item.order = prev.order;
        } else {
          insertOrdered(entry.order, item.id, item.order, entry.items);
        }
        item.rev = ++entry.rev;
        entry.items.set(item.id, item);
        changedIds.add(item.id);
        if (!prev && item.kind === 'user') {
          emitter.emit('user-item', entry.session.id, item);
        } else if (!prev && item.meta?.command) {
          emitter.emit('user-item', entry.session.id, { ...item, kind: 'user' });
        }
      } else if (op.op === 'meta') {
        Object.assign(entry.meta, op.patch);
        metaChanged = true;
      } else if (op.op === 'blob') {
        blobTasks.push(async () => {
          const ref = await blobStore?.putBase64(op.data, op.mime);
          if (!ref) return;
          const targetItem = entry.items.get(op.itemId);
          if (!targetItem) return;
          const fullRef = {
            ...ref,
            ...(op.path ? { path: op.path } : {}),
            origin: op.origin || 'tool-result',
            ...(op.source ? { source: op.source } : {})
          };
          if (attachMediaRef(targetItem, fullRef, op.target)) {
            targetItem.rev = ++entry.rev;
            changedIds.add(targetItem.id);
          }
        });
      } else if (op.op === 'image-paths') {
        for (const p of op.paths || []) {
          blobTasks.push(async () => {
            const ref = await blobStore?.putFile(p, {
              itemTimeMs: op.time || 0,
              origin: op.origin || 'output-path',
              allowFileFn: allowFileFn ? (inp => allowFileFn(entry.session, inp)) : null
            });
            if (!ref) return;
            const targetItem = entry.items.get(op.itemId);
            if (!targetItem) return;
            const fullRef = op.source ? { ...ref, source: op.source } : ref;
            if (attachMediaRef(targetItem, fullRef, op.target)) {
              targetItem.rev = ++entry.rev;
              changedIds.add(targetItem.id);
            }
          });
        }
      } else if (op.op === 'turn-end') {
        turnEnds.push(op);
      } else if (op.op === 'queue') {
        if (op.operation === 'enqueue' && op.content) {
          entry.lastQueuedContent = op.content;
        } else if (op.operation === 'remove' || op.operation === 'dequeue') {
          const qText = (op.content || entry.lastQueuedContent || '').trim();
          entry.lastQueuedContent = '';
          if (qText) {
            const norm = qText.replace(/\s+/g, ' ').trim().slice(0, 120);
            const recentDup = entry.order.slice(-6).some(id => {
              const it = entry.items.get(id);
              return it?.kind === 'user' && (it.text || '').replace(/\s+/g, ' ').trim().slice(0, 120) === norm;
            });
            if (!recentDup) {
              const ordBase = Number(lineOffset) || 0;
              const order = entry.orderBase + ordBase + 0.5;
              const qItem = {
                id: `q:${ordBase}`,
                rev: ++entry.rev,
                order,
                kind: 'user',
                turn: `q:${ordBase}`,
                time: op.time || Date.now(),
                text: qText,
                ...(rawSrc ? { src: { ...rawSrc } } : {}),
                meta: { queuedNative: true }
              };
              entry.items.set(qItem.id, qItem);
              insertOrdered(entry.order, qItem.id, qItem.order, entry.items);
              changedIds.add(qItem.id);
              emitter.emit('user-item', entry.session.id, qItem);
            }
          }
        }
        queues.push(op);
      }
    }

    if (blobTasks.length) {
      await Promise.all(blobTasks.map(fn => fn().catch(() => {})));
    }

    return { changedIds, metaChanged, turnEnds, queues };
  }

  function finalizeBatch(entry, { changedIds, metaChanged, turnEnds, queues }) {
    if (changedIds.size || metaChanged || turnEnds.length) {
      if (turnEnds.length) scheduleSave(entry, 1500);
      else scheduleSave(entry);
    }
    if (changedIds.size) {
      const changed = [...changedIds].map(id => entry.items.get(id)).filter(Boolean).sort((a, b) => a.order - b.order);
      emitter.emit('items', entry.session.id, changed, entry.rev);
    }
    if (metaChanged) {
      emitter.emit('meta', entry.session.id, { ...entry.meta });
    }
    for (const te of turnEnds) emitter.emit('turn-end', entry.session.id, te);
    for (const q of queues) emitter.emit('queue', entry.session.id, q);
  }

  async function processLines(entry, lines, tailState, baseOffset = 0, filePath = entry.file) {
    const t0 = perf?.enabled ? performance.now() : 0;
    const agg = { changedIds: new Set(), metaChanged: false, turnEnds: [], queues: [] };

    for (const line of lines) {
      let rec;
      try {
        rec = JSON.parse(line.text);
      } catch {
        entry.badLines += 1;
        continue;
      }
      const rawSrc = { offset: line.offset, length: line.length, file: filePath };
      const parseSrc = { offset: baseOffset + line.offset, length: line.length };
      const ops = entry.parser.push(rec, parseSrc);
      const res = await applyOps(entry, ops, { rawSrc, lineOffset: line.offset });
      for (const id of res.changedIds) agg.changedIds.add(id);
      if (res.metaChanged) agg.metaChanged = true;
      agg.turnEnds.push(...res.turnEnds);
      agg.queues.push(...res.queues);
    }

    if (tailState) {
      entry.offset = tailState.offset;
      entry.ino = tailState.ino;
      entry.size = tailState.size;
    }

    if (perf?.enabled) perf.recordTiming('hubParse', performance.now() - t0);
    finalizeBatch(entry, agg);
  }

  async function pollSqlite(entry) {
    if (entry.stopped || !entry.poller || entry.sqlitePolling) return false;
    entry.sqlitePolling = true;
    try {
      const t0 = perf?.enabled ? performance.now() : 0;
      const ops = await entry.poller.poll();
      const hadOps = Boolean(ops?.length);
      if (hadOps && !entry.stopped) {
        const res = await applyOps(entry, ops, {});
        if (perf?.enabled) perf.recordTiming('hubParse', performance.now() - t0);
        finalizeBatch(entry, res);
      }
      return hadOps;
    } catch (err) {
      log?.(`[transcripts] sqlite poll error (${entry.adapter.name}): ${err?.message || err}`);
      return false;
    } finally {
      entry.sqlitePolling = false;
    }
  }

  function scheduleSqlitePoll(entry, { hot = false } = {}) {
    if (entry.stopped || !entry.poller) return;
    if (entry.sqliteTimer) {
      clearTimeout(entry.sqliteTimer);
      entry.sqliteTimer = null;
    }
    const interval = (isSessionWorking(entry.session.id) || hot) ? 1000 : 5000;
    entry.sqliteTimer = setTimeout(async () => {
      entry.sqliteTimer = null;
      if (entry.stopped) return;
      const hadOps = await pollSqlite(entry);
      scheduleSqlitePoll(entry, { hot: hadOps });
    }, interval);
    entry.sqliteTimer.unref?.();
  }

  function startDirWatcher(entry, dirPath) {
    if (!dirPath || entry.dirWatcher) return;
    const seenFiles = new Set();
    try {
      for (const f of fs.readdirSync(dirPath)) {
        if (f.endsWith('.jsonl')) seenFiles.add(f);
      }
    } catch {}

    const checkNewFiles = async () => {
      // Mit Leitung zu Claude Code meldet die Sitzung einen Wechsel selbst (switchTo).
      if (entry.stopped || entry.checkingSwitch || isLinked?.(entry.session.id)) return;
      entry.checkingSwitch = true;
      try {
        const files = await fsp.readdir(dirPath);
        const allSessions = getAllSessions?.() || [];
        const claimedIds = new Set(allSessions.map(x => x.nativeId).filter(Boolean));
        const newCandidates = [];

        for (const name of files) {
          if (!name.endsWith('.jsonl') || seenFiles.has(name)) continue;
          seenFiles.add(name);
          const candidateId = name.slice(0, -6);
          if (candidateId === entry.session.nativeId || claimedIds.has(candidateId)) continue;
          const fp = path.join(dirPath, name);
          let st;
          try { st = await fsp.stat(fp); } catch { continue; }
          if (st.mtimeMs < (entry.session.created || 0) - 2000) continue;
          const head = await entry.adapter.readFirstUserPrompt(fp);
          if (entry.session.cwd && head.cwd && head.cwd !== entry.session.cwd) continue;
          newCandidates.push({ id: candidateId, file: fp, head });
        }

        if (!newCandidates.length) return;

        // Verify old file has stopped growing
        let oldSize1 = 0;
        try { oldSize1 = (await fsp.stat(entry.file)).size; } catch {}
        await new Promise(r => setTimeout(r, 150));
        let oldSize2 = 0;
        try { oldSize2 = (await fsp.stat(entry.file)).size; } catch {}
        if (oldSize2 > oldSize1) return;

        const runningSameCwd = allSessions.filter(x =>
          x.state === 'running' &&
          !x.archived &&
          x.agent === entry.session.agent &&
          x.cwd === entry.session.cwd
        );

        let chosen = null;
        if (newCandidates.length === 1 && runningSameCwd.length <= 1) {
          chosen = newCandidates[0];
        } else if (entry.lastDeckPrompt) {
          const norm = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 200);
          const target = norm(entry.lastDeckPrompt);
          const matched = newCandidates.filter(c => target && norm(c.head.firstPrompt) === target);
          if (matched.length === 1) chosen = matched[0];
        }

        if (chosen) {
          await switchSessionFile(entry, chosen.id, chosen.file);
        } else {
          entry.meta.switchCandidates = newCandidates.map(c => ({
            id: c.id,
            firstPrompt: c.head.firstPrompt.slice(0, 120)
          }));
          emitter.emit('meta', entry.session.id, { ...entry.meta });
        }
      } catch {} finally {
        entry.checkingSwitch = false;
      }
    };

    if (!pollOnly) {
      try {
        entry.dirWatcher = fs.watch(dirPath, { persistent: false }, (_evt, name) => {
          if (!name || String(name).endsWith('.jsonl')) {
            if (entry.dirDebounce) clearTimeout(entry.dirDebounce);
            entry.dirDebounce = setTimeout(() => {
              entry.dirDebounce = null;
              checkNewFiles();
            }, 120);
            entry.dirDebounce.unref?.();
          }
        });
        entry.dirWatcher.on('error', () => {});
      } catch {}
    } else {
      entry.dirPollTimer = setInterval(checkNewFiles, 1500);
      entry.dirPollTimer.unref?.();
    }
  }

  async function switchSessionFile(entry, newNativeId, newFile) {
    if (entry.stopped || entry.file === newFile) return;
    entry.tailer?.stop();
    entry.session.nativeId = newNativeId;
    entry.session._claudeFile = newFile;
    entry.file = newFile;

    const maxOrder = entry.order.length
      ? (entry.items.get(entry.order[entry.order.length - 1])?.order ?? 0)
      : 0;
    entry.orderBase = Math.ceil(maxOrder) + 10;      // Zwischenstellen (x,25 / x,5) dürfen sich nicht fortpflanzen
    entry.offset = 0;
    entry.ino = null;

    const switchItem = {
      id: `switch:${newNativeId}`,
      rev: ++entry.rev,
      order: Math.ceil(maxOrder) + 5,
      kind: 'system',
      turn: `switch:${newNativeId}`,
      time: Date.now(),
      text: 'Neue Unterhaltung (/clear)',
      meta: { subtype: 'session_switch', nativeId: newNativeId }
    };
    entry.items.set(switchItem.id, switchItem);
    insertOrdered(entry.order, switchItem.id, switchItem.order, entry.items);
    delete entry.meta.switchCandidates;

    entry.parser = entry.adapter.createParser({
      cwd: entry.session.cwd || '',
      homeDir: HOME,
      onUnknownType: typ => log?.(`[transcripts] unknown record type: ${typ}`)
    });

    entry.tailer = createJsonlTailer({
      file: newFile,
      offset: 0,
      ino: null,
      pollOnly,
      isWorking: () => isSessionWorking(entry.session.id),
      onLines: (lines, st) => processLines(entry, lines, st, entry.orderBase, newFile),
      onReset: () => {}
    });

    emitter.emit('items', entry.session.id, [switchItem], entry.rev);
    emitter.emit('meta', entry.session.id, { ...entry.meta });
    await entry.tailer.read();
    onSessionSwitch?.(entry.session, newNativeId);
    scheduleSave(entry);
  }

  async function attachLocated(entry, located) {
    if (located.meta && typeof located.meta === 'object') {
      Object.assign(entry.meta, located.meta);
    }

    if (located.kind === 'sqlite') {
      entry.dbPath = located.dbPath;
      entry.file = located.dbPath;
      entry.dir = path.dirname(located.dbPath);
      entry.poller = entry.adapter.createPoller({
        dbPath: located.dbPath,
        sessionId: located.sessionId || entry.session.nativeId,
        cwd: entry.session.cwd || '',
        homeDir: HOME,
        onUnknownType: typ => log?.(`[transcripts] unknown record type: ${typ}`)
      });

      try {
        const cached = JSON.parse(await fsp.readFile(cacheFileFor(entry.session.id), 'utf8'));
        if (
          cached &&
          cached.v === 1 &&
          cached.adapter === entry.adapter.name &&
          cached.file === located.dbPath &&
          cached.nativeId === entry.session.nativeId
        ) {
          entry.rev = Number(cached.rev) || 0;
          entry.meta = { ...(cached.meta && typeof cached.meta === 'object' ? cached.meta : {}), ...entry.meta };
          entry.items.clear();
          entry.order = [];
          for (const it of cached.items || []) {
            if (!it?.id) continue;
            entry.items.set(it.id, it);
            insertOrdered(entry.order, it.id, it.order || 0, entry.items);
          }
          if (cached.parserState) entry.poller.restoreState(cached.parserState);
        }
      } catch {}

      await pollSqlite(entry);
      scheduleSqlitePoll(entry, { hot: true });
      return;
    }

    entry.file = located.file;
    entry.dir = located.dir;
    let startOffset = 0;
    let startIno = null;

    try {
      const cached = JSON.parse(await fsp.readFile(cacheFileFor(entry.session.id), 'utf8'));
      if (
        cached &&
        cached.v === 1 &&
        cached.file === located.file &&
        cached.nativeId === entry.session.nativeId
      ) {
        const st = await fsp.stat(located.file);
        if (st.ino === cached.ino && st.size >= (cached.offset || 0)) {
          startOffset = Number(cached.offset) || 0;
          startIno = cached.ino;
          entry.size = st.size;
          entry.offset = startOffset;
          entry.ino = startIno;
          entry.orderBase = Number(cached.orderBase) || 0;
          entry.rev = Number(cached.rev) || 0;
          entry.meta = { ...(cached.meta && typeof cached.meta === 'object' ? cached.meta : {}), ...entry.meta };
          entry.items.clear();
          entry.order = [];
          for (const it of cached.items || []) {
            if (!it?.id) continue;
            entry.items.set(it.id, it);
            insertOrdered(entry.order, it.id, it.order || 0, entry.items);
          }
          entry.parser?.restoreState(cached.parserState);
          log?.(`resume at offset ${startOffset} (${entry.session.id.slice(0, 8)})`);
        }
      }
    } catch {}

    entry.tailer = createJsonlTailer({
      file: located.file,
      offset: startOffset,
      ino: startIno,
      pollOnly,
      isWorking: () => isSessionWorking(entry.session.id) || Date.now() < (entry.hotUntil || 0),
      onLines: (lines, st) => processLines(entry, lines, st, entry.orderBase, entry.file),
      onReset: async () => {
        entry.items.clear();
        entry.order = [];
        entry.meta = {};
        entry.offset = 0;
        entry.orderBase = 0;
        entry.rev += 1;
        entry.parser = entry.adapter.createParser({
          cwd: entry.session.cwd || '',
          homeDir: HOME,
          onUnknownType: typ => log?.(`[transcripts] unknown record type: ${typ}`)
        });
        scheduleSave(entry);
        emitter.emit('reset', entry.session.id, entry.rev);
      },
      onError: err => log?.(`[transcripts] tailer error: ${err?.message || err}`)
    });

    await entry.tailer.read();
    if (located.voiceChatsFile && typeof entry.adapter.parseVoiceChats === 'function') {
      entry.voiceChatsFile = located.voiceChatsFile;
      await syncVoiceChats(entry);
      startVoiceChatsWatcher(entry);
    }
    if (typeof entry.adapter.readFirstUserPrompt === 'function' && located.watchDir !== false) {
      startDirWatcher(entry, located.dir);
    }
  }

  function closeVoiceWatchers(entry) {
    if (entry.voiceDebounce) { clearTimeout(entry.voiceDebounce); entry.voiceDebounce = null; }
    if (entry.voiceWatcher) { try { entry.voiceWatcher.close(); } catch {} entry.voiceWatcher = null; }
    if (entry.voiceDirWatcher) { try { entry.voiceDirWatcher.close(); } catch {} entry.voiceDirWatcher = null; }
  }

  function computeVoiceItemOrder(entry, ts, seqIdx) {
    let baseOrder = null;
    for (let i = entry.order.length - 1; i >= 0; i--) {
      const it = entry.items.get(entry.order[i]);
      if (!it || it.meta?.voice) continue;
      if ((it.time || 0) <= ts) {
        baseOrder = it.order || 0;
        break;
      }
    }
    if (baseOrder === null) {
      const lastId = entry.order.length ? entry.order[entry.order.length - 1] : null;
      const lastNonVoice = lastId ? entry.items.get(lastId) : null;
      baseOrder = lastNonVoice && !lastNonVoice.meta?.voice && (lastNonVoice.time || 0) <= ts
        ? (lastNonVoice.order || 0)
        : 0;
    }
    return baseOrder + 0.5 + (seqIdx + 1) * 0.001;
  }

  async function syncVoiceChats(entry) {
    if (!entry || entry.stopped || !entry.voiceChatsFile || typeof entry.adapter.parseVoiceChats !== 'function') return false;
    let st;
    try {
      st = await fsp.stat(entry.voiceChatsFile);
    } catch {
      return false;
    }
    const sig = `${st.ino}:${st.size}:${Math.floor(st.mtimeMs)}`;
    if (sig === entry.voiceChatsSig) return false;
    entry.voiceChatsSig = sig;

    const parsed = entry.adapter.parseVoiceChats(entry.voiceChatsFile);
    if (!parsed.length) return false;

    const changedIds = [];
    for (let idx = 0; idx < parsed.length; idx++) {
      const item = parsed[idx];
      const prev = entry.items.get(item.id);
      if (prev && prev.text === item.text && prev.kind === item.kind) continue;
      const order = prev?.order !== undefined ? prev.order : computeVoiceItemOrder(entry, item.time || Date.now(), idx);
      const nextItem = {
        ...item,
        order,
        rev: ++entry.rev
      };
      if (!prev) {
        insertOrdered(entry.order, nextItem.id, nextItem.order, entry.items);
      }
      entry.items.set(nextItem.id, nextItem);
      changedIds.push(nextItem.id);
    }
    if (!changedIds.length) return false;
    scheduleSave(entry);
    const changed = changedIds.map(id => entry.items.get(id)).filter(Boolean).sort((a, b) => a.order - b.order);
    emitter.emit('items', entry.session.id, changed, entry.rev);
    return true;
  }

  function startVoiceChatsWatcher(entry) {
    if (!entry || entry.stopped || pollOnly || !entry.voiceChatsFile) return;
    const schedule = () => {
      if (entry.stopped) return;
      if (entry.voiceDebounce) clearTimeout(entry.voiceDebounce);
      entry.voiceDebounce = setTimeout(() => {
        entry.voiceDebounce = null;
        syncVoiceChats(entry).catch(() => {});
      }, 120);
      entry.voiceDebounce.unref?.();
    };
    const file = entry.voiceChatsFile;
    const dir = path.dirname(file);
    const base = path.basename(file);
    if (fs.existsSync(file)) {
      if (!entry.voiceWatcher) {
        try {
          entry.voiceWatcher = fs.watch(file, { persistent: false }, evt => {
            if (evt === 'rename') {
              try { entry.voiceWatcher?.close(); } catch {}
              entry.voiceWatcher = null;
            }
            schedule();
          });
          entry.voiceWatcher.on('error', () => {
            try { entry.voiceWatcher?.close(); } catch {}
            entry.voiceWatcher = null;
          });
        } catch {}
      }
    }
    if (!entry.voiceDirWatcher && fs.existsSync(dir)) {
      try {
        entry.voiceDirWatcher = fs.watch(dir, { persistent: false }, (_evt, name) => {
          if (!name || name === base) schedule();
        });
        entry.voiceDirWatcher.on('error', () => {
          try { entry.voiceDirWatcher?.close(); } catch {}
          entry.voiceDirWatcher = null;
        });
      } catch {}
    }
  }

  async function attach(session) {
    if (!session || !hasAdapter(session.agent)) return null;
    const existing = entries.get(session.id);
    if (existing) {
      if (existing.detachTimer) {
        clearTimeout(existing.detachTimer);
        existing.detachTimer = null;
      }
      await existing.readyPromise;
      return existing;
    }

    const adapter = adapters.get(session.agent);
    const entry = {
      session,
      adapter,
      file: null,
      dbPath: null,
      dir: null,
      ino: null,
      size: 0,
      offset: 0,
      orderBase: 0,
      rev: 0,
      badLines: 0,
      items: new Map(),
      order: [],
      meta: {},
      parser: typeof adapter.createParser === 'function'
        ? adapter.createParser({
            cwd: session.cwd || '',
            homeDir: HOME,
            onUnknownType: typ => log?.(`[transcripts] unknown record type: ${typ}`)
          })
        : null,
      poller: null,
      sqliteTimer: null,
      sqlitePolling: false,
      tailer: null,
      locateTimer: null,
      detachTimer: null,
      saveTimer: null,
      dirWatcher: null,
      dirDebounce: null,
      dirPollTimer: null,
      voiceChatsFile: null,
      voiceChatsSig: '',
      voiceWatcher: null,
      voiceDirWatcher: null,
      voiceDebounce: null,
      hotUntil: 0,
      dirty: false,
      stopped: false,
      subs: 0,
      lastDeckPrompt: session?.rt?.lastPrompt || ''
    };
    entries.set(session.id, entry);

    async function tryLocateNow() {
      if (entry.stopped || entry.file || entry.attaching) return false;
      entry.attaching = true;
      try {
        if (!entry.session.nativeId && typeof adapter.listCandidates === 'function') {
          const allSessions = getAllSessions?.() || [];
          const claimedIds = new Set(allSessions.filter(x => x.id !== entry.session.id && x.nativeId).map(x => x.nativeId));
          const baselines = new Set(entry.session.baselineIds || []);
          const candidates = (await adapter.listCandidates(entry.session.cwd || '', entry.session.created || 0, env).catch(() => []))
            .filter(c => c?.id && !baselines.has(c.id) && !claimedIds.has(c.id));
          let chosen = null;
          if (candidates.length === 1) {
            chosen = candidates[0];
          } else if (candidates.length > 1 && entry.lastDeckPrompt) {
            const norm = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 200);
            const target = norm(entry.lastDeckPrompt);
            const matched = candidates.filter(c => c.firstPrompt && (norm(c.firstPrompt).includes(target) || target.includes(norm(c.firstPrompt))));
            if (matched.length === 1) chosen = matched[0];
          }
          if (chosen) {
            entry.session.nativeId = chosen.id;
            onSessionSwitch?.(entry.session, chosen.id);
          }
        }
        const found = entry.session.nativeId ? await adapter.locate(entry.session, env).catch(() => null) : null;
        if (found && !entry.stopped && !entry.file) {
          if (entry.locateTimer) {
            clearTimeout(entry.locateTimer);
            entry.locateTimer = null;
          }
          await attachLocated(entry, found);
          return true;
        }
        return false;
      } finally {
        entry.attaching = false;
      }
    }
    entry.tryLocateNow = tryLocateNow;

    entry.readyPromise = (async () => {
      const ok = await tryLocateNow();
      if (!ok && !entry.stopped && !entry.file) {
        // Die Datei entsteht meist gleich nach dem Start. Danach nur noch gelegentlich suchen –
        // nach jeder abgeschickten Nachricht wird ohnehin sofort nachgesehen.
        const since = Date.now();
        const again = () => {
          const age = Date.now() - since;
          entry.locateTimer = setTimeout(async () => {
            if (entry.stopped || entry.file) { entry.locateTimer = null; return; }
            await tryLocateNow();
            if (entry.stopped || entry.file) { entry.locateTimer = null; return; }
            again();
          }, age < 5000 ? 250 : age < 60000 ? 2000 : 10000);
          entry.locateTimer.unref?.();
        };
        again();
      }
    })();

    await entry.readyPromise;
    return entry;
  }

  async function subscribe(session) {
    const entry = await attach(session);
    if (!entry) return null;
    entry.subs += 1;
    if (entry.detachTimer) {
      clearTimeout(entry.detachTimer);
      entry.detachTimer = null;
    }
    return entry;
  }

  function unsubscribe(sessionId) {
    const entry = entries.get(sessionId);
    if (!entry) return;
    entry.subs = Math.max(0, entry.subs - 1);
    if (entry.subs === 0 && !entry.detachTimer) {
      entry.detachTimer = setTimeout(() => {
        entry.detachTimer = null;
        if (entry.subs === 0) detach(sessionId);
      }, detachDelayMs);
      entry.detachTimer.unref?.();
    }
  }

  function detach(sessionId, { deleteCache = false } = {}) {
    const entry = entries.get(sessionId);
    if (entry) {
      entry.stopped = true;
      if (entry.detachTimer) { clearTimeout(entry.detachTimer); entry.detachTimer = null; }
      if (entry.locateTimer) { clearTimeout(entry.locateTimer); entry.locateTimer = null; }
      if (entry.saveTimer) { clearTimeout(entry.saveTimer); entry.saveTimer = null; }
      if (entry.dirDebounce) { clearTimeout(entry.dirDebounce); entry.dirDebounce = null; }
      if (entry.dirPollTimer) { clearInterval(entry.dirPollTimer); entry.dirPollTimer = null; }
      if (entry.sqliteTimer) { clearTimeout(entry.sqliteTimer); entry.sqliteTimer = null; }
      if (entry.dirWatcher) { try { entry.dirWatcher.close(); } catch {} entry.dirWatcher = null; }
      closeVoiceWatchers(entry);
      entry.tailer?.stop();
      entry.poller?.close?.();
      if (!deleteCache) saveCacheSync(entry);
      entries.delete(sessionId);
    }
    if (deleteCache) {
      try { fs.rmSync(cacheFileFor(sessionId), { force: true }); } catch {}
    }
  }

  function page(session, { before = null, limit = 80, since = null, q = '' } = {}) {
    const entry = entries.get(session.id);
    if (!entry) return { items: [], hasMore: false, rev: 0, meta: {} };

    if (since !== null && since !== undefined && Number.isFinite(Number(since))) {
      const sRev = Number(since);
      const diff = entry.order
        .map(id => entry.items.get(id))
        .filter(it => it && it.rev > sRev);
      return {
        items: diff,
        hasMore: false,
        rev: entry.rev,
        meta: { ...entry.meta }
      };
    }

    let ordered = entry.order.map(id => entry.items.get(id)).filter(Boolean);
    if (q) {
      const needle = String(q).toLowerCase();
      ordered = ordered.filter(it =>
        (it.text && it.text.toLowerCase().includes(needle)) ||
        (it.tool?.title && it.tool.title.toLowerCase().includes(needle)) ||
        (it.tool?.preview && it.tool.preview.toLowerCase().includes(needle))
      );
    }
    const maxItems = Math.max(1, Math.min(400, Number(limit) || 80));
    if (before !== null && before !== undefined && Number.isFinite(Number(before))) {
      const bVal = Number(before);
      ordered = ordered.filter(it => it.order < bVal);
    }
    const hasMore = ordered.length > maxItems;
    const sliced = hasMore ? ordered.slice(ordered.length - maxItems) : ordered;
    return {
      items: sliced,
      hasMore,
      rev: entry.rev,
      meta: { ...entry.meta }
    };
  }

  function allItems(session) {
    const entry = entries.get(session.id);
    if (!entry) return { items: [], rev: 0, meta: {} };
    return {
      items: entry.order.map(id => entry.items.get(id)).filter(Boolean),
      rev: entry.rev,
      meta: { ...entry.meta }
    };
  }

  async function full(session, itemId) {
    const entry = await attach(session);
    if (!entry) return null;
    const item = entry.items.get(itemId);
    if (!item) return null;
    const target = entry.dbPath || item.src?.file || entry.file;
    if (!target) return item;
    return entry.adapter.loadFull(target, item);
  }

  async function refresh(session) {
    if (!session || !hasAdapter(session.agent)) return null;
    const entry = await attach(session);
    if (!entry || entry.stopped) return entry;
    if (!entry.file && entry.tryLocateNow) {
      await entry.tryLocateNow().catch(() => {});
    } else if (
      entry.file &&
      !entry.dirWatcher &&
      session.lastUiCommandAt &&
      session.lastUiCommandAt > (entry.lastSwitchCheckAt || 0) &&
      typeof entry.adapter.listCandidates === 'function'
    ) {
      entry.lastSwitchCheckAt = Date.now();
      try {
        const allSessions = getAllSessions?.() || [];
        const claimedIds = new Set(allSessions.filter(x => x.id !== session.id && x.nativeId).map(x => x.nativeId));
        const baselines = new Set(session.baselineIds || []);
        const candidates = (await entry.adapter.listCandidates(session.cwd || '', session.lastUiCommandAt - 1000, env).catch(() => []))
          .filter(c => c?.id && c.id !== session.nativeId && !baselines.has(c.id) && !claimedIds.has(c.id));
        if (candidates.length === 1 && candidates[0].file && candidates[0].file !== entry.file) {
          await switchSessionFile(entry, candidates[0].id, candidates[0].file);
        }
      } catch {}
    }
    if (entry.tailer) {
      await entry.tailer.read().catch(() => {});
    }
    if (entry.poller) {
      await pollSqlite(entry).catch(() => {});
    }
    if (entry.voiceChatsFile) {
      await syncVoiceChats(entry).catch(() => {});
      startVoiceChatsWatcher(entry);
    }
    return entry;
  }

  function notePromptSent(sessionId, text) {
    const entry = entries.get(sessionId);
    if (!entry) return;
    if (typeof text === 'string' && text.trim()) {
      entry.lastDeckPrompt = text.trim();
    }
    entry.hotUntil = Date.now() + 12000;
    if (!entry.file && !entry.stopped && entry.tryLocateNow) {
      for (const delay of [80, 450, 1200]) {
        const t = setTimeout(() => {
          if (!entry.stopped && !entry.file) entry.tryLocateNow().catch(() => {});
        }, delay);
        t.unref?.();
      }
    } else if (entry.poller && !entry.stopped) {
      const t = setTimeout(async () => {
        if (entry.stopped) return;
        await pollSqlite(entry);
        scheduleSqlitePoll(entry, { hot: true });
      }, 150);
      t.unref?.();
    } else if (entry.tailer && !entry.stopped) {
      for (const delay of [180, 750]) {
        const t = setTimeout(() => {
          if (!entry.stopped && entry.tailer) entry.tailer.read().catch(() => {});
        }, delay);
        t.unref?.();
      }
    }
  }

  function blobPath(sha1) {
    return blobStore?.get(sha1) || null;
  }

  function pendingToolItem(sessionId) {
    const entry = entries.get(sessionId);
    if (!entry) return null;
    for (let i = entry.order.length - 1; i >= 0; i--) {
      const it = entry.items.get(entry.order[i]);
      if (it?.kind === 'tool' && it.tool?.status === 'pending') return it;
    }
    return null;
  }

  function latestPlanContent(sessionId) {
    const entry = entries.get(sessionId);
    if (!entry) return '';
    for (let i = entry.order.length - 1; i >= 0; i--) {
      const it = entry.items.get(entry.order[i]);
      if (!it) continue;
      if (it.kind === 'user') break;
      const fp = it.tool?.file || it.tool?.input?.file_path || '';
      if (
        it.kind === 'tool' &&
        (it.tool?.kind === 'write' || it.tool?.kind === 'edit') &&
        /(?:^|\/)\.claude\/plans\/[^/]+\.md$/i.test(fp)
      ) {
        if (typeof it.tool?.input?.content === 'string' && it.tool.input.content.trim()) {
          return it.tool.input.content;
        }
        try {
          const resolved = fp.startsWith('~/') ? path.join(os.homedir(), fp.slice(2)) : fp;
          if (fs.existsSync(resolved)) return fs.readFileSync(resolved, 'utf8');
        } catch {}
      }
    }
    return '';
  }

  function addSyntheticItem(sessionId, { kind, text = '', media = null, meta = null, id = null } = {}) {
    const entry = entries.get(sessionId);
    if (!entry || !kind) return null;
    const lastId = entry.order.length ? entry.order[entry.order.length - 1] : null;
    const lastOrder = lastId ? (entry.items.get(lastId)?.order ?? 0) : 0;
    const itemId = id || `syn:${kind}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
    const item = {
      id: itemId,
      rev: ++entry.rev,
      order: lastOrder + 0.25,
      kind,
      turn: entry.parser?.getState?.().currentTurn || itemId,
      time: Date.now(),
      text,
      ...(Array.isArray(media) && media.length ? { media } : {}),
      meta: { synthetic: true, ...(meta && typeof meta === 'object' ? meta : {}) }
    };
    entry.items.set(item.id, item);
    insertOrdered(entry.order, item.id, item.order, entry.items);
    scheduleSave(entry);
    emitter.emit('items', sessionId, [item], entry.rev);
    return item;
  }

  function turnHasBlob(sessionId, sha1) {
    const entry = entries.get(sessionId);
    if (!entry || !sha1) return false;
    let skippedTrailingTurnEnd = false;
    for (let i = entry.order.length - 1; i >= 0; i--) {
      const it = entry.items.get(entry.order[i]);
      if (!it) continue;
      if (it.kind === 'user') break;
      if (it.kind === 'turn-end') {
        if (skippedTrailingTurnEnd) break;
        skippedTrailingTurnEnd = true;
        continue;
      }
      if (it.media?.some(m => m.blob === sha1)) return true;
      if (it.tool?.media?.some(m => m.blob === sha1)) return true;
    }
    return false;
  }

  async function toLegacyTranscript(session, { before = null, limit = 300 } = {}) {
    await attach(session);
    const pg = page(session, { before, limit });
    const messages = [];
    for (const it of pg.items) {
      if (it.kind === 'turn-end') continue;
      const imgs = (it.media || it.tool?.media || []).map(m => ({
        ...(m.path ? { path: m.path } : {}),
        ...(m.blob ? { blob: m.blob } : {}),
        name: m.path ? path.basename(m.path) : 'Bild'
      }));
      if (it.kind === 'user') {
        messages.push({ id: it.id, role: 'user', text: it.text || '', time: it.time, ...(imgs.length ? { images: imgs } : {}) });
      } else if (it.kind === 'assistant') {
        messages.push({ id: it.id, role: 'assistant', text: it.text || '', time: it.time, ...(imgs.length ? { images: imgs } : {}) });
      } else if (it.kind === 'thinking') {
        messages.push({ id: it.id, role: 'reasoning', text: it.text || 'Denkprozess (verborgen)', summary: 'Denkprozess', time: it.time });
      } else if (it.kind === 'tool' && it.tool) {
        const k = it.tool.kind === 'shell' ? 'cmd' : it.tool.kind === 'write' ? 'edit' : it.tool.kind;
        messages.push({
          id: it.id,
          role: 'tool',
          kind: k,
          name: it.tool.name,
          summary: it.tool.title,
          text: it.tool.preview || '',
          time: it.time,
          ...(imgs.length ? { images: imgs } : {})
        });
      } else if (it.kind === 'media' && imgs.length) {
        messages.push({ id: it.id, role: 'assistant', text: it.text || '', time: it.time, images: imgs });
      } else if (it.kind === 'system' && it.text) {
        messages.push({ id: it.id, role: 'assistant', name: 'System', text: `_${it.text}_`, time: it.time });
      }
    }
    const entry = entries.get(session.id);
    const oldest = pg.items.length ? pg.items[0].order : 0;
    return {
      messages,
      usage: { ...(pg.meta?.usage || {}), ...(pg.meta?.model ? { model: pg.meta.model } : {}) },
      pagination: { before: pg.hasMore ? oldest : 0 },
      pending: !entry?.file && messages.length === 0
    };
  }

  /** Die Sitzung hat eine andere Unterhaltung geladen (/clear, /resume). */
  function switchTo(session, newNativeId) {
    const entry = entries.get(session.id);
    const dir = entry?.dir || (session._claudeFile ? path.dirname(session._claudeFile) : '');
    if (entry?.file && dir) {
      entry.switching = (entry.switching || Promise.resolve())
        .then(() => switchSessionFile(entry, newNativeId, path.join(dir, newNativeId + '.jsonl')))
        .catch(err => log?.(`[transcripts] switch: ${err?.message || err}`));
      return entry.switching;
    }
    session._claudeFile = dir ? path.join(dir, newNativeId + '.jsonl') : undefined;
    onSessionSwitch?.(session, newNativeId);
    return Promise.resolve();
  }

  function meta(sessionId) {
    return entries.get(sessionId)?.meta || null;
  }

  function stop() {
    for (const id of [...entries.keys()]) detach(id);
    blobStore?.stop?.();
  }

  return {
    chats,
    hasAdapter,
    listCandidates,
    canLocate,
    attach,
    refresh,
    subscribe,
    unsubscribe,
    detach,
    page,
    allItems,
    full,
    blobPath,
    pendingToolItem,
    latestPlanContent,
    addSyntheticItem,
    turnHasBlob,
    notePromptSent,
    toLegacyTranscript,
    switchTo,
    meta,
    on: (evt, fn) => emitter.on(evt, fn),
    off: (evt, fn) => emitter.off(evt, fn),
    stop
  };
}
