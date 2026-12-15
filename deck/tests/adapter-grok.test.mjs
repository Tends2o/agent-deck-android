import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { grokAdapter } from '../server/adapters/grok.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_HISTORY = path.join(HERE, 'fixtures/grok/chat_history-sample.jsonl');
const FIXTURE_SUMMARY = path.join(HERE, 'fixtures/grok/summary-sample.json');

test('Grok adapter parses chat_history.jsonl, summary.json, tool_calls + tool_result, and loadFull', async t => {
  const grokHome = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'gk-home-'));
  t.after(() => fs.rmSync(grokHome, { recursive: true, force: true }));

  const sessId = 'grok-s1';
  const sessDir = path.join(grokHome, 'sessions', '2026-12-06', sessId);
  fs.mkdirSync(sessDir, { recursive: true });
  const histDst = path.join(sessDir, 'chat_history.jsonl');
  const sumDst = path.join(sessDir, 'summary.json');
  fs.copyFileSync(FIXTURE_HISTORY, histDst);
  const sumObj = JSON.parse(fs.readFileSync(FIXTURE_SUMMARY, 'utf8'));
  sumObj.updated_at = Math.floor(Date.now() / 1000);
  fs.writeFileSync(sumDst, JSON.stringify(sumObj));

  const env = { ...process.env, DECK_GROK_HOME: grokHome };
  const located = await grokAdapter.locate({ agent: 'grok', nativeId: sessId }, env);
  assert.equal(located.file, histDst);
  assert.equal(located.meta.model, 'grok-4');
  assert.equal(located.meta.reasoningEffort, 'high');

  const cands = await grokAdapter.listCandidates('/workspace/demo', Date.now() - 60000, env);
  assert.equal(cands.length, 1);
  assert.equal(cands[0].id, sessId);

  const parser = grokAdapter.createParser({ cwd: '/workspace/demo', homeDir: '/home/tester' });
  const items = new Map();
  let off = 0;
  for (const line of fs.readFileSync(histDst, 'utf8').split('\n')) {
    const len = Buffer.byteLength(line + '\n', 'utf8');
    if (line.trim()) {
      for (const op of parser.push(JSON.parse(line), { offset: off, length: len })) {
        if (op.op === 'upsert') items.set(op.item.id, op.item);
      }
    }
    off += len;
  }

  const list = [...items.values()].sort((a, b) => a.order - b.order);
  assert.equal(list.some(x => x.kind === 'system' && x.text === 'System instructions'), false);
  assert.equal(list.find(x => x.kind === 'user').text, 'Liste alle Dateien auf');
  assert.match(list.find(x => x.kind === 'thinking').text, /ls -la/);

  const bashTool = list.find(x => x.id === 'gk_call_1');
  assert.equal(bashTool.tool.kind, 'shell');
  assert.equal(bashTool.tool.status, 'ok');
  assert.match(bashTool.tool.preview, /README\.md/);

  const fullBash = await grokAdapter.loadFull(histDst, bashTool);
  assert.match(fullBash.tool.fullOutput, /src\/app\.js/);
  assert.match(list.find(x => x.kind === 'assistant').text, /Hier sind die gefundenen Dateien/);
});
