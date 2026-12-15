import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { codexAdapter } from '../server/adapters/codex.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_FILE = path.join(HERE, 'fixtures/codex/rollout-sample.jsonl');

function pushFixture(file) {
  const parser = codexAdapter.createParser({ cwd: '/workspace/demo', homeDir: '/home/tester' });
  const raw = fs.readFileSync(file, 'utf8');
  const items = new Map();
  const meta = {};
  const imageOps = [];
  const turnEnds = [];
  let off = 0;
  for (const line of raw.split('\n')) {
    const len = Buffer.byteLength(line + '\n', 'utf8');
    if (line.trim()) {
      const rec = JSON.parse(line);
      const ops = parser.push(rec, { offset: off, length: len });
      for (const op of ops) {
        if (op.op === 'upsert') items.set(op.item.id, op.item);
        else if (op.op === 'meta') Object.assign(meta, op.patch);
        else if (op.op === 'image-paths') imageOps.push(op);
        else if (op.op === 'turn-end') turnEnds.push(op);
      }
    }
    off += len;
  }
  return { list: [...items.values()].sort((a, b) => a.order - b.order), meta, imageOps, turnEnds };
}

test('Codex adapter parses rollout JSONL, pairs apply_patch diff & exec_command, strips wrappers', async () => {
  const { list, meta, imageOps, turnEnds } = pushFixture(FIXTURE_FILE);

  assert.equal(meta.model, 'gpt-5.3-codex');
  assert.equal(meta.modelProvider, 'openai');
  assert.equal(meta.usage.totalTokens, 1305);

  const users = list.filter(x => x.kind === 'user');
  assert.equal(users.length, 1);
  assert.equal(users[0].text, 'Bitte pruefe die Tests und patche app.js');
  assert.equal(users[0].attachments.length, 1);
  assert.equal(users[0].attachments[0].path, '/workspace/demo/screen.png');
  assert.ok(imageOps.some(op => op.paths.includes('/workspace/demo/screen.png')));

  const thinkings = list.filter(x => x.kind === 'thinking');
  assert.equal(thinkings.length, 1);
  assert.match(thinkings[0].text, /Analysiere Tests/);

  const shTool = list.find(x => x.id === 'call_sh1');
  assert.ok(shTool);
  assert.equal(shTool.tool.kind, 'shell');
  assert.equal(shTool.tool.status, 'ok');
  assert.equal(shTool.tool.durationMs, 420);
  assert.match(shTool.tool.preview, /All 12 tests passed/);

  const patchTool = list.find(x => x.id === 'call_patch1');
  assert.ok(patchTool);
  assert.equal(patchTool.tool.kind, 'edit');
  assert.equal(patchTool.tool.file, 'src/app.js');
  assert.equal(patchTool.tool.status, 'ok');
  assert.deepEqual(patchTool.tool.stat, { added: 1, removed: 1 });
  assert.equal(patchTool.tool.diff.length, 1);
  assert.deepEqual(patchTool.tool.diff[0].lines, [' line1', '-oldVal()', '+newVal()', ' line3']);

  const failTool = list.find(x => x.id === 'call_fail1');
  assert.equal(failTool.tool.status, 'error');

  const aborted = list.find(x => x.kind === 'system' && x.meta?.subtype === 'interrupted');
  assert.ok(aborted);
  assert.equal(turnEnds.length, 2);

  // loadFull returns full command output & raw JSON
  const fullSh = await codexAdapter.loadFull(FIXTURE_FILE, shTool);
  assert.match(fullSh.tool.fullOutput, /All 12 tests passed/);
  assert.match(fullSh.raw, /exec_command/);
});

test('Codex adapter locate & listCandidates support read-only state_5.sqlite and JSONL fallback', async t => {
  const codexHome = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'cx-home-'));
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));

  const sessDir = path.join(codexHome, 'sessions/2026/12/06');
  fs.mkdirSync(sessDir, { recursive: true });
  const rolloutDst = path.join(sessDir, 'rollout-2026-12-06T12-00-00-019a0000-0000-7000-8000-000000000001.jsonl');
  fs.copyFileSync(FIXTURE_FILE, rolloutDst);

  const dbPath = path.join(codexHome, 'state_5.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      source TEXT NOT NULL,
      model_provider TEXT NOT NULL,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL
    );
  `);
  const nowSec = Math.floor(Date.now() / 1000);
  db.prepare('INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('019a0000-0000-7000-8000-000000000001', rolloutDst, nowSec, nowSec, 'cli', 'openai', '/workspace/demo', 'Codex Test');
  db.close();

  const env = { ...process.env, DECK_CODEX_HOME: codexHome };
  const located = await codexAdapter.locate({ agent: 'codex', nativeId: '019a0000-0000-7000-8000-000000000001' }, env);
  assert.equal(located.kind, 'jsonl');
  assert.equal(located.file, rolloutDst);
  assert.equal(located.meta.title, 'Codex Test');

  const cands = await codexAdapter.listCandidates('/workspace/demo', Date.now() - 60000, env);
  assert.equal(cands.length, 1);
  assert.equal(cands[0].id, '019a0000-0000-7000-8000-000000000001');
  assert.match(cands[0].firstPrompt, /Bitte pruefe die Tests/);

  // Removing sqlite forces recursive sessions/ fallback
  fs.rmSync(dbPath);
  const locatedFallback = await codexAdapter.locate({ agent: 'codex', nativeId: '019a0000-0000-7000-8000-000000000001' }, env);
  assert.equal(locatedFallback.file, rolloutDst);
  const candsFallback = await codexAdapter.listCandidates('/workspace/demo', Date.now() - 60000, env);
  assert.equal(candsFallback.length, 1);
});
