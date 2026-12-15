import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { antigravityAdapter } from '../server/adapters/antigravity.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_TRANSCRIPT = path.join(HERE, 'fixtures/antigravity/transcript-sample.jsonl');
const FIXTURE_FULL = path.join(HERE, 'fixtures/antigravity/transcript_full-sample.jsonl');

test('Antigravity adapter parses USER_INPUT, PLANNER_RESPONSE, GENERIC pairing, brain image filtering, and loadFull from transcript_full.jsonl', async t => {
  const agyHome = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'agy-home-'));
  t.after(() => fs.rmSync(agyHome, { recursive: true, force: true }));

  const convId = 'agy-conv-123456';
  const logsDir = path.join(agyHome, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const trFile = path.join(logsDir, 'transcript.jsonl');
  const fullFile = path.join(logsDir, 'transcript_full.jsonl');
  fs.copyFileSync(FIXTURE_TRANSCRIPT, trFile);
  fs.copyFileSync(FIXTURE_FULL, fullFile);

  const dbPath = path.join(agyHome, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      last_modified_time TEXT,
      workspace_uris TEXT,
      step_count INTEGER,
      parent_conversation_id TEXT
    );
  `);
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(convId, 'Chart Task', 'Zeige Status', new Date().toISOString(), JSON.stringify(['file:///workspace/demo']), 6, '');
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('sub-child-1', 'Subagent', '', new Date().toISOString(), JSON.stringify(['file:///workspace/demo']), 2, convId);
  db.close();

  const env = { ...process.env, DECK_ANTIGRAVITY_HOME: agyHome };
  const located = await antigravityAdapter.locate({ agent: 'antigravity', nativeId: convId }, env);
  assert.equal(located.file, trFile);
  assert.equal(located.meta.title, 'Chart Task');

  const cands = await antigravityAdapter.listCandidates('/workspace/demo', Date.now() - 60000, env);
  assert.equal(cands.length, 1);
  assert.equal(cands[0].id, convId);

  const parser = antigravityAdapter.createParser({ cwd: '/workspace/demo', homeDir: '/home/tester' });
  const items = new Map();
  const imageOps = [];
  let off = 0;
  for (const line of fs.readFileSync(trFile, 'utf8').split('\n')) {
    const len = Buffer.byteLength(line + '\n', 'utf8');
    if (line.trim()) {
      for (const op of parser.push(JSON.parse(line), { offset: off, length: len })) {
        if (op.op === 'upsert') items.set(op.item.id, op.item);
        else if (op.op === 'image-paths') imageOps.push(op);
      }
    }
    off += len;
  }

  const list = [...items.values()].sort((a, b) => a.order - b.order);
  const user = list.find(x => x.kind === 'user');
  assert.equal(user.text, 'Zeige Status und Chart');

  const think = list.find(x => x.kind === 'thinking');
  assert.equal(think.text, 'Ich lese zuerst README.md.');

  const readTool = list.find(x => x.kind === 'tool');
  assert.equal(readTool.tool.kind, 'read');
  assert.equal(readTool.tool.status, 'ok');
  assert.equal(readTool.tool.truncated, true);
  assert.match(readTool.tool.preview, /Kurzvorschau/);

  const fullTool = await antigravityAdapter.loadFull(trFile, readTool);
  assert.match(fullTool.tool.fullOutput, /transcript_full\.jsonl/);

  const allPaths = imageOps.flatMap(op => op.paths);
  assert.equal(allPaths.includes('/home/tester/demo/out/chart.png'), true);
  assert.equal(allPaths.some(p => p.includes('.system_generated')), false);

  const errItem = list.find(x => x.kind === 'system' && x.meta?.subtype === 'error');
  assert.equal(errItem.text, 'Temporärer Netzwerkfehler');
});

test('Antigravity adapter parses voice_chats JSON, keeps RUNNING GENERIC tools pending, and strips metadata wrapper tags', async t => {
  const agyHome = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'agy-voice-'));
  t.after(() => fs.rmSync(agyHome, { recursive: true, force: true }));

  const convId = 'agy-voice-conv-1';
  const logsDir = path.join(agyHome, 'brain', convId, '.system_generated', 'logs');
  const vcDir = path.join(agyHome, 'voice_chats');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(vcDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), '');

  const vcFile = path.join(vcDir, `${convId}.json`);
  fs.writeFileSync(vcFile, JSON.stringify({
    chats: [
      {
        startedAt: '2026-12-15T10:00:00.000Z',
        endedAt: '2026-12-15T10:01:00.000Z',
        lines: [
          { role: 'ROLE_USER', text: 'Hallo Antigravity, wie ist der Stand?' },
          { role: 'ROLE_VOICE', text: 'Alles läuft sauber!' }
        ]
      }
    ]
  }));

  const env = { ...process.env, DECK_ANTIGRAVITY_HOME: agyHome };
  const located = await antigravityAdapter.locate({ agent: 'antigravity', nativeId: convId }, env);
  assert.equal(located.voiceChatsFile, vcFile);

  const vItems = antigravityAdapter.parseVoiceChats(vcFile);
  assert.equal(vItems.length, 2);
  assert.equal(vItems[0].kind, 'user');
  assert.equal(vItems[0].meta?.voice, true);
  assert.equal(vItems[0].text, 'Hallo Antigravity, wie ist der Stand?');
  assert.equal(vItems[1].kind, 'assistant');
  assert.equal(vItems[1].meta?.voice, true);
  assert.equal(vItems[1].text, 'Alles läuft sauber!');

  // RUNNING status must NOT shift pendingQueue prematurely; CANCELED marks interrupted
  const parser = antigravityAdapter.createParser({ cwd: '/workspace/demo', homeDir: '/home/tester' });
  const items = new Map();
  const feed = (rec, offset) => {
    for (const op of parser.push(rec, { offset, length: 50 })) {
      if (op.op === 'upsert') items.set(op.item.id, op.item);
    }
  };
  feed({
    step_index: 1,
    type: 'USER_INPUT',
    created_at: '2026-12-15T10:00:00Z',
    content: '<ADDITIONAL_METADATA>foo</ADDITIONAL_METADATA><USER_SETTINGS_CHANGE>bar</USER_SETTINGS_CHANGE>Starte Check'
  }, 0);
  const userItem = [...items.values()].find(x => x.kind === 'user');
  assert.equal(userItem.text, 'Starte Check');

  feed({
    step_index: 2,
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-15T10:00:01Z',
    tool_calls: [{ id: 'tc-1', name: 'run_command', args: { CommandLine: 'npm test' } }]
  }, 100);
  const tc1 = [...items.values()].find(x => x.kind === 'tool' && x.tool?.kind === 'shell');
  assert.ok(tc1);
  feed({
    step_index: 3,
    type: 'GENERIC',
    created_at: '2026-12-15T10:00:02Z',
    status: 'RUNNING',
    content: 'running...'
  }, 200);
  assert.equal(items.get(tc1.id).tool.status, 'pending');

  feed({
    step_index: 4,
    type: 'GENERIC',
    created_at: '2026-12-15T10:00:03Z',
    status: 'DONE',
    content: 'all passed'
  }, 300);
  assert.equal(items.get(tc1.id).tool.status, 'ok');
  assert.match(items.get(tc1.id).tool.preview, /all passed/);

  feed({
    step_index: 5,
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-15T10:00:04Z',
    tool_calls: [{ id: 'tc-2', name: 'run_command', args: { CommandLine: 'sleep 99' } }]
  }, 400);
  const tc2 = [...items.values()].filter(x => x.kind === 'tool' && x.id !== tc1.id)[0];
  assert.ok(tc2);
  feed({
    step_index: 6,
    type: 'GENERIC',
    created_at: '2026-12-15T10:00:05Z',
    status: 'CANCELED',
    content: ''
  }, 500);
  assert.equal(items.get(tc2.id).tool.status, 'interrupted');
});
