#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';

function make8x8PngBase64() {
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
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0);
  ihdr.writeUInt32BE(8, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(8 * (1 + 8 * 3));
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const p = y * 25 + 1 + x * 3;
      raw[p] = 20;
      raw[p + 1] = 184;
      raw[p + 2] = 166;
    }
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

const PNG_8X8_B64 = make8x8PngBase64();
const HOME = os.homedir();
const PREFIX = process.env.PREFIX || '/data/data/app.agdeck/files/usr';

function detUuid(seed) {
  const h = crypto.createHash('sha1').update(String(seed)).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function scrubString(s, extraCwds = []) {
  let out = String(s);
  for (const c of extraCwds) {
    if (c) out = out.split(c).join('/home/user/projekt');
  }
  out = out.split(PREFIX).join('/usr/local');
  out = out.split(HOME).join('/home/user');
  out = out.replace(/\/data\/data\/[^/\s'"]+\/files\/home/g, '/home/user');
  out = out.replace(/\/data\/data\/[^/\s'"]+\/files\/usr/g, '/usr/local');
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'user_example.invalid');
  out = out.replace(/\b(?:sk-|ghp_|AIza)[A-Za-z0-9_-]{12,}/g, 'REDACTED');
  out = out.replace(/\b[A-Za-z0-9_-]{36,}\b/g, m => (/^[0-9a-f-]{36}$/i.test(m) ? m : 'REDACTED'));
  return out;
}

export function anonymizeRecord(rec, idx = 0, extraCwds = []) {
  const clone = JSON.parse(JSON.stringify(rec));
  delete clone.requestId;
  delete clone.requestRef;
  if (clone.uuid) clone.uuid = detUuid(`uuid:${idx}:${clone.uuid}`);
  if (clone.parentUuid) clone.parentUuid = detUuid(`parent:${clone.parentUuid}`);
  if (clone.sessionId) clone.sessionId = detUuid(`sess:${clone.sessionId}`);
  if (clone.cwd) {
    extraCwds.push(clone.cwd);
    clone.cwd = '/home/user/projekt';
  }

  function walk(val, key = '') {
    if (typeof val === 'string') {
      if (key === 'data' && val.length > 100) return PNG_8X8_B64;
      if (key === 'base64') return PNG_8X8_B64;
      if (key === 'signature') return 'SIG_REDACTED';
      return scrubString(val, extraCwds);
    }
    if (Array.isArray(val)) return val.map(x => walk(x, key));
    if (val && typeof val === 'object') {
      for (const k of Object.keys(val)) {
        val[k] = walk(val[k], k);
      }
      return val;
    }
    return val;
  }

  return walk(clone);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const inPath = process.argv[2];
  const outPath = process.argv[3];
  if (!inPath) {
    console.error('Usage: anonymize-transcript.mjs <in.jsonl> [out.jsonl]');
    process.exit(1);
  }
  const lines = fs.readFileSync(inPath, 'utf8').split('\n').filter(Boolean);
  const cwds = [];
  const out = [];
  lines.forEach((line, idx) => {
    try {
      const rec = JSON.parse(line);
      out.push(JSON.stringify(anonymizeRecord(rec, idx, cwds)));
    } catch {}
  });
  const text = out.join('\n') + '\n';
  if (outPath) fs.writeFileSync(outPath, text);
  else process.stdout.write(text);
}
