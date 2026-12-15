import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { createBlobStore, parseImageDimensions } from '../server/blobs.mjs';

function makePng(w, h) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = b => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (t, d) => {
    const l = Buffer.alloc(4); l.writeUInt32BE(d.length, 0);
    const tb = Buffer.from(t);
    const cr = Buffer.alloc(4); cr.writeUInt32BE(crc32(Buffer.concat([tb, d])), 0);
    return Buffer.concat([l, tb, d, cr]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(h * (1 + w * 3));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function makeGif(w, h) {
  const b = Buffer.alloc(10);
  b.write('GIF89a', 0, 'ascii');
  b.writeUInt16LE(w, 6);
  b.writeUInt16LE(h, 8);
  return b;
}

function makeJpeg(w, h) {
  // SOI + APP0 (length 4) + SOF0 (marker 0xC0, len 11, precision 8, h, w) + EOI
  const b = Buffer.alloc(2 + 2 + 4 + 2 + 9 + 2);
  let p = 0;
  b[p++] = 0xff; b[p++] = 0xd8; // SOI
  b[p++] = 0xff; b[p++] = 0xe0; b.writeUInt16BE(4, p); p += 4; // APP0
  b[p++] = 0xff; b[p++] = 0xc0; // SOF0
  b.writeUInt16BE(9, p);
  b[p + 2] = 8;
  b.writeUInt16BE(h, p + 3);
  b.writeUInt16BE(w, p + 5);
  p += 9;
  b[p++] = 0xff; b[p++] = 0xd9; // EOI
  return b;
}

function makeWebpVP8X(w, h) {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(22, 4);
  b.write('WEBP', 8, 'ascii');
  b.write('VP8X', 12, 'ascii');
  b.writeUInt32LE(10, 16);
  const wm1 = w - 1;
  const hm1 = h - 1;
  b[24] = wm1 & 0xff; b[25] = (wm1 >> 8) & 0xff; b[26] = (wm1 >> 16) & 0xff;
  b[27] = hm1 & 0xff; b[28] = (hm1 >> 8) & 0xff; b[29] = (hm1 >> 16) & 0xff;
  return b;
}

function makeWebpVP8L(w, h) {
  const b = Buffer.alloc(25);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(17, 4);
  b.write('WEBP', 8, 'ascii');
  b.write('VP8L', 12, 'ascii');
  b.writeUInt32LE(5, 16);
  b[20] = 0x2f;
  const packed = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
  b.writeUInt32LE(packed >>> 0, 21);
  return b;
}

test('parseImageDimensions parses PNG, GIF, JPEG, WebP VP8X/VP8L, and SVG', () => {
  assert.deepEqual(parseImageDimensions(makePng(32, 24), 'image/png'), { w: 32, h: 24 });
  assert.deepEqual(parseImageDimensions(makeGif(120, 90), 'image/gif'), { w: 120, h: 90 });
  assert.deepEqual(parseImageDimensions(makeJpeg(1080, 2400), 'image/jpeg'), { w: 1080, h: 2400 });
  assert.deepEqual(parseImageDimensions(makeWebpVP8X(640, 480), 'image/webp'), { w: 640, h: 480 });
  assert.deepEqual(parseImageDimensions(makeWebpVP8L(333, 222), 'image/webp'), { w: 333, h: 222 });
  assert.deepEqual(
    parseImageDimensions(Buffer.from('<svg viewBox="0 0 100 50"></svg>'), 'image/svg+xml'),
    { w: 100, h: 50 }
  );
});

test('createBlobStore deduplicates, enforces LRU limit, validates sha1, and detects stale files', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'agdeck-blobs-'));
  const store = createBlobStore({
    stateDir: tmp,
    maxBytes: 260,
    cleanupIntervalMs: 0,
    safePathFn: p => fs.realpathSync(p)
  });
  try {
    const pngA = makePng(8, 8);
    const r1 = await store.putBuffer(pngA, 'image/png');
    const r2 = await store.putBuffer(Buffer.from(pngA), 'image/png');
    assert.equal(r1.blob, r2.blob);
    assert.equal(r1.w, 8);
    assert.equal(r1.h, 8);
    assert.ok(store.get(r1.blob));
    assert.equal(store.get('../bad'), null);

    // LRU eviction: store 3 buffers each 100 bytes (> 260 limit)
    const b1 = Buffer.alloc(100, 1);
    const b2 = Buffer.alloc(100, 2);
    const b3 = Buffer.alloc(100, 3);
    const k1 = (await store.putBuffer(b1, 'image/png')).blob;
    await new Promise(r => setTimeout(r, 10));
    const k2 = (await store.putBuffer(b2, 'image/png')).blob;
    await new Promise(r => setTimeout(r, 10));
    // Touch k1 so k2 becomes least-recently-used
    store.get(k1);
    await new Promise(r => setTimeout(r, 10));
    const k3 = (await store.putBuffer(b3, 'image/png')).blob;

    await store.prune();
    // Initial pngA (~75 bytes) + k1 (100) + k3 (100) or evicted oldest until <= 260
    assert.ok(store.get(k3), 'newest blob remains');
    assert.equal(store.get(k2) === null || store.get(r1.blob) === null, true, 'older LRU entry was evicted');

    // Stale file detection
    const imgPath = path.join(tmp, 'shot.png');
    await fsp.writeFile(imgPath, pngA);
    const freshRef = await store.putFile(imgPath, { itemTimeMs: Date.now() });
    assert.equal(Boolean(freshRef.stale), false);

    const staleRef = await store.putFile(imgPath, { itemTimeMs: Date.now() - 20000 });
    assert.equal(staleRef.stale, true);
    assert.equal(staleRef.origin, 'output-path');
  } finally {
    store.stop();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('createBlobStore preserves three distinct blobs when the same file path is overwritten', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'agdeck-blobs-overwrite-'));
  const store = createBlobStore({
    stateDir: tmp,
    maxBytes: 1024 * 1024,
    cleanupIntervalMs: 0,
    safePathFn: p => fs.realpathSync(p)
  });
  try {
    const file = path.join(tmp, 'deck-fake-shot.png');
    const makeColoredPng = (r, g, b) => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(4, 0);
      ihdr.writeUInt32BE(4, 4);
      ihdr[8] = 8; ihdr[9] = 2;
      const raw = Buffer.alloc(4 * (1 + 4 * 3));
      for (let y = 0; y < 4; y++) {
        const off = y * 13 + 1;
        for (let x = 0; x < 4; x++) {
          raw[off + x * 3] = r;
          raw[off + x * 3 + 1] = g;
          raw[off + x * 3 + 2] = b;
        }
      }
      const crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        crcTable[n] = c >>> 0;
      }
      const crc32 = buf => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
      };
      const chunk = (t, d) => {
        const l = Buffer.alloc(4); l.writeUInt32BE(d.length, 0);
        const tb = Buffer.from(t);
        const cr = Buffer.alloc(4); cr.writeUInt32BE(crc32(Buffer.concat([tb, d])), 0);
        return Buffer.concat([l, tb, d, cr]);
      };
      return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0))
      ]);
    };

    const bufs = [makeColoredPng(220, 40, 40), makeColoredPng(40, 180, 90), makeColoredPng(50, 120, 230)];
    const refs = [];
    for (const buf of bufs) {
      await fsp.writeFile(file, buf);
      refs.push(await store.putFile(file, { itemTimeMs: Date.now() }));
    }
    const blobSet = new Set(refs.map(r => r.blob));
    assert.equal(blobSet.size, 3);
    for (let i = 0; i < 3; i++) {
      const stored = store.get(refs[i].blob);
      assert.ok(stored);
      assert.deepEqual(await fsp.readFile(stored.filePath), bufs[i]);
    }
  } finally {
    store.stop();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
