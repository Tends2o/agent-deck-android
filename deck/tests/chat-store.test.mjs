import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const STORE_SRC = fs.readFileSync(
  path.join(process.cwd(), 'app/src/main/assets/chat/chat-store.js'),
  'utf8'
);

function loadStore() {
  const ctx = {
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Math,
    Infinity,
    Date,
    encodeURIComponent
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(STORE_SRC, ctx);
  return {
    store: ctx.DeckChatStore,
    createStore: ctx.DeckChatStoreFactory,
    buildBlocks: ctx.DeckChatStoreBuildBlocks
  };
}

test('DeckChatStore maintains sorted order on upsert, delta init, and prependPage dedup', () => {
  const { store } = loadStore();

  // Initial page (items 30, 40)
  const r1 = store.applyInit('s1', {
    supported: true,
    rev: 10,
    hasMore: true,
    items: [
      { id: 'i40', order: 40, rev: 10, kind: 'assistant', text: 'world' },
      { id: 'i30', order: 30, rev: 9, kind: 'user', text: 'hello' }
    ]
  });
  assert.deepEqual([...r1.addedIds].sort(), ['i30', 'i40']);
  const st = store.get('s1');
  assert.deepEqual([...st.order], ['i30', 'i40']);
  assert.equal(st.hasMore, true);

  // Delta init (re-subscribe with since) preserves hasMore and upserts existing id cleanly
  store.applyInit('s1', {
    supported: true,
    rev: 12,
    hasMore: false,
    items: [
      { id: 'i40', order: 40, rev: 11, kind: 'assistant', text: 'world updated' },
      { id: 'i50', order: 50, rev: 12, kind: 'turn-end', meta: { durationMs: 500 } }
    ]
  }, { isDelta: true });
  assert.equal(st.hasMore, true);
  assert.deepEqual([...st.order], ['i30', 'i40', 'i50']);
  assert.equal(st.items.get('i40').text, 'world updated');

  // Prepend older page with overlapping item (deduped) + new older items
  const added = store.prependPage('s1', {
    hasMore: false,
    items: [
      { id: 'i10', order: 10, rev: 1, kind: 'user', text: 'first' },
      { id: 'i20', order: 20, rev: 2, kind: 'assistant', text: 'second' },
      { id: 'i30', order: 30, rev: 9, kind: 'user', text: 'hello' }
    ]
  });
  assert.equal(added, 2);
  assert.equal(st.hasMore, false);
  assert.deepEqual([...st.order], ['i10', 'i20', 'i30', 'i40', 'i50']);
});

test('DeckChatStore enforces LRU 5-session cache limit', () => {
  const { store } = loadStore();
  for (const id of ['s1', 's2', 's3', 's4', 's5', 's6']) {
    store.touch(id);
  }
  assert.deepEqual([...store.cachedSessionIds()], ['s2', 's3', 's4', 's5', 's6']);
  // Accessing s2 refreshes its LRU position before adding s7
  store.touch('s2');
  store.touch('s7');
  assert.deepEqual([...store.cachedSessionIds()], ['s4', 's5', 's6', 's2', 's7']);
});

test('buildBlocks groups steps, attaches sidechains to parent tool, tracks turn headers, and auto-expands active turn', () => {
  const { store, buildBlocks } = loadStore();
  store.applyInit('s1', {
    supported: true,
    rev: 9,
    hasMore: false,
    items: [
      { id: 'u1', order: 1, rev: 1, kind: 'user', text: 'Fix bug' },
      { id: 'th1', order: 2, rev: 2, kind: 'thinking', text: 'Looking at code', thinkingDurationMs: 400 },
      { id: 't1', order: 3, rev: 3, kind: 'tool', time: 1000, tool: { kind: 'agent', title: 'Explore', status: 'ok', durationMs: 250 } },
      { id: 'sc1', order: 4, rev: 4, kind: 'tool', meta: { sidechain: true, parentToolId: 't1' }, tool: { kind: 'read', title: 'app.js', status: 'ok' } },
      { id: 't2', order: 5, rev: 5, kind: 'tool', time: 1500, tool: { kind: 'edit', title: 'app.js', file: '/p/app.js', status: 'ok', stat: { added: 2, removed: 1 }, durationMs: 120 } },
      { id: 'a1', order: 6, rev: 6, kind: 'assistant', text: 'Fixed!' },
      { id: 'te1', order: 7, rev: 7, kind: 'turn-end', meta: { durationMs: 1200 } },
      { id: 'u2', order: 8, rev: 8, kind: 'user', text: 'Run test' },
      { id: 't3', order: 9, rev: 9, kind: 'tool', time: 2000, tool: { kind: 'shell', title: 'npm test', status: 'pending' } }
    ]
  });

  const st = store.get('s1');
  const blocks = buildBlocks(st, { isWorking: true, alwaysExpandSteps: false });

  // Top-level blocks must NOT contain sidechain sc1
  assert.equal(blocks.length, 6);
  assert.equal(blocks[0].type, 'user');
  assert.equal(blocks[1].type, 'group');
  assert.equal(blocks[1].id, 'grp:th1');
  assert.equal(blocks[1].showAgentHeader, true);
  assert.equal(blocks[1].isOpen, false); // finished turn auto-collapsed
  assert.equal(blocks[1].summary.steps, 3); // th1 + t1 + t2
  assert.equal(blocks[1].summary.filesChanged, 1);
  assert.equal(blocks[1].sidechains.get('t1')?.length, 1);

  assert.equal(blocks[2].type, 'assistant');
  assert.equal(blocks[2].showAgentHeader, false); // header already shown on group in same turn

  assert.equal(blocks[3].type, 'turn-end');
  assert.equal(blocks[3].stepCount, 2); // t1 + t2 (excludes thinking)

  assert.equal(blocks[4].type, 'user');
  assert.equal(blocks[5].type, 'group');
  assert.equal(blocks[5].isOpen, true); // active turn auto-expanded
  assert.equal(blocks[5].showAgentHeader, true);
});

test('buildBlocks caps rendered top-level items at maxRenderItems (400)', () => {
  const { store, buildBlocks } = loadStore();
  const items = [];
  for (let i = 1; i <= 520; i++) {
    items.push({ id: `m${i}`, order: i, rev: i, kind: i % 2 ? 'user' : 'assistant', text: `msg ${i}` });
  }
  store.applyInit('big', { supported: true, rev: 520, hasMore: true, items });
  const blocks = buildBlocks(store.get('big'), { maxRenderItems: 400 });
  assert.equal(blocks.length, 400);
  assert.equal(blocks[0].id, 'm121');
  assert.equal(blocks[399].id, 'm520');
});

test('Phase 6 store: builds media blocks, deduplicates group/assistant blobs, and deduplicates gallery per turn', () => {
  const { store, buildBlocks } = loadStore();
  const b1 = 'a'.repeat(40);
  const b2 = 'b'.repeat(40);
  const b3 = 'c'.repeat(40);
  store.applyInit('s-media', {
    supported: true,
    rev: 6,
    hasMore: false,
    items: [
      { id: 'u1', order: 1, rev: 1, kind: 'user', turn: 'u1', text: 'make shot' },
      {
        id: 't1', order: 2, rev: 2, kind: 'tool', turn: 'u1', time: 1000,
        tool: {
          kind: 'shell', name: 'Bash', title: 'deck-browser screenshot', status: 'ok',
          media: [{ blob: b1, path: '/tmp/s.png', w: 32, h: 24 }]
        }
      },
      {
        id: 'a1', order: 3, rev: 3, kind: 'assistant', turn: 'u1', time: 1100,
        text: 'Done',
        media: [{ blob: b1, path: '/tmp/s.png', w: 32, h: 24 }, { blob: b2, path: '/tmp/other.png', w: 40, h: 40 }]
      },
      {
        id: 'm1', order: 4, rev: 4, kind: 'media', turn: 'u1', time: 1200,
        text: '', media: [{ blob: b3, path: '/tmp/chart.png', w: 100, h: 80 }],
        meta: { subtype: 'turn-artifacts' }
      }
    ]
  });

  const blocks = buildBlocks(store.get('s-media'), { isWorking: false });
  assert.equal(blocks[1].type, 'group');
  assert.equal(blocks[1].media.length, 1);
  assert.equal(blocks[1].media[0].blob, b1);
  assert.deepEqual([...blocks[2].media.map(m => m.blob)], [b2]); // b1 deduped against group!
  assert.equal(blocks[3].type, 'media');

  const gal = store.getMediaGallery('s-media');
  assert.deepEqual([...gal.map(m => m.blob)], [b1, b2, b3]);
  assert.equal(gal[0].source, 'deck-browser screenshot');
});
