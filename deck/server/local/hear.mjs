// Ton zu einem geladenen Erkenner schicken und den Text zurückbekommen.
import { WebSocket } from 'ws';
import { LocalError } from './fetch.mjs';

/** Protokoll des Servers von sherpa-onnx: Rate, Länge, Ton als Gleitkomma; Antwort ist ein JSON mit „text“. */
function sherpa(where, pcm, rate, { signal, timeout }) {
  const f = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
  const head = Buffer.alloc(8);
  head.writeInt32LE(rate, 0);
  head.writeInt32LE(f.byteLength, 4);
  const all = Buffer.concat([head, Buffer.from(f.buffer)]);
  return new Promise((ok, no) => {
    const ws = new WebSocket(`ws://127.0.0.1:${where}`, { perMessageDeflate: false });
    let over = false;
    const end = (fn, v) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      try {
        ws.terminate();
      } catch {}
      fn(v);
    };
    const stop = () => end(no, new LocalError('cancelled', 'Cancelled.')),
      timer = setTimeout(() => end(no, new LocalError('start', 'Speech recognition did not answer.', { status: 504 })), timeout);
    if (signal?.aborted) {
      stop();
      return;
    }
    signal?.addEventListener('abort', stop, { once: true });
    ws.on('open', () => {
      for (let i = 0; i < all.length; i += 65536) ws.send(all.subarray(i, i + 65536));
    });
    ws.on('message', d => {
      try {
        end(ok, String(JSON.parse(String(d)).text || ''));
      } catch {
        end(ok, String(d));
      }
    });
    ws.on('error', e => end(no, new LocalError('killed', `Speech recognition stopped: ${e.message}`, { status: 502 })));
    ws.on('close', () => end(no, new LocalError('killed', 'Speech recognition stopped.', { status: 502 })));
  });
}

export const tidyText = s =>
  String(s || '')
    .replace(/<\|[^|]*\|>|<unk>/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,!?;:…])/g, '$1')
    .trim();

export async function hear(access, pcm, rate, { signal, timeout = 60000 } = {}) {
  if (access.kind.wire === 'sherpa-ws') return tidyText(await sherpa(access.where, pcm, rate, { signal, timeout }));
  // Andere Engines: die übliche Adresse für Umschriften.
  const { writeWav } = await import('./audio.mjs'),
    { ask } = await import('./runner.mjs');
  const b = 'deck' + Date.now().toString(36),
    body = Buffer.concat([
      Buffer.from(
        `--${b}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\njson\r\n--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n`
      ),
      writeWav(pcm, rate),
      Buffer.from(`\r\n--${b}--\r\n`)
    ]);
  return new Promise((ok, no) => {
    const q = ask(
      access.where,
      {
        method: 'POST',
        path: '/v1/audio/transcriptions',
        signal,
        timeout,
        headers: { 'Content-Type': `multipart/form-data; boundary=${b}`, 'Content-Length': body.length }
      },
      r => {
        let t = '';
        r.setEncoding('utf8');
        r.on('data', d => {
          t += d;
        });
        r.on('error', no);
        r.on('end', () => {
          try {
            const j = JSON.parse(t);
            if (r.statusCode === 200) ok(tidyText(j.text));
            else no(new LocalError('start', j.error?.message || `HTTP ${r.statusCode}`, { status: 502 }));
          } catch {
            no(new LocalError('start', 'Unreadable answer.', { status: 502 }));
          }
        });
      }
    );
    q.on('timeout', () => q.destroy(new Error('timeout')));
    q.on('error', no);
    q.end(body);
  });
}
