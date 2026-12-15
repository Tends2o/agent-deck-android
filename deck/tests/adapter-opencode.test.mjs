import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { opencodeAdapter } from '../server/adapters/opencode.mjs';
import { createTranscriptHub } from '../server/transcripts.mjs';
import { createBlobStore } from '../server/blobs.mjs';

function createOpenCodeDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      slug TEXT NOT NULL,
      directory TEXT NOT NULL,
      title TEXT NOT NULL,
      version TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  return db;
}

test('OpenCode adapter locates WAL SQLite DB, polls incrementally on part updates, and loads full row', async t => {
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'oc-db-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const dbPath = path.join(tmpDir, 'opencode.db');
  const db = createOpenCodeDb(dbPath);
  const now = Date.now();
  const sessId = 'oc_sess_001';

  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(sessId, 'proj1', null, 'demo-slug', '/workspace/demo', 'OpenCode Test', '1.19.6', now, now);
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('oc_sub_002', 'proj1', sessId, 'sub-slug', '/workspace/demo', 'Subagent', '1.19.6', now, now);

  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
    .run('m1', sessId, now, now, JSON.stringify({ role: 'user' }));
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)')
    .run('p1', 'm1', sessId, now, now, JSON.stringify({ type: 'text', text: 'Fuehre npm test aus' }));

  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
    .run('m2', sessId, now + 10, now + 10, JSON.stringify({ role: 'assistant', modelID: 'claude-sonnet-4' }));
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)')
    .run('p2', 'm2', sessId, now + 11, now + 11, JSON.stringify({ type: 'reasoning', text: 'Starte Testlauf' }));
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)')
    .run('p3', 'm2', sessId, now + 12, now + 12, JSON.stringify({
      type: 'tool',
      callID: 'oc_call_1',
      tool: 'bash',
      state: { status: 'pending', input: { command: 'npm test' } }
    }));

  const env = { ...process.env, DECK_OPENCODE_DB: dbPath };
  const cands = await opencodeAdapter.listCandidates('/workspace/demo', now - 5000, env);
  assert.equal(cands.length, 1);
  assert.equal(cands[0].id, sessId);
  assert.match(cands[0].firstPrompt, /Fuehre npm test aus/);

  const located = await opencodeAdapter.locate({ agent: 'opencode', nativeId: sessId }, env);
  assert.equal(located.kind, 'sqlite');
  assert.equal(located.dbPath, dbPath);

  const poller = opencodeAdapter.createPoller({ dbPath, sessionId: sessId, cwd: '/workspace/demo' });
  const ops1 = await poller.poll();
  const up1 = ops1.filter(o => o.op === 'upsert').map(o => o.item);
  assert.equal(up1.find(x => x.id === 'oc:p1').text, 'Fuehre npm test aus');
  assert.equal(up1.find(x => x.id === 'oc:p3').tool.status, 'pending');

  // Second poll with zero DB changes produces no ops
  const opsIdle = await poller.poll();
  assert.equal(opsIdle.length, 0);

  // Update tool part to completed + append patch + assistant text + step-finish
  db.prepare('UPDATE part SET time_updated = ?, data = ? WHERE id = ?')
    .run(now + 200, JSON.stringify({
      type: 'tool',
      callID: 'oc_call_1',
      tool: 'bash',
      state: { status: 'completed', input: { command: 'npm test' }, output: 'All tests green', time: { start: now + 12, end: now + 192 } }
    }), 'p3');
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)')
    .run('p4', 'm2', sessId, now + 210, now + 210, JSON.stringify({
      type: 'patch',
      files: ['src/app.js'],
      patch: '*** Update File: src/app.js\n@@\n-a\n+b'
    }));
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)')
    .run('p5', 'm2', sessId, now + 220, now + 220, JSON.stringify({ type: 'text', text: 'Tests bestanden.' }));
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)')
    .run('p6', 'm2', sessId, now + 230, now + 230, JSON.stringify({ type: 'step-finish', cost: 0.01, tokens: { input: 50, output: 20 } }));

  const ops2 = await poller.poll();
  const up2 = ops2.filter(o => o.op === 'upsert').map(o => o.item);
  const doneTool = up2.find(x => x.id === 'oc:p3');
  assert.equal(doneTool.tool.status, 'ok');
  assert.equal(doneTool.tool.durationMs, 180);
  assert.equal(doneTool.tool.preview, 'All tests green');
  const patchItem = up2.find(x => x.id === 'oc:p4');
  assert.equal(patchItem.tool.kind, 'edit');
  assert.deepEqual(patchItem.tool.stat, { added: 1, removed: 1 });
  assert.ok(ops2.some(o => o.op === 'turn-end'));

  const fullTool = await opencodeAdapter.loadFull(dbPath, doneTool);
  assert.equal(fullTool.tool.fullOutput, 'All tests green');

  poller.close();
  db.close();
});

test('TranscriptHub attaches to OpenCode SQLite and receives incremental updates automatically', async t => {
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'oc-hub-'));
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const dbPath = path.join(tmpDir, 'opencode.db');
  const db = createOpenCodeDb(dbPath);
  const now = Date.now();
  const sessId = 'oc_hub_001';
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(sessId, 'proj1', null, 'hub-slug', '/workspace/demo', 'Hub OC', '1.19.6', now, now);
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
    .run('m1', sessId, now, now, JSON.stringify({ role: 'user' }));
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)')
    .run('p1', 'm1', sessId, now, now, JSON.stringify({ type: 'text', text: 'Hallo OpenCode' }));

  const blobStore = createBlobStore({ stateDir });
  const hub = createTranscriptHub({
    STATE: stateDir,
    HOME: tmpDir,
    blobStore,
    env: { ...process.env, DECK_OPENCODE_DB: dbPath },
    isSessionWorking: () => true
  });
  t.after(() => {
    hub.stop();
    try { db.close(); } catch {}
  });

  const s = { id: 'deck-oc-1', agent: 'opencode', cwd: '/workspace/demo', created: now - 1000, nativeId: sessId };
  const gotItems = [];
  hub.on('items', (_sid, items) => gotItems.push(...items));

  await hub.attach(s);
  const pg1 = hub.page(s);
  assert.equal(pg1.items.length, 1);
  assert.equal(pg1.items[0].text, 'Hallo OpenCode');

  // Insert assistant response while polling every 1s (isSessionWorking = true)
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
    .run('m2', sessId, now + 50, now + 50, JSON.stringify({ role: 'assistant' }));
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)')
    .run('p2', 'm2', sessId, now + 60, now + 60, JSON.stringify({ type: 'text', text: 'Antwort aus SQLite' }));

  const deadline = performance.now() + 2500;
  while (performance.now() < deadline && !gotItems.some(i => i.id === 'oc:p2')) {
    await new Promise(r => setTimeout(r, 80));
  }
  assert.equal(gotItems.some(i => i.id === 'oc:p2' && i.text === 'Antwort aus SQLite'), true);
});
