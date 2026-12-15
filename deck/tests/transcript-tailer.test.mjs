import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createBlobStore } from '../server/blobs.mjs';
import { createJsonlTailer, createTranscriptHub } from '../server/transcripts.mjs';

test('JSONL tailer handles partial lines, multi-line chunks, >256KB lines, missing files, truncation, and rotation', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'agdeck-tailer-'));
  const file = path.join(tmp, 'log.jsonl');
  const received = [];
  let resets = 0;

  const tailer = createJsonlTailer({
    file,
    pollOnly: false,
    debounceMs: 20,
    pollFastMs: 200,
    pollSlowMs: 200,
    onLines: async lines => {
      for (const l of lines) received.push({ ...l, parsed: JSON.parse(l.text) });
    },
    onReset: async () => { resets += 1; }
  });

  try {
    // 1. Missing file initially
    await tailer.read();
    assert.equal(received.length, 0);

    // 2. Partial line (no newline yet)
    await fsp.writeFile(file, '{"n":1,"msg":"hel');
    await tailer.read();
    assert.equal(received.length, 0);

    // 3. Complete partial line + second line in same write
    await fsp.appendFile(file, 'lo"}\n{"n":2,"msg":"world"}\n');
    await tailer.read();
    assert.equal(received.length, 2);
    assert.equal(received[0].parsed.n, 1);
    assert.equal(received[1].parsed.n, 2);
    assert.equal(received[0].offset, 0);
    assert.ok(received[1].offset > 0);

    // 4. Line > 256 KB
    const bigStr = 'X'.repeat(320 * 1024);
    await fsp.appendFile(file, JSON.stringify({ n: 3, big: bigStr }) + '\n');
    await tailer.read();
    assert.equal(received.length, 3);
    assert.equal(received[2].parsed.big.length, 320 * 1024);

    // 5. Truncation triggers reset and re-reads from 0
    await fsp.writeFile(file, '{"n":4}\n');
    await tailer.read();
    assert.equal(resets, 1);
    assert.equal(received[received.length - 1].parsed.n, 4);

    // 6. Rotation (new inode with larger content) triggers reset
    const file2 = path.join(tmp, 'log.jsonl.new');
    await fsp.writeFile(file2, '{"n":5}\n{"n":6}\n');
    await fsp.rename(file2, file);
    await tailer.read();
    assert.equal(resets, 2);
    assert.equal(received[received.length - 1].parsed.n, 6);

    // 7. 1000 lines rapid burst via fs.watch debounce
    await fsp.truncate(file, 0);
    await tailer.read();
    received.length = 0;
    let bulk = '';
    for (let i = 0; i < 1000; i++) bulk += JSON.stringify({ seq: i }) + '\n';
    await fsp.appendFile(file, bulk);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && received.length < 1000) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(received.length, 1000);
    assert.equal(received[999].parsed.seq, 999);
  } finally {
    tailer.stop();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('TranscriptHub persists cache and resumes cleanly from saved offset', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'agdeck-hub-resume-'));
  const claudeHome = path.join(tmp, 'claude');
  const projDir = path.join(claudeHome, 'projects', 'demo');
  const stateDir = path.join(tmp, 'state');
  await fsp.mkdir(projDir, { recursive: true });
  await fsp.mkdir(stateDir, { recursive: true });

  const nativeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const jsonl = path.join(projDir, nativeId + '.jsonl');
  const lines1 = [
    { type: 'user', uuid: 'u1', timestamp: '2026-12-06T10:00:00Z', cwd: '/home/user/demo', sessionId: nativeId, message: { role: 'user', content: 'Hallo' } },
    { type: 'assistant', uuid: 'a1', timestamp: '2026-12-06T10:00:01Z', cwd: '/home/user/demo', sessionId: nativeId, message: { id: 'm1', role: 'assistant', model: 'claude-opus', content: [{ type: 'text', text: 'Erste Antwort' }] } }
  ];
  await fsp.writeFile(jsonl, lines1.map(x => JSON.stringify(x)).join('\n') + '\n');

  const sess = { id: 'sess-1', agent: 'claude', cwd: '/home/user/demo', created: 0, nativeId };

  const blobs1 = createBlobStore({ stateDir, cleanupIntervalMs: 0 });
  const hub1 = createTranscriptHub({ STATE: stateDir, HOME: tmp, blobStore: blobs1, env: { ...process.env, DECK_CLAUDE_HOME: claudeHome }, pollOnly: true });
  await hub1.attach(sess);
  const p1 = hub1.page(sess, { limit: 80 });
  assert.equal(p1.items.length, 2);
  hub1.detach(sess.id); // flushes chat-cache/<id>.json
  hub1.stop();

  // Append a new turn while hub is offline
  const lines2 = [
    { type: 'user', uuid: 'u2', timestamp: '2026-12-06T10:01:00Z', cwd: '/home/user/demo', sessionId: nativeId, message: { role: 'user', content: 'Zweite Frage' } },
    { type: 'assistant', uuid: 'a2', timestamp: '2026-12-06T10:01:01Z', cwd: '/home/user/demo', sessionId: nativeId, message: { id: 'm2', role: 'assistant', model: 'claude-opus', content: [{ type: 'text', text: 'Zweite Antwort' }] } }
  ];
  await fsp.appendFile(jsonl, lines2.map(x => JSON.stringify(x)).join('\n') + '\n');

  const logs = [];
  const blobs2 = createBlobStore({ stateDir, cleanupIntervalMs: 0 });
  const hub2 = createTranscriptHub({
    STATE: stateDir,
    HOME: tmp,
    log: m => logs.push(m),
    blobStore: blobs2,
    env: { ...process.env, DECK_CLAUDE_HOME: claudeHome },
    pollOnly: true
  });
  await hub2.attach({ ...sess });
  const p2 = hub2.page(sess, { limit: 80 });
  assert.equal(p2.items.length, 4);
  assert.deepEqual(p2.items.map(x => x.text), ['Hallo', 'Erste Antwort', 'Zweite Frage', 'Zweite Antwort']);
  assert.equal(logs.some(l => l.includes('resume at offset')), true);
  hub2.stop();

  await fsp.rm(tmp, { recursive: true, force: true });
});
