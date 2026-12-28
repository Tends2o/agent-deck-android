import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const DECK = path.resolve(import.meta.dirname, '..'),
  port = 18930 + (process.pid % 40),
  base = `http://127.0.0.1:${port}`,
  token = 'boot-' + 'z'.repeat(40);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-boot-'));
const server = spawn(process.execPath, [DECK + '/server/server.mjs'], {
  env: {
    ...process.env,
    DECK_PORT: String(port),
    DECK_PREVIEW_PORT: String(port + 50),
    DECK_STATE: root,
    DECK_TOKEN: token,
    DECK_TMUX_SOCKET: 'deckboot' + process.pid,
    DECK_NO_USAGE: '1',
    DECK_NO_BRAIN: '1',
    DECK_CLAUDE_HOME: root + '/claude'
  },
  stdio: 'ignore'
});
after(async () => {
  const gone = new Promise(r => server.once('exit', r));
  server.kill('SIGTERM');
  await gone;
  fs.rmSync(root, { recursive: true, force: true });
});
const get = (p, headers = {}) => fetch(base + p, { headers: { Authorization: 'Bearer ' + token, ...headers } });
for (let i = 0; i < 100; i++) {
  try {
    if ((await fetch(base + '/health')).ok) break;
  } catch {}
  await new Promise(r => setTimeout(r, 50));
}

test('Start: eine Antwort für den ersten Bildschirm, ohne Geheimnisse', async () => {
  assert.equal((await fetch(base + '/api/boot')).status, 401);
  const t0 = performance.now(),
    b = await (await get('/api/boot')).json(),
    ms = performance.now() - t0;
  assert.deepEqual(Object.keys(b), ['config', 'settings', 'sessions', 'projects']);
  assert.deepEqual(b.config, await (await get('/api/config')).json());
  assert.deepEqual(b.settings, await (await get('/api/settings')).json());
  assert.deepEqual(b.projects, await (await get('/api/projects')).json());
  assert.ok(Array.isArray(b.sessions));
  assert.ok(!JSON.stringify(b).includes(token));
  assert.ok(ms < 500, ms + ' ms');
});

test('Dateien der Oberfläche: mit Fassung für immer, sonst mit Prüfung', async () => {
  const html = await (await fetch(base + '/')).text(),
    v = html.match(/app\.js\?v=([^"]+)/)[1];
  assert.ok(html.includes('vendor/xterm.js?v=' + v), 'auch fremde Teile tragen die Fassung');
  assert.match((await fetch(`${base}/app.js?v=${v}`)).headers.get('cache-control'), /immutable/);
  const plain = await fetch(base + '/app.js'),
    etag = plain.headers.get('etag');
  assert.equal(plain.headers.get('cache-control'), 'no-cache');
  await plain.arrayBuffer();
  assert.equal((await fetch(base + '/app.js', { headers: { 'if-none-match': etag } })).status, 304);
  assert.match((await fetch(`${base}/app.js?v=alt`)).headers.get('cache-control'), /no-cache/);
});

test('Lokale Modelle: Verwaltung mit dem Schlüssel der App, Programme mit dem eigenen', async () => {
  assert.equal((await fetch(base + '/api/local')).status, 401);
  const v = await (await get('/api/local')).json();
  assert.deepEqual([v.models, v.engines.map(e => e.id).sort()], [[], ['llama', 'sherpa']]);
  const { key } = await (await get('/api/local/key')).json(),
    ask = h => fetch(base + '/local/v1/models', { headers: h }).then(r => r.status);
  assert.deepEqual(
    [
      await ask({}),
      await ask({ Authorization: 'Bearer ' + token }),
      await ask({ Authorization: 'Bearer ' + key }),
      await ask({ 'x-api-key': key }),
      await ask({ 'x-api-key': key, Origin: 'https://boese.example' })
    ],
    [401, 401, 200, 200, 403]
  );
  assert.equal(
    (await fetch(base + '/api/local', { headers: { Authorization: 'Bearer ' + key } })).status,
    401,
    'der Modellschlüssel öffnet die App nicht'
  );
});
