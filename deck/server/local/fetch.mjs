// Netz für lokale Modelle: kleine Abfragen mit Zwischenspeicher, große Dateien mit Fortsetzen und Prüfsumme.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const AGENT = 'agent-deck-android';

/** Fehler mit festem Kürzel: Die Oberfläche übersetzt das Kürzel, die Befehlszeile zeigt den Text. */
export class LocalError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.status = extra.status || 400;
    Object.assign(this, extra);
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function get(url, { headers = {}, signal, timeout = 25000, fetcher = fetch } = {}) {
  const limit = AbortSignal.timeout(timeout);
  try {
    return await fetcher(url, {
      headers: { 'User-Agent': AGENT, ...headers },
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
      redirect: 'follow'
    });
  } catch (e) {
    if (signal?.aborted) throw new LocalError('cancelled', 'Cancelled.');
    throw new LocalError('offline', `No connection to ${new URL(url).host}.`, { status: 502, cause: e });
  }
}

/**
 * Abfragen mit Zwischenspeicher auf der Platte. Ist der Dienst nicht erreichbar oder das Kontingent
 * aufgebraucht (GitHub erlaubt 60 Abfragen je Stunde), gilt der letzte bekannte Stand.
 */
export function createCache(dir, { fetcher } = {}) {
  const fileOf = url => path.join(dir, crypto.createHash('sha1').update(url).digest('hex').slice(0, 20) + '.json');
  async function load(url, { maxAge = 6 * 3600e3, as = 'json', pick = x => x, key = url } = {}) {
    const file = fileOf(key),
      old = readJson(file);
    if (old && Date.now() - old.at < maxAge) return old.value;
    try {
      const r = await get(url, { fetcher, headers: old?.etag ? { 'If-None-Match': old.etag } : {} });
      if (r.status === 304 && old) {
        writeJson(file, { ...old, at: Date.now() });
        return old.value;
      }
      if (!r.ok) {
        const busy = r.status === 403 || r.status === 429;
        throw new LocalError(
          busy ? 'busy' : r.status === 404 ? 'gone' : 'offline',
          `${new URL(url).host} answered ${r.status}.`,
          { status: 502, http: r.status }
        );
      }
      const value = pick(as === 'json' ? await r.json() : (await r.text()).slice(0, 100000));
      writeJson(file, { at: Date.now(), etag: r.headers.get('etag') || '', value });
      return value;
    } catch (e) {
      if (old && e.code !== 'gone') return old.value;
      throw e;
    }
  }
  return { load };
}

export async function freeBytes(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    try {
      const s = await fsp.statfs(d);
      return s.bavail * s.bsize;
    } catch {
      if (d === path.dirname(d)) return Infinity;
    }
  }
}

async function hashFile(file, hash) {
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) hash.update(chunk);
}

/**
 * Lädt url nach dest. Ein Abbruch lässt „.part“ liegen, der nächste Versuch macht dort weiter.
 * dest erscheint erst, wenn Größe und SHA-256 stimmen.
 */
export async function download({ url, dest, size = 0, sha256 = '', signal, onBytes = () => {}, fetcher = fetch, idle = 40000 }) {
  const part = dest + '.part';
  await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new LocalError('cancelled', 'Cancelled.');
    let have = 0;
    try {
      have = (await fsp.stat(part)).size;
    } catch {}
    if (size && have > size) {
      await fsp.rm(part, { force: true });
      have = 0;
    }
    onBytes(have);
    if (!size || have < size) {
      const stall = new AbortController();
      let timer = setTimeout(() => stall.abort(), idle),
        out = null;
      try {
        let r;
        try {
          r = await fetcher(url, {
            headers: { 'User-Agent': AGENT, ...(have ? { Range: `bytes=${have}-` } : {}) },
            redirect: 'follow',
            signal: signal ? AbortSignal.any([signal, stall.signal]) : stall.signal
          });
        } catch (e) {
          throw Object.assign(e, { retry: true });
        }
        if (r.status === 416) {
          await fsp.rm(part, { force: true });
          throw Object.assign(new Error('range'), { retry: true });
        }
        if (!r.ok)
          throw Object.assign(
            new LocalError(r.status === 404 ? 'gone' : 'offline', `Download answered ${r.status}.`, { status: 502 }),
            { retry: r.status >= 500 || r.status === 429 }
          );
        if (have && r.status !== 206) have = 0;
        out = await fsp.open(part, have ? 'a' : 'w', 0o600);
        for await (const chunk of r.body) {
          clearTimeout(timer);
          timer = setTimeout(() => stall.abort(), idle);
          await out.write(chunk);
          have += chunk.length;
          onBytes(have);
        }
      } catch (e) {
        if (signal?.aborted) throw new LocalError('cancelled', 'Cancelled.');
        if (e.code === 'ENOSPC') throw new LocalError('space', 'Not enough free storage.', { status: 507 });
        if ((e instanceof LocalError && !e.retry) || attempt >= 4)
          throw e instanceof LocalError ? e : new LocalError('offline', 'The download was interrupted.', { status: 502 });
        await new Promise(ok => setTimeout(ok, 800 * 2 ** attempt));
        continue;
      } finally {
        clearTimeout(timer);
        await out?.close();
      }
      if (size && have < size) {
        if (attempt >= 4) throw new LocalError('offline', 'The download was interrupted.', { status: 502 });
        continue;
      }
    }
    if (sha256) {
      const h = crypto.createHash('sha256');
      await hashFile(part, h);
      if (h.digest('hex') !== sha256.toLowerCase()) {
        await fsp.rm(part, { force: true });
        if (attempt >= 1)
          throw new LocalError('checksum', 'The checksum does not match. Nothing was installed.', { status: 502 });
        continue;
      }
    }
    await fsp.rename(part, dest);
    return dest;
  }
}
