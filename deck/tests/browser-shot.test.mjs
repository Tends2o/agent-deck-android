import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DECK_ROOT = path.resolve(HERE, '..');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 18999;
      srv.close(() => resolve(port));
    });
  });
}

function loadI18nAndSelect() {
  const i18nSrc = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/i18n.js'), 'utf8');
  const selectSrc = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/chat/chat-select.js'), 'utf8');
  const mem = new Map();
  const ctx = {
    Map, Set, Array, Object, Number, String, Boolean, Math, Date, JSON, RegExp, encodeURIComponent,
    navigator: { language: 'de-DE' },
    localStorage: {
      getItem: k => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => { mem.set(k, String(v)); },
      removeItem: k => { mem.delete(k); }
    },
    clearTimeout,
    setTimeout,
    window: {},
    DeckApp: {}
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(i18nSrc, ctx);
  ctx.DeckI18n.setLang('de');
  ctx.DeckApp = {
    t: (k, vars) => ctx.DeckI18n.t(k, vars),
    getCurrent: () => ({ id: 'sess-1' }),
    composer: { syncState: () => {}, insertText: () => {}, hasText: () => false },
    toast: () => {}
  };
  ctx.DeckChat = { isActiveForCurrent: () => true };
  vm.runInContext(selectSrc, ctx);
  return { select: ctx.DeckChat.select, mem };
}

test('chat-select formats quote, line, and image markers accurately and clears on consumeForSend', () => {
  const { select, mem } = loadI18nAndSelect();

  const q = select.add('sess-1', {
    kind: 'quote',
    itemId: 'item-1',
    quote: 'Antworttext hier',
    note: 'Bitte kürzer'
  });
  assert.ok(q?.id);

  select.add('sess-1', {
    kind: 'line',
    file: 'src/app.js',
    line: 42,
    source: 'diff',
    note: 'Edge case prüfen'
  });

  select.add('sess-1', {
    kind: 'image',
    imagePath: '/work/uploads/annotiert-20261206-1412.png',
    markers: [
      { num: 1, note: 'Button zu klein' },
      { num: 2, note: 'Abstand falsch' }
    ]
  });

  const block = select.formatBlock('sess-1');
  assert.match(block, /^\[Anmerkungen\]/);
  assert.match(block, /1\. Zu „Antworttext hier“: Bitte kürzer/);
  assert.match(block, /2\. src\/app\.js Zeile 42 \(Diff\): Edge case prüfen/);
  assert.match(block, /3\. Bild \/work\/uploads\/annotiert-20261206-1412\.png \(Markierungen: ① "Button zu klein", ② "Abstand falsch"\)/);

  // Auto-include toggle & update/remove
  assert.equal(select.hasAutoPending('sess-1'), true);
  select.setAutoInclude(false);
  assert.equal(select.hasAutoPending('sess-1'), false);
  select.setAutoInclude(true);
  assert.equal(select.hasAutoPending('sess-1'), true);

  assert.equal(select.update('sess-1', q.id, { note: 'Aktualisiert' }), true);
  assert.match(select.formatBlock('sess-1'), /Aktualisiert/);

  const consumed = select.consumeForSend('sess-1');
  assert.match(consumed, /\[Anmerkungen\]/);
  assert.equal(select.list('sess-1').length, 0);
  assert.equal(mem.has('deck-annots-sess-1'), false);
});

// Minimal 3x2 JPEG with SOF0 frame header
const MIN_JPEG = Buffer.from([
  0xff, 0xd8,
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x02, 0x00, 0x03, 0x01, 0x01, 0x11, 0x00,
  0xff, 0xd9
]);

test('POST /api/sessions/:id/browser-shot returns 503 offline and 201 + blob when mock bridge responds', async t => {
  const tmpBase = process.env.TMPDIR || os.tmpdir();
  const stateDir = fs.mkdtempSync(path.join(tmpBase, 'deck-bshot-state-'));
  const workDir = fs.mkdtempSync(path.join(tmpBase, 'deck-bshot-cwd-'));
  const token = 'testtoken-' + crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(stateDir, 'local-token'), token, { mode: 0o600 });

  const port = await findFreePort();
  const previewPort = await findFreePort();
  const tmuxSock = 'agentendeck-test-' + process.pid + '-' + Date.now();

  const child = spawn(process.execPath, [path.join(DECK_ROOT, 'server/server.mjs')], {
    env: {
      ...process.env,
      DECK_STATE: stateDir,
      DECK_TOKEN: token,
      DECK_PORT: String(port),
      DECK_PREVIEW_PORT: String(previewPort),
      DECK_TMUX_SOCKET: tmuxSock,
      DECK_NO_USAGE: '1',
      DECK_LANG: 'en'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let mockBridge = null;
  let sessionId = null;

  t.after(async () => {
    try { mockBridge?.close(); } catch {}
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
      await new Promise(r => setTimeout(r, 400));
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
  const deadline = performance.now() + 8000;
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

  // Create isolated shell session
  const cr = await fetch(`${base}/sessions`, {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent: 'shell', cwd: workDir, title: 'Shot Test' })
  });
  assert.equal(cr.status, 201, await cr.clone().text().catch(() => ''));
  const created = await cr.json();
  sessionId = created.id;

  // 1. Offline behavior -> 503 with localized error
  const offRes = await fetch(`${base}/sessions/${encodeURIComponent(sessionId)}/browser-shot`, {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ full: false })
  });
  assert.equal(offRes.status, 503);
  const offJson = await offRes.json();
  assert.match(String(offJson.error || ''), /browser is not open/i);

  // 2. Online mock bridge -> 201, stored file, blob hash, dimensions, forwarded fullPage
  let bridgeShotReq = null;
  mockBridge = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401);
      res.end('{}');
      return;
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.method === 'POST' && req.url === '/screenshot') {
        bridgeShotReq = body;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, format: 'jpeg', data: MIN_JPEG.toString('base64') }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise(resolve => mockBridge.listen(0, '127.0.0.1', resolve));
  const bridgePort = mockBridge.address().port;
  fs.writeFileSync(
    path.join(stateDir, 'native-browser.json'),
    JSON.stringify({ port: bridgePort, pid: process.pid }),
    { mode: 0o600 }
  );

  const okRes = await fetch(`${base}/sessions/${encodeURIComponent(sessionId)}/browser-shot`, {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fullPage: true })
  });
  assert.equal(okRes.status, 201);
  const shot = await okRes.json();
  assert.match(shot.name, /^browser-.*\.jpg$/);
  assert.equal(shot.mime, 'image/jpeg');
  assert.equal(shot.size, MIN_JPEG.length);
  assert.equal(shot.w, 3);
  assert.equal(shot.h, 2);
  assert.match(shot.blob, /^[0-9a-f]{40}$/);
  assert.equal(fs.existsSync(shot.path), true);
  assert.deepEqual(fs.readFileSync(shot.path), MIN_JPEG);
  assert.deepEqual(bridgeShotReq, { format: 'jpeg', fullPage: true });

  const blobRes = await fetch(`${base}/sessions/${encodeURIComponent(sessionId)}/chat/blob/${shot.blob}`, {
    headers: authHdr
  });
  assert.equal(blobRes.status, 200);
  const blobBuf = Buffer.from(await blobRes.arrayBuffer());
  assert.deepEqual(blobBuf, MIN_JPEG);
});
