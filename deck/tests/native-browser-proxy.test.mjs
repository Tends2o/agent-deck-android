import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { createNativeBrowserProxy } from '../server/native-browser-proxy.mjs';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(HERE, '../server/deck-browser-cli.mjs');

function runCli(args, env) {
  return execFileAsync(process.execPath, [CLI_PATH, ...args], { env, timeout: 10000 })
    .then(r => ({ code: 0, stdout: r.stdout, stderr: r.stderr }))
    .catch(err => ({
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || err.message || ''
    }));
}

test('native-browser-proxy & deck-browser-cli end-to-end protocol, auth, exit codes, and offline fallback', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-'));
  const token = '0123456789abcdef0123456789abcdef0123456789abcdef';
  const sockPath = path.join(tmpDir, 'b.sock');
  const recorded = [];
  let modeBehavior = 'normal';

  const mockBridge = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', error: 'bad token' }));
      return;
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      const urlPath = (req.url || '/').split('?')[0];
      recorded.push({ method: req.method, path: urlPath, body });

      if (modeBehavior === 'aborted') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'ABORTED_BY_USER', error: 'Nutzer hat STOPP gedrückt.' }));
        return;
      }
      if (modeBehavior === 'checkout_blocked') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'CHECKOUT_BLOCKED', error: 'Finaler Kaufbutton blockiert.' }));
        return;
      }

      const okJson = obj => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      switch (`${req.method} ${urlPath}`) {
        case 'GET /status':
          return okJson({
            running: true, backend: 'native-webview', nativeConnected: true,
            mode: 'mobile', viewport: { width: 412, height: 820 },
            url: 'https://example.org', title: 'Example', tabsCount: 1, blocked: false, handoffActive: false
          });
        case 'POST /start':
          return okJson({
            running: true, backend: 'native-webview', nativeConnected: true,
            mode: body.mode || 'mobile', viewport: { width: 412, height: 820 }
          });
        case 'POST /goto':
          return okJson({ ok: true, url: body.url, title: 'Shop Page' });
        case 'POST /snapshot':
          return okJson({
            ok: true, url: 'https://example.org/login', title: 'Login',
            mode: 'mobile', viewport: { width: 412, height: 820 },
            scroll: { y: 100, height: 1200 }, captchaHint: true, totalFound: 2,
            elements: [
              { ref: 'e1', tag: 'input', type: 'text', label: 'E-Mail', inView: true },
              { ref: 'e2', tag: 'button', text: 'Anmelden', inView: true }
            ],
            text: 'Bitte einloggen'
          });
        case 'POST /click':
          return okJson({ ok: true, clicked: body.target || `${body.x},${body.y}`, x: 50, y: 120, url: 'https://example.org/next' });
        case 'POST /type':
          return okJson({ ok: true, url: 'https://example.org/next' });
        case 'POST /select':
          return okJson({ ok: true, value: 'DE', label: 'Deutschland' });
        case 'POST /key':
          return okJson({ ok: true, key: body.key });
        case 'POST /scroll':
          return okJson({ ok: true, url: 'https://example.org/next' });
        case 'POST /wait':
          return okJson({ ok: true, waitedMs: body.ms });
        case 'POST /wait-for':
          return okJson({ ok: true, matched: 'text', query: body.query });
        case 'POST /nav':
          return okJson({ ok: true, url: `https://example.org/${body.action}` });
        case 'GET /tabs':
          return okJson({ ok: true, tabs: [{ index: 0, id: 't1', title: 'Example', url: 'https://example.org', active: true }] });
        case 'POST /tabs/new':
          return okJson({ ok: true, tabId: 't2', url: body.url });
        case 'POST /tabs/switch':
          return okJson({ ok: true, tabId: 't1', url: 'https://example.org' });
        case 'POST /tabs/close':
          return okJson({ ok: true, tabId: 't1' });
        case 'POST /mode':
          return okJson({ ok: true, mode: body.mode, viewport: { width: 1024, height: 700 } });
        case 'POST /screenshot':
          return okJson({ ok: true, format: body.format, data: Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]).toString('base64') });
        case 'POST /eval':
          return okJson({ ok: true, value: 42 });
        case 'POST /handoff':
          return okJson({ ok: true, resumed: true, handoffReason: body.reason });
        case 'POST /stop':
          return okJson({ ok: true });
        case 'POST /close':
          return okJson({ ok: true });
        default:
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND', error: 'unknown' }));
      }
    });
  });

  await new Promise(resolve => mockBridge.listen(0, '127.0.0.1', resolve));
  const { port } = mockBridge.address();
  fs.writeFileSync(path.join(tmpDir, 'native-browser.json'), JSON.stringify({ port, pid: process.pid }), { mode: 0o600 });

  const statusEvents = [];
  const proxy = createNativeBrowserProxy({
    stateDir: tmpDir,
    socketPath: sockPath,
    token,
    onStatus: st => statusEvents.push(st)
  });

  t.after(() => {
    proxy.shutdownSync();
    mockBridge.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const env = { ...process.env, DECK_STATE: tmpDir, DECK_BROWSER_SOCK: sockPath };

  // 1. status & start
  let r = await runCli(['status'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).backend, 'native-webview');

  r = await runCli(['start', '--mobile'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).mode, 'mobile');

  // 2. goto & snapshot (including captchaHint warning)
  r = await runCli(['goto', 'https://example.org', '--wait', 'idle'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Shop Page/);

  r = await runCli(['snapshot', '--max', '50', '--text', '500', '--all'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /WARNUNG:.*CAPTCHA/);
  assert.match(r.stdout, /\[e1\]/);

  // 3. click, type, select, key, scroll, wait, wait-for
  assert.equal((await runCli(['click', 'e2', '--double'], env)).code, 0);
  assert.equal((await runCli(['type', 'e1', 'hello world', '--clear', '--submit'], env)).code, 0);
  r = await runCli(['select', '#country', 'Deutschland'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Deutschland \(DE\)/);
  assert.equal((await runCli(['key', 'Enter'], env)).code, 0);
  assert.equal((await runCli(['scroll', 'down'], env)).code, 0);
  assert.equal((await runCli(['wait', '100'], env)).code, 0);
  assert.equal((await runCli(['wait-for', 'Bestellung', '--timeout', '1000'], env)).code, 0);

  // 4. nav, tabs, mode, eval, handoff
  for (const act of ['back', 'forward', 'reload']) {
    assert.equal((await runCli([act], env)).code, 0);
  }
  assert.match((await runCli(['tabs'], env)).stdout, /\[0\] t1/);
  assert.match((await runCli(['newtab', 'https://berrybase.de'], env)).stdout, /t2/);
  assert.match((await runCli(['switchtab', '0'], env)).stdout, /t1/);
  assert.match((await runCli(['closetab', '1'], env)).stdout, /t1/);
  assert.match((await runCli(['mode', 'desktop'], env)).stdout, /1024x700/);
  assert.equal((await runCli(['eval', '40 + 2'], env)).stdout.trim(), '42');
  assert.match((await runCli(['handoff', 'Bitte einloggen'], env)).stdout, /Freigabe durch Nutzer erhalten/);

  // 5. screenshot writes real decoded bytes
  const shotOut = path.join(tmpDir, 'shot.jpg');
  r = await runCli(['screenshot', shotOut, '--full'], env);
  assert.equal(r.code, 0, r.stderr);
  const bytes = fs.readFileSync(shotOut);
  assert.deepEqual([...bytes], [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]);

  // 6. stop & close
  assert.equal((await runCli(['stop'], env)).code, 0);
  assert.equal((await runCli(['close'], env)).code, 0);

  // 7. Exit-Code 42 on ABORTED_BY_USER & Exit-Code 43 on CHECKOUT_BLOCKED
  modeBehavior = 'aborted';
  r = await runCli(['click', 'e2'], env);
  assert.equal(r.code, 42);

  modeBehavior = 'checkout_blocked';
  r = await runCli(['click', 'e2'], env);
  assert.equal(r.code, 43);

  // 8. Push event hook
  modeBehavior = 'normal';
  proxy.setNativeStatus({ running: true, handoffActive: true, handoffReason: 'Login' });
  assert.equal(statusEvents.length, 1);
  assert.equal((await proxy.forward('POST', '/stop', {})).ok !== false, true);

  // 9. Offline behavior when native-browser.json is absent
  fs.rmSync(path.join(tmpDir, 'native-browser.json'), { force: true });
  r = await runCli(['status'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).running, false);

  r = await runCli(['goto', 'https://example.org'], env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /nicht aktiv/i);
  assert.ok(recorded.length >= 20);
});
