import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

import { createTranscriptHub } from '../server/transcripts.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DECK_ROOT = path.resolve(HERE, '..');
const SERVER_PATH = path.join(DECK_ROOT, 'server/server.mjs');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

test('TranscriptHub merges Antigravity voice_chats JSON and refresh() pulls newly appended transcript lines immediately', async t => {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'deck-tr-sync-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const convId = 'conv-sync-1';
  const logsDir = path.join(tmp, 'brain', convId, '.system_generated', 'logs');
  const vcDir = path.join(tmp, 'voice_chats');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(vcDir, { recursive: true });

  const trFile = path.join(logsDir, 'transcript.jsonl');
  const vcFile = path.join(vcDir, `${convId}.json`);
  fs.writeFileSync(trFile, JSON.stringify({
    step_index: 1,
    type: 'USER_INPUT',
    created_at: '2026-12-15T10:00:00.000Z',
    content: 'Erste Textnachricht'
  }) + '\n');

  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const events = [];
  const hub = createTranscriptHub({
    STATE: stateDir,
    HOME: tmp,
    env: { ...process.env, DECK_ANTIGRAVITY_HOME: tmp }
  });
  hub.on('items', (id, items) => events.push({ id, items }));
  t.after(() => hub.stop());

  const session = {
    id: 'sess-sync',
    agent: 'antigravity',
    cwd: tmp,
    nativeId: convId,
    created: Date.now() - 5000,
    rt: { lastPrompt: '' }
  };

  await hub.attach(session);
  const initItems = hub.allItems(session).items;
  assert.equal(initItems.some(i => i.kind === 'user' && i.text === 'Erste Textnachricht'), true);

  // Append a voice chat exchange and a new transcript turn, then call refresh()
  fs.writeFileSync(vcFile, JSON.stringify({
    chats: [
      {
        startedAt: '2026-12-15T10:00:10.000Z',
        endedAt: '2026-12-15T10:00:20.000Z',
        lines: [
          { role: 'ROLE_USER', text: 'Sprachfrage im Live-Modus' },
          { role: 'ROLE_VOICE', text: 'Gesprochene Antwort' }
        ]
      }
    ]
  }));
  fs.appendFileSync(trFile, JSON.stringify({
    step_index: 2,
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-15T10:00:30.000Z',
    content: 'Textantwort aus dem Terminal'
  }) + '\n');

  hub.notePromptSent(session.id, 'Terminal prompt');
  await hub.refresh(session);
  const all = hub.allItems(session).items;

  assert.equal(all.some(i => i.meta?.voice && i.text === 'Sprachfrage im Live-Modus'), true);
  assert.equal(all.some(i => i.meta?.voice && i.text === 'Gesprochene Antwort'), true);
  assert.equal(all.some(i => i.kind === 'assistant' && i.text === 'Textantwort aus dem Terminal'), true);
  assert.ok(events.length >= 1, 'items event should have fired on new transcript/voice items');
});

test('WebSocket view switch Chat -> Terminal sends atomic resized snapshot and chat:resync returns voice state', async t => {
  const port = await getFreePort();
  const previewPort = await getFreePort();
  const stateDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'deck-sync-state-'));
  const workDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'deck-sync-work-'));
  const tmuxSock = `deck-sync-${process.pid}-${Date.now()}`;
  const token = 'sync-test-token-0123456789abcdef0123456789abcdef';
  fs.writeFileSync(path.join(stateDir, 'local-token'), token, { mode: 0o600 });

  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      DECK_PORT: String(port),
      DECK_PREVIEW_PORT: String(previewPort),
      DECK_STATE: stateDir,
      DECK_TOKEN: token,
      DECK_TMUX_SOCKET: tmuxSock,
      DECK_NO_USAGE: '1',
      DECK_LANG: 'en'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let sessionId = null;
  let ws = null;
  t.after(async () => {
    try { ws?.close(); } catch {}
    if (sessionId) {
      try {
        await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sessionId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` }
        });
      } catch {}
    }
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch {}
      await new Promise(r => setTimeout(r, 350));
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    try { execFileSync('tmux', ['-L', tmuxSock, 'kill-server'], { stdio: 'ignore' }); } catch {}
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}/api`;
  const authHdr = { Authorization: `Bearer ${token}` };

  // Wait for server readiness
  const deadline = performance.now() + 10000;
  let ready = false;
  while (performance.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode})`);
    try {
      const r = await fetch(`${base}/sessions`, { headers: authHdr });
      if (r.ok) { ready = true; break; }
    } catch {}
    await new Promise(r => setTimeout(r, 120));
  }
  assert.equal(ready, true, 'server should come ready');

  // Create shell session
  const cr = await fetch(`${base}/sessions`, {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent: 'shell', cwd: workDir, title: 'Sync Test' })
  });
  assert.equal(cr.status, 201);
  const created = await cr.json();
  sessionId = created.id;

  // Connect WS starting in view: 'chat'
  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const msgs = [];
  const waiters = [];
  ws.on('message', raw => {
    const m = JSON.parse(raw.toString('utf8'));
    msgs.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(m)) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve(m);
      }
    }
  });
  const waitFor = (pred, timeoutMs = 5000) => {
    const found = msgs.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS waitFor timeout')), timeoutMs);
      waiters.push({ pred, resolve, timer });
    });
  };

  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'auth', token, clientId: 'sync-cli', view: 'chat', visible: true }));
  await waitFor(m => m.type === 'ready');

  ws.send(JSON.stringify({ type: 'subscribe', id: sessionId }));
  await new Promise(r => setTimeout(r, 200));

  // Send output while in Chat view via paste API
  const marker = 'DECK_SYNC_MARKER_42';
  const pasteRes = await fetch(`${base}/sessions/${encodeURIComponent(sessionId)}/paste`, {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: `echo ${marker}`, enter: true })
  });
  assert.equal(pasteRes.status, 200);
  await new Promise(r => setTimeout(r, 350));

  // Switch view to terminal with explicit cols/rows -> must deliver snapshot containing marker
  msgs.length = 0;
  ws.send(JSON.stringify({ type: 'view', view: 'terminal', drawer: false, cols: 72, rows: 24 }));
  const snap = await waitFor(m => m.type === 'snapshot' && m.sessionId === sessionId);
  assert.match(String(snap.data || ''), new RegExp(marker));

  // Request chat:resync -> returns chat:init with voice field
  msgs.length = 0;
  ws.send(JSON.stringify({ type: 'chat:resync', id: sessionId }));
  const chatInit = await waitFor(m => m.type === 'chat:init' && m.id === sessionId);
  assert.equal(Object.hasOwn(chatInit, 'voice'), true);
});
