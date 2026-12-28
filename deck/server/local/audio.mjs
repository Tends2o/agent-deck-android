// WAV-Dateien lesen, an Sprechpausen teilen und schreiben. Spracherkennung hört am besten Stücke bis 25 Sekunden.
import { LocalError } from './fetch.mjs';

export function readWav(buf) {
  if (buf.length < 44 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE')
    throw new LocalError('wav', 'Please send a WAV file.');
  let at = 12,
    fmt = null;
  while (at + 8 <= buf.length) {
    const id = buf.toString('latin1', at, at + 4),
      size = buf.readUInt32LE(at + 4),
      from = at + 8;
    if (id === 'fmt ')
      fmt = {
        format: buf.readUInt16LE(from),
        channels: buf.readUInt16LE(from + 2),
        rate: buf.readUInt32LE(from + 4),
        bits: buf.readUInt16LE(from + 14)
      };
    if (id === 'data') {
      if (!fmt || fmt.bits !== 16 || ![1, 0xfffe].includes(fmt.format))
        throw new LocalError('wav', 'Please send 16-bit PCM WAV.');
      const end = Math.min(buf.length, from + (size || buf.length)),
        n = Math.floor((end - from) / 2 / fmt.channels),
        pcm = new Int16Array(n);
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let c = 0; c < fmt.channels; c++) s += buf.readInt16LE(from + (i * fmt.channels + c) * 2);
        pcm[i] = s / fmt.channels;
      }
      return { pcm, rate: fmt.rate };
    }
    at = from + size + (size & 1);
  }
  throw new LocalError('wav', 'This WAV file contains no sound.');
}

export function writeWav(pcm, rate) {
  const b = Buffer.alloc(44 + pcm.length * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + pcm.length * 2, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(pcm.length * 2, 40);
  for (let i = 0; i < pcm.length; i++) b.writeInt16LE(pcm[i], 44 + i * 2);
  return b;
}

/** Grenzen [von, bis) in Abtastwerten: jedes Stück höchstens max Sekunden, geteilt an der leisesten Stelle. */
export function cuts(pcm, rate, { max = 25, min = 12 } = {}) {
  const out = [],
    win = Math.round(rate * 0.04);
  let from = 0;
  while (pcm.length - from > max * rate) {
    let best = from + max * rate,
      quiet = Infinity,
      run = 0;
    for (let i = from + min * rate; i + win < from + max * rate; i += win) {
      let e = 0;
      for (let k = i; k < i + win; k++) e += pcm[k] * pcm[k];
      run = run * 0.7 + e; // eine längere Pause zählt mehr als ein einzelner leiser Moment
      if (run < quiet) {
        quiet = run;
        best = i + win;
      }
    }
    out.push([from, best]);
    from = best;
  }
  if (pcm.length > from) out.push([from, pcm.length]);
  return out;
}
