import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBlobStore } from '../server/blobs.mjs';
import { extractImagePaths } from '../server/adapters/common.mjs';
import { claudeAdapter } from '../server/adapters/claude.mjs';
import { createTranscriptHub } from '../server/transcripts.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, 'fixtures', 'claude', 'session-full.jsonl');

test('Claude adapter golden test: parses all record types, pairs tools, omits originalFile, and loads full on demand', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'agdeck-claude-'));
  const claudeHome = path.join(tmp, 'claude');
  const projDir = path.join(claudeHome, 'projects', 'projekt');
  const stateDir = path.join(tmp, 'state');
  await fsp.mkdir(projDir, { recursive: true });
  await fsp.mkdir(stateDir, { recursive: true });

  const nativeId = '11111111-1111-4111-8111-111111111111';
  const jsonlPath = path.join(projDir, nativeId + '.jsonl');
  await fsp.copyFile(FIXTURE, jsonlPath);

  // Also test pure parser pairing invariant & unknown type callback
  const unknownSeen = [];
  const parser = claudeAdapter.createParser({
    cwd: '/home/user/projekt',
    onUnknownType: typ => unknownSeen.push(typ)
  });

  const rawLines = (await fsp.readFile(jsonlPath, 'utf8')).split('\n');
  let offset = 0;
  const toolUseIds = new Set();
  const toolResultIds = new Set();

  for (const line of rawLines) {
    const byteLen = Buffer.byteLength(line, 'utf8');
    if (line.trim()) {
      try {
        const rec = JSON.parse(line);
        if (rec.type === 'assistant' && Array.isArray(rec.message?.content)) {
          for (const p of rec.message.content) if (p?.type === 'tool_use') toolUseIds.add(p.id);
        }
        if (rec.type === 'user' && Array.isArray(rec.message?.content)) {
          for (const p of rec.message.content) if (p?.type === 'tool_result') toolResultIds.add(p.tool_use_id);
        }
        parser.push(rec, { offset, length: byteLen });
      } catch {}
    }
    offset += byteLen + 1;
  }
  assert.deepEqual(unknownSeen, ['future-unknown-record']);

  // Now test via full TranscriptHub (includes BlobStore + cache)
  const blobStore = createBlobStore({ stateDir, cleanupIntervalMs: 0 });
  const hub = createTranscriptHub({
    STATE: stateDir,
    HOME: '/home/user',
    blobStore,
    env: { ...process.env, DECK_CLAUDE_HOME: claudeHome },
    pollOnly: true
  });

  try {
    const sess = { id: 'sess-golden', agent: 'claude', cwd: '/home/user/projekt', created: 0, nativeId };
    await hub.attach(sess);
    const { items, meta } = hub.allItems(sess);

    // Metadata
    assert.equal(meta.aiTitle, 'Projekt Refactor');
    assert.equal(meta.permissionMode, 'bypassPermissions');
    assert.equal(meta.mode, 'normal');
    assert.equal(meta.model, 'claude-opus-5-5');
    assert.equal(meta.cost.totalCostUSD, 0.14);

    // Pairing property: every tool_use has exactly 1 tool item with matching status
    const toolItems = items.filter(it => it.kind === 'tool');
    assert.equal(toolItems.length, toolUseIds.size);
    for (const tid of toolUseIds) {
      const found = toolItems.filter(it => it.id === tid);
      assert.equal(found.length, 1, `Expected 1 tool item for ${tid}`);
      if (toolResultIds.has(tid)) assert.notEqual(found[0].tool.status, 'pending');
    }

    // User prompt stripped <system-reminder>, kept attachment meta, stored pasted image blob
    const u1 = items.find(it => it.id === 'u-1');
    assert.equal(u1.kind, 'user');
    assert.equal(u1.text, 'Bitte pruefe die Dateien.');
    assert.equal(u1.meta.attachments.length, 1);
    assert.equal(u1.media.length, 1);
    assert.equal(u1.media[0].w, 8);
    assert.equal(u1.media[0].h, 8);
    assert.ok(blobStore.get(u1.media[0].blob));

    // isMeta user ignored
    assert.equal(items.some(it => it.id === 'u-meta'), false);

    // Command + stdout became system items
    assert.equal(items.find(it => it.id === 'u-cmd').kind, 'system');
    assert.equal(items.find(it => it.id === 'u-cmd-out').kind, 'system');

    // Redacted + visible thinking merged cleanly on msg_01
    const think = items.find(it => it.id === 'msg_01:thinking:0');
    assert.equal(think.kind, 'thinking');
    assert.equal(think.text, 'Ich pruefe zuerst das Repo.');
    assert.equal(think.meta.durationMs, 2620);
    assert.equal(think.meta.redacted, false);

    // Bash ok, error (without toolUseResult), interrupted
    assert.equal(items.find(it => it.id === 'toolu_bash_ok').tool.status, 'ok');
    assert.equal(items.find(it => it.id === 'toolu_bash_err').tool.status, 'error');
    assert.equal(items.find(it => it.id === 'toolu_bash_err').tool.preview, 'Exit code 1');
    assert.equal(items.find(it => it.id === 'toolu_bash_int').tool.status, 'interrupted');

    // Edit diff + stat + NO originalFile leak in memory or JSON serialization
    const edit = items.find(it => it.id === 'toolu_edit');
    assert.equal(edit.tool.title, 'src/app.js');
    assert.deepEqual(edit.tool.stat, { added: 1, removed: 1 });
    assert.equal(JSON.stringify(items).includes('SECRET_ORIGINAL_FILE_'), false);

    // Read text metadata + Read image blob
    const readTxt = items.find(it => it.id === 'toolu_read_txt');
    assert.equal(readTxt.tool.startLine, 1);
    assert.equal(readTxt.tool.numLines, 2);
    assert.equal(readTxt.tool.preview, 'hello\nworld');

    const readImg = items.find(it => it.id === 'toolu_read_img');
    assert.equal(readImg.tool.media.length, 1);
    assert.equal(readImg.tool.media[0].w, 8);

    // Sidechain linked to parent Task
    const sc = items.find(it => it.id === 'msg_sc1:text:0');
    assert.equal(sc.meta.sidechain, true);
    assert.equal(sc.meta.parentToolId, 'toolu_task');

    // System items & turn-end
    const cb = items.find(it => it.id === 's-1');
    assert.match(cb.text, /376k → 19k/);
    assert.equal(items.find(it => it.id === 'u-cs').meta.isCompactSummary, true);
    assert.equal(items.find(it => it.id === 's-4').kind, 'turn-end');
    assert.equal(items.find(it => it.id === 's-4').meta.durationMs, 30000);

    // Lazy loadFull recovers full raw record & full output
    const fullEdit = await hub.full(sess, 'toolu_edit');
    assert.ok(fullEdit.raw.includes('"toolu_edit"'));
  } finally {
    hub.stop();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('TranscriptHub detects /clear session switch and injects system divider', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'agdeck-clear-'));
  const claudeHome = path.join(tmp, 'claude');
  const projDir = path.join(claudeHome, 'projects', 'demo');
  const stateDir = path.join(tmp, 'state');
  await fsp.mkdir(projDir, { recursive: true });
  await fsp.mkdir(stateDir, { recursive: true });

  const oldId = '22222222-2222-4222-8222-222222222222';
  const newId = '33333333-3333-4333-8333-333333333333';
  const oldFile = path.join(projDir, oldId + '.jsonl');
  const newFile = path.join(projDir, newId + '.jsonl');
  const cwd = '/home/user/demo';

  await fsp.writeFile(oldFile, JSON.stringify({
    type: 'user', uuid: 'u1', timestamp: '2026-12-06T12:00:00Z', cwd, sessionId: oldId,
    message: { role: 'user', content: 'Alte Session' }
  }) + '\n');

  const sess = { id: 'sess-clear', agent: 'claude', cwd, created: Date.now() - 10000, state: 'running', archived: false, nativeId: oldId };
  const switched = [];

  const blobs = createBlobStore({ stateDir, cleanupIntervalMs: 0 });
  const hub = createTranscriptHub({
    STATE: stateDir,
    HOME: tmp,
    blobStore: blobs,
    env: { ...process.env, DECK_CLAUDE_HOME: claudeHome },
    pollOnly: false,
    getAllSessions: () => [sess],
    onSessionSwitch: (_s, nid) => switched.push(nid)
  });

  try {
    await hub.attach(sess);
    assert.equal(hub.allItems(sess).items.length, 1);

    // Wait briefly so old file mtime settles, then create new JSONL from /clear
    await new Promise(r => setTimeout(r, 120));
    await fsp.writeFile(newFile, JSON.stringify({
      type: 'user', uuid: 'u2', timestamp: '2026-12-06T12:01:00Z', cwd, sessionId: newId,
      message: { role: 'user', content: 'Neue Session nach clear' }
    }) + '\n');

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && switched.length === 0) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert.deepEqual(switched, [newId]);
    assert.equal(sess.nativeId, newId);

    const items = hub.allItems(sess).items;
    assert.equal(items.some(x => x.kind === 'system' && x.text.includes('/clear')), true);
    assert.equal(items.some(x => x.kind === 'user' && x.text === 'Neue Session nach clear'), true);
  } finally {
    hub.stop();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('Phase 6 image extraction: relative markdown paths, bash stderr, source metadata, and turnHasBlob with trailing turn-end', async () => {
  const cwd = '/home/user/proj';
  const extracted = extractImagePaths(
    'See ![Chart](charts/out.png?v=1#top) and [Abs](/tmp/a.jpg) and ![Remote](https://example.com/r.png)',
    '/home/user',
    cwd
  );
  assert.deepEqual(extracted, ['/tmp/a.jpg', '/home/user/proj/charts/out.png']);

  const parser = claudeAdapter.createParser({ cwd, homeDir: '/home/user' });
  parser.push({
    type: 'assistant', uuid: 'a-img', timestamp: '2026-12-06T12:00:00Z',
    message: {
      id: 'm_img', role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_sh', name: 'Bash', input: { command: 'deck-browser screenshot' } }]
    }
  }, { offset: 100, length: 50 });
  const ops = parser.push({
    type: 'user', uuid: 'u-res', timestamp: '2026-12-06T12:00:01Z',
    toolUseResult: { stdout: 'Saved ok\n', stderr: '/home/user/proj/err-shot.png\n', interrupted: false },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_sh', content: 'Saved ok', is_error: false }] }
  }, { offset: 160, length: 50 });
  const imgOp = ops.find(o => o.op === 'image-paths');
  assert.ok(imgOp);
  assert.deepEqual(imgOp.paths, ['/home/user/proj/err-shot.png']);
  assert.equal(imgOp.source, 'deck-browser screenshot');

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'agdeck-turnblob-'));
  const claudeHome = path.join(tmp, 'claude');
  const projDir = path.join(claudeHome, 'projects', 'p');
  const stateDir = path.join(tmp, 'state');
  await fsp.mkdir(projDir, { recursive: true });
  await fsp.mkdir(stateDir, { recursive: true });

  const nativeId = '44444444-4444-4444-8444-444444444444';
  const pngA = Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1,8,2,0,0,0,144,119,83,222,0,0,0,12,73,68,65,84,8,215,99,248,207,192,0,0,3,1,1,0,24,221,141,176,0,0,0,0,73,69,78,68,174,66,96,130]);
  const shotFile = path.join(tmp, 's.png');
  await fsp.writeFile(shotFile, pngA);

  await fsp.writeFile(path.join(projDir, nativeId + '.jsonl'), [
    JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-06T12:00:00Z', cwd: tmp, message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: '2026-12-06T12:00:01Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: shotFile }] } }),
    JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 500, timestamp: '2026-12-06T12:00:02Z' })
  ].join('\n') + '\n');

  const blobs = createBlobStore({ stateDir, cleanupIntervalMs: 0, safePathFn: p => fs.realpathSync(p) });
  const hub = createTranscriptHub({
    STATE: stateDir, HOME: tmp, blobStore: blobs,
    env: { ...process.env, DECK_CLAUDE_HOME: claudeHome }, pollOnly: true
  });
  try {
    const sess = { id: 's-tb', agent: 'claude', cwd: tmp, created: 0, nativeId };
    await hub.attach(sess);
    const items = hub.allItems(sess).items;
    const blobHash = items.find(x => x.kind === 'assistant').media[0].blob;
    assert.equal(hub.turnHasBlob(sess.id, blobHash), true);
    assert.equal(hub.turnHasBlob(sess.id, '0'.repeat(40)), false);
  } finally {
    hub.stop();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
