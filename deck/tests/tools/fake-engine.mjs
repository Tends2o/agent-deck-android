#!/usr/bin/env node
// Nachbau einer Engine für Tests: ein Programm, das sich je nach Aufruf wie llama-server, wie der Erkenner von
// sherpa-onnx oder wie eine Stimme verhält. „not-in:<fassung>“ in der Modelldatei lässt genau diese Fassung scheitern.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)),
  version = fs.readFileSync(path.join(here, 'version.txt'), 'utf8').trim(),
  [what, ...argv] = process.argv.slice(2);
const arg = k => {
  const i = argv.indexOf(k);
  return i < 0 ? '' : argv[i + 1];
};
if (what === '--version') {
  console.log('version: ' + version);
  process.exit(version.endsWith('-dead') ? 1 : 0);
}
const model = arg('-m');
if (model && fs.readFileSync(model, 'utf8').includes('not-in:' + version)) {
  console.error('unknown model architecture');
  process.exit(1);
}

if (what === 'speak') {
  const words = arg('--text').split(/\s+/).length,
    n = ((8000 * Math.max(1, words)) / 4) | 0,
    b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(16000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(n * 2, 40);
  fs.writeFileSync(arg('--out'), b);
} else if (what === 'hear') {
  // „Versteht“ je halbe Sekunde lauten Tons ein Wort.
  const { WebSocketServer } = createRequire(import.meta.url)(process.env.FAKE_WS),
    W = ['eins', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'acht', 'neun', 'zehn'];
  new WebSocketServer({ host: '127.0.0.1', port: Number(arg('--port')) }).on('connection', s => {
    let got = [];
    s.on('message', d => {
      got.push(d);
      const b = Buffer.concat(got);
      if (b.length < 8 || b.length < 8 + b.readInt32LE(4)) return;
      const f = new Float32Array(new Uint8Array(b.subarray(8)).buffer),
        rate = b.readInt32LE(0);
      let loud = 0;
      for (const v of f) if (Math.abs(v) > 0.02) loud++;
      const k = Math.round(loud / rate / 0.45);
      got = [];
      s.send(JSON.stringify({ text: k ? W.slice(0, k).join(' ') + '.' : '' }));
    });
  });
} else if (what === 'serve') {
  const json = (res, v, code = 200) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(v));
  };
  const srv = http.createServer(async (req, res) => {
    if (req.url === '/health') return json(res, { status: 'ok' });
    let t = '';
    for await (const d of req) t += d;
    const q = JSON.parse(t || '{}');
    if (req.url === '/v1/embeddings') return json(res, { data: [{ embedding: [0.1, 0.2] }] });
    const last = q.messages?.at(-1)?.content || '',
      text = last.includes('?')
        ? 'Gern, das ist ganz einfach. Nimm die zweite Tür links, dort steht alles bereit. Viel Freude damit!'
        : `${version}: ${last}`;
    if (!q.stream)
      return json(res, {
        model: q.model,
        choices: [{ message: { role: 'assistant', content: text } }],
        timings: { predicted_per_second: 12.34 }
      });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const w of text.match(/\S+\s*/g)) {
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: w } }] }) + '\n\n');
      await new Promise(r => setTimeout(r, 15));
    }
    res.end('data: [DONE]\n\n');
    return undefined;
  });
  srv.listen(arg('--host'));
  process.on('SIGTERM', () => process.exit(0));
}
