import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

function sendJson(res, status, payload) {
  const raw = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(raw),
    'Cache-Control': 'no-store'
  });
  res.end(raw);
}

function readStream(stream, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on('data', c => {
      total += c.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Anfrage zu groß.'), { status: 413, code: 'PAYLOAD_TOO_LARGE' }));
        stream.destroy();
        return;
      }
      chunks.push(c);
    });
    stream.on('end', () => resolve(chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0)));
    stream.on('error', reject);
  });
}

function offlineStatus(prev = null) {
  return {
    ...(prev && typeof prev === 'object' ? prev : {}),
    running: false,
    backend: 'native-webview',
    nativeConnected: false,
    blocked: false,
    agentBusy: false,
    activeOp: '',
    handoffActive: false,
    handoffReason: ''
  };
}

/**
 * Exposes $DECK_STATE/browser.sock (0600) for the deck-browser CLI and forwards
 * requests to the authenticated loopback bridge inside MainActivity (NativeBrowserBridge).
 */
export function createNativeBrowserProxy({ stateDir, socketPath, token, onStatus } = {}) {
  const dir = stateDir || process.cwd();
  const sockPath = socketPath || process.env.DECK_BROWSER_SOCK || path.join(dir, 'browser.sock');
  const discoveryPath = path.join(dir, 'native-browser.json');
  let lastStatus = offlineStatus();

  fs.mkdirSync(path.dirname(sockPath), { recursive: true, mode: 0o700 });
  try { fs.rmSync(sockPath, { force: true }); } catch {}

  function readDiscovery() {
    try {
      const data = JSON.parse(fs.readFileSync(discoveryPath, 'utf8'));
      const port = Number(data?.port);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return { ...data, port };
      }
    } catch {}
    return null;
  }

  function proxyHttp(method, reqUrl, bodyBuf, timeoutMs = 940000) {
    const info = readDiscovery();
    if (!info) {
      return Promise.resolve({
        offline: true,
        status: 503,
        raw: JSON.stringify({
          ok: false,
          code: 'NATIVE_BROWSER_OFFLINE',
          error: 'Nativer Agent-Deck-Browser ist nicht aktiv (App geschlossen oder nicht im Speicher). Bitte Agent Deck öffnen.'
        })
      });
    }
    return new Promise((resolve, reject) => {
      const headers = {
        Authorization: 'Bearer ' + (token || '')
      };
      if (bodyBuf && bodyBuf.length > 0) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        headers['Content-Length'] = Buffer.byteLength(bodyBuf);
      }
      const req = http.request({
        hostname: '127.0.0.1',
        port: info.port,
        path: reqUrl,
        method,
        headers
      }, upstream => {
        const chunks = [];
        upstream.on('data', c => chunks.push(c));
        upstream.on('end', () => {
          resolve({
            offline: false,
            status: upstream.statusCode || 500,
            raw: Buffer.concat(chunks).toString('utf8')
          });
        });
      });
      req.setTimeout(timeoutMs, () => {
        req.destroy(Object.assign(new Error('Zeitüberschreitung bei Browser-Anfrage.'), { code: 'TIMEOUT' }));
      });
      req.on('error', err => {
        if (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET') {
          resolve({
            offline: true,
            status: 503,
            raw: JSON.stringify({
              ok: false,
              code: 'NATIVE_BROWSER_OFFLINE',
              error: 'Nativer Agent-Deck-Browser ist nicht erreichbar. Bitte Agent Deck öffnen.'
            })
          });
        } else {
          reject(err);
        }
      });
      if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
      req.end();
    });
  }

  async function forward(method, reqPath, bodyObj = null, timeoutMs = 940000) {
    const bodyBuf = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : Buffer.alloc(0);
    const res = await proxyHttp(method, reqPath, bodyBuf, timeoutMs);
    let parsed;
    try {
      parsed = JSON.parse(res.raw);
    } catch {
      throw new Error(`Ungültige Antwort vom nativen Browser (HTTP ${res.status})`);
    }
    if (res.status >= 400 || parsed?.ok === false) {
      const err = new Error(parsed?.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = parsed?.code || 'ERROR';
      throw err;
    }
    return parsed;
  }

  async function getStatus() {
    try {
      const st = await forward('GET', '/status', null, 1500);
      if (st && typeof st === 'object') lastStatus = st;
      return st;
    } catch {
      return offlineStatus(lastStatus);
    }
  }

  function setNativeStatus(st) {
    if (!st || typeof st !== 'object') return;
    lastStatus = st;
    try { onStatus?.(st); } catch {}
  }

  const unixServer = http.createServer(async (req, res) => {
    try {
      const urlPath = (req.url || '/').split('?')[0];
      const bodyBuf = (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH')
        ? await readStream(req)
        : Buffer.alloc(0);
      const result = await proxyHttp(req.method || 'GET', req.url || '/', bodyBuf);
      if (result.offline && req.method === 'GET' && urlPath === '/status') {
        return sendJson(res, 200, offlineStatus(lastStatus));
      }
      if (!result.offline && req.method === 'GET' && urlPath === '/status') {
        try { lastStatus = JSON.parse(result.raw); } catch {}
      }
      const rawBuf = Buffer.from(result.raw || '{}', 'utf8');
      res.writeHead(result.status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': rawBuf.length,
        'Cache-Control': 'no-store'
      });
      res.end(rawBuf);
    } catch (err) {
      if (res.headersSent) { res.destroy(); return; }
      sendJson(res, err?.status || 500, {
        ok: false,
        code: err?.code || 'INTERNAL_ERROR',
        error: err?.message || 'Unbekannter Proxy-Fehler'
      });
    }
  });
  unixServer.requestTimeout = 950000;
  unixServer.listen(sockPath, () => {
    try { fs.chmodSync(sockPath, 0o600); } catch {}
  });
  unixServer.on('error', () => {});

  function shutdownSync() {
    try { unixServer.close(); } catch {}
    try { fs.rmSync(sockPath, { force: true }); } catch {}
  }

  return {
    socketPath: sockPath,
    getStatus,
    forward,
    setNativeStatus,
    shutdownSync
  };
}
