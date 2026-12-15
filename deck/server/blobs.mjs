import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/avif': '.avif'
};

const EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif'
};

export function normalizeImageMime(mimeType, filePath = '', buf = null) {
  const m = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (m && Object.hasOwn(MIME_EXT, m)) return m === 'image/jpg' ? 'image/jpeg' : m;
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext && Object.hasOwn(EXT_MIME, ext)) return EXT_MIME[ext];
  if (Buffer.isBuffer(buf) && buf.length >= 12) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    const head = buf.subarray(0, Math.min(buf.length, 256)).toString('utf8').trimStart();
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  }
  return m || 'application/octet-stream';
}

export function parseImageDimensions(buf, mimeType = '') {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;

  // PNG
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a &&
    buf.subarray(12, 16).toString('ascii') === 'IHDR'
  ) {
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    return w > 0 && h > 0 ? { w, h } : null;
  }

  // GIF
  const sig6 = buf.subarray(0, 6).toString('ascii');
  if (sig6 === 'GIF87a' || sig6 === 'GIF89a') {
    const w = buf.readUInt16LE(6);
    const h = buf.readUInt16LE(8);
    return w > 0 && h > 0 ? { w, h } : null;
  }

  // WebP
  if (
    buf.length >= 25 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const w = buf.readUInt16LE(26) & 0x3fff;
      const h = buf.readUInt16LE(28) & 0x3fff;
      return w > 0 && h > 0 ? { w, h } : null;
    }
    if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const val = buf.readUInt32LE(21);
      const w = (val & 0x3fff) + 1;
      const h = ((val >> 14) & 0x3fff) + 1;
      return w > 0 && h > 0 ? { w, h } : null;
    }
    if (chunk === 'VP8X' && buf.length >= 30) {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return w > 0 && h > 0 ? { w, h } : null;
    }
  }

  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 1 < buf.length) {
      while (i < buf.length && buf[i] !== 0xff) i++;
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i++];
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (marker === 0xd9 || marker === 0xda) break;
      if (i + 1 >= buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2 || i + segLen > buf.length) break;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof && i + 7 <= buf.length) {
        const h = buf.readUInt16BE(i + 3);
        const w = buf.readUInt16BE(i + 5);
        return w > 0 && h > 0 ? { w, h } : null;
      }
      i += segLen;
    }
  }

  // BMP
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const w = buf.readInt32LE(18);
    const h = Math.abs(buf.readInt32LE(22));
    return w > 0 && h > 0 ? { w, h } : null;
  }

  // SVG
  if (String(mimeType || '').includes('svg') || buf.subarray(0, 256).toString('utf8').includes('<svg')) {
    const head = buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8');
    const tag = head.match(/<svg\b([^>]*)>/i)?.[1] || '';
    if (tag) {
      const vb = tag.match(/\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
      if (vb) {
        const w = Math.round(Number(vb[1]));
        const h = Math.round(Number(vb[2]));
        if (w > 0 && h > 0) return { w, h };
      }
      const mw = tag.match(/\bwidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i);
      const mh = tag.match(/\bheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i);
      if (mw && mh) {
        const w = Math.round(Number(mw[1]));
        const h = Math.round(Number(mh[1]));
        if (w > 0 && h > 0) return { w, h };
      }
    }
  }

  return null;
}

export function createBlobStore({
  stateDir,
  maxBytes = 300 * 1024 * 1024,
  maxItemBytes = 12 * 1024 * 1024,
  cleanupIntervalMs = 6 * 3600 * 1000,
  safePathFn = null
} = {}) {
  const blobsDir = path.join(stateDir, 'chat-cache', 'blobs');
  const indexPath = path.join(blobsDir, 'index.json');
  fs.mkdirSync(blobsDir, { recursive: true, mode: 0o700 });

  let index = Object.create(null);
  try {
    const loaded = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
      index = Object.assign(Object.create(null), loaded);
    }
  } catch {}

  let dirty = false;
  let saveTimer = null;
  let pruneScheduled = false;
  let tmpSeq = 0;
  const inFlight = new Map();

  function saveIndexSync() {
    if (!dirty) return;
    dirty = false;
    try {
      const tmp = indexPath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(index), { mode: 0o600 });
      fs.renameSync(tmp, indexPath);
    } catch {}
  }

  function scheduleSave() {
    dirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveIndexSync();
    }, 1000);
    saveTimer.unref?.();
  }

  function totalStoredBytes() {
    let sum = 0;
    for (const entry of Object.values(index)) sum += Number(entry?.bytes) || 0;
    return sum;
  }

  async function prune() {
    let total = 0;
    const rows = [];
    for (const [sha, entry] of Object.entries(index)) {
      const fp = path.join(blobsDir, sha + (entry.ext || ''));
      if (!fs.existsSync(fp)) {
        delete index[sha];
        dirty = true;
        continue;
      }
      const b = Number(entry.bytes) || 0;
      total += b;
      rows.push({ sha, fp, bytes: b, lastAccess: entry.lastAccess || entry.firstSeen || 0 });
    }
    if (total <= maxBytes) {
      if (dirty) scheduleSave();
      return 0;
    }
    rows.sort((a, b) => a.lastAccess - b.lastAccess);
    let evicted = 0;
    for (const r of rows) {
      if (total <= maxBytes) break;
      await fsp.unlink(r.fp).catch(() => {});
      delete index[r.sha];
      total -= r.bytes;
      evicted += 1;
      dirty = true;
    }
    if (dirty) scheduleSave();
    return evicted;
  }

  function schedulePrune() {
    if (pruneScheduled) return;
    pruneScheduled = true;
    setImmediate(() => {
      pruneScheduled = false;
      prune().catch(() => {});
    });
  }

  async function putBuffer(buf, mimeType = '') {
    if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > maxItemBytes) return null;
    const mime = normalizeImageMime(mimeType, '', buf);
    const ext = MIME_EXT[mime] || '.bin';
    const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
    const filePath = path.join(blobsDir, sha1 + ext);

    if (inFlight.has(sha1)) {
      await inFlight.get(sha1).catch(() => {});
    }

    const now = Date.now();
    const existing = index[sha1];
    if (existing && fs.existsSync(path.join(blobsDir, sha1 + (existing.ext || ext)))) {
      existing.lastAccess = now;
      scheduleSave();
      return {
        blob: sha1,
        mime: existing.mime,
        ...(existing.w ? { w: existing.w } : {}),
        ...(existing.h ? { h: existing.h } : {}),
        bytes: existing.bytes
      };
    }

    const work = (async () => {
      const dims = parseImageDimensions(buf, mime);
      await fsp.mkdir(blobsDir, { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.tmp-${process.pid}-${++tmpSeq}`;
      await fsp.writeFile(tmp, buf, { mode: 0o600 });
      await fsp.rename(tmp, filePath);

      index[sha1] = {
        mime,
        ext,
        w: dims?.w || null,
        h: dims?.h || null,
        bytes: buf.length,
        firstSeen: now,
        lastAccess: now
      };
      scheduleSave();
      if (totalStoredBytes() > maxBytes) schedulePrune();

      return {
        blob: sha1,
        mime,
        ...(dims?.w ? { w: dims.w } : {}),
        ...(dims?.h ? { h: dims.h } : {}),
        bytes: buf.length
      };
    })();
    inFlight.set(sha1, work);
    try {
      return await work;
    } finally {
      inFlight.delete(sha1);
    }
  }

  async function putBase64(b64, mimeType = '') {
    if (typeof b64 !== 'string' || !b64) return null;
    const clean = b64.replace(/^data:[^;]+;base64,/i, '').trim();
    if (!clean || clean.length > Math.ceil(maxItemBytes * 1.4)) return null;
    const buf = Buffer.from(clean, 'base64');
    if (!buf.length || buf.length > maxItemBytes) return null;
    return putBuffer(buf, mimeType);
  }

  async function putFile(absPath, { itemTimeMs = 0, origin = 'output-path', allowFileFn = null } = {}) {
    if (typeof absPath !== 'string' || !absPath) return null;
    let resolved;
    try {
      const resolver = allowFileFn || safePathFn;
      resolved = resolver ? resolver(absPath) : fs.realpathSync(absPath);
    } catch {
      return null;
    }
    if (!resolved) return null;
    let st;
    try {
      st = await fsp.stat(resolved);
    } catch {
      return null;
    }
    if (!st.isFile() || st.size === 0 || st.size > maxItemBytes) return null;
    const stale = Boolean(itemTimeMs > 0 && st.mtimeMs > itemTimeMs + 5000);
    let buf;
    try {
      buf = await fsp.readFile(resolved);
    } catch {
      return null;
    }
    const mime = normalizeImageMime('', resolved, buf);
    const ref = await putBuffer(buf, mime);
    if (!ref) return null;
    return {
      ...ref,
      path: resolved,
      origin,
      ...(stale ? { stale: true } : {})
    };
  }

  function get(sha1) {
    if (typeof sha1 !== 'string' || !/^[a-f0-9]{40}$/.test(sha1)) return null;
    const entry = index[sha1];
    if (!entry) return null;
    const filePath = path.join(blobsDir, sha1 + (entry.ext || ''));
    if (!fs.existsSync(filePath)) {
      delete index[sha1];
      scheduleSave();
      return null;
    }
    entry.lastAccess = Date.now();
    scheduleSave();
    return {
      filePath,
      mime: entry.mime,
      w: entry.w,
      h: entry.h,
      bytes: entry.bytes
    };
  }

  let cleanupTimer = null;
  if (cleanupIntervalMs > 0) {
    schedulePrune();
    cleanupTimer = setInterval(() => {
      prune().catch(() => {});
    }, cleanupIntervalMs);
    cleanupTimer.unref?.();
  }

  function stop() {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveIndexSync();
  }

  return {
    blobsDir,
    putBuffer,
    putBase64,
    putFile,
    get,
    prune,
    stop
  };
}
