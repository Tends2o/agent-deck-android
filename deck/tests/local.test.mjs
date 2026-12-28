import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createLocal } from '../server/local/index.mjs';
import { createCache, download } from '../server/local/fetch.mjs';
import { checkRecipe, fill, kindFor, matchFiles } from '../server/local/recipe.mjs';
import { fits } from '../server/local/models.mjs';
import { cuts, readWav, writeWav } from '../server/local/audio.mjs';
import { createPhrases, speakable } from '../server/local/phrases.mjs';
import { tidyText } from '../server/local/hear.mjs';
import { PhoneDictation } from '../server/local/dictate.mjs';
import { createTalk } from '../server/local/talk.mjs';
import { CHANGES, TOOLS, useTool } from '../server/local/agent-tools.mjs';
import { FakeMic } from './tools/fake-mic.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname),
  PREFIX = process.env.PREFIX || '/usr',
  TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'dl-'));
const sleep = ms => new Promise(r => setTimeout(r, ms)),
  until = async (f, ms = 8000) => {
    const e = Date.now() + ms;
    while (Date.now() < e) {
      const v = await f();
      if (v) return v;
      await sleep(20);
    }
    throw new Error('Zeit um: ' + f);
  };
const shipped = n => JSON.parse(fs.readFileSync(path.join(HERE, '../server/local/recipes', n + '.json'), 'utf8')),
  sha = b => crypto.createHash('sha256').update(b).digest('hex');
const open = [];
after(async () => {
  for (const l of open) await l.close();
  await sleep(150);
  fs.rmSync(TMP, { recursive: true, force: true });
});

/* ---------- Nachgebaute Welt: GitHub und Hugging Face ---------- */
function pack(name, files, args = ['-czf']) {
  const dir = fs.mkdtempSync(path.join(TMP, 'p-')),
    top = path.join(dir, name);
  fs.mkdirSync(top);
  for (const [n, v] of Object.entries(files)) {
    fs.writeFileSync(path.join(top, n), v);
    fs.chmodSync(path.join(top, n), /\.mjs$/.test(n) ? 0o755 : 0o644);
  }
  execFileSync('tar', [...args, path.join(dir, 'a'), '-C', dir, name]);
  return fs.readFileSync(path.join(dir, 'a'));
}
const program = fs.readFileSync(path.join(HERE, 'tools/fake-engine.mjs'));
class World {
  constructor() {
    this.releases = {};
    this.repos = {};
    this.speech = {};
    this.files = new Map();
    this.online = true;
    this.asked = [];
    this.fetch = this.fetch.bind(this);
  }
  release(repo, tag, extra = {}) {
    const body = pack('engine-' + tag, { 'fake-engine.mjs': program, 'version.txt': tag, 'debug.txt': 'x'.repeat(50000) }),
      name = `${repo.split('/')[1]}-${tag}-android-arm64.tar.gz`,
      url = `https://github.com/${repo}/releases/download/${tag}/${name}`;
    this.files.set(url, body);
    (this.releases[repo] ||= []).unshift({
      tag_name: tag,
      published_at: '2026-01-01',
      assets: [
        { name: name.replace('android', 'macos'), size: 5, browser_download_url: url + 'x' },
        { name, size: body.length, browser_download_url: url, digest: 'sha256:' + sha(body) }
      ],
      ...extra
    });
  }
  model(repo, files, more = {}) {
    this.repos[repo] = {
      id: repo,
      downloads: 5,
      tags: ['license:mit'],
      gguf: { total: 1e6, architecture: 'tiny', context_length: 4096 },
      siblings: Object.entries(files).map(([n, v]) => {
        this.files.set(`https://huggingface.co/${repo}/resolve/main/${n}`, Buffer.from(v));
        return { rfilename: n, size: Buffer.byteLength(v), lfs: { sha256: sha(v) } };
      }),
      ...more
    };
  }
  voice(tag, name, files) {
    const b = pack(name.replace(/\.tar\.bz2$/, ''), files, ['-cjf']),
      url = 'https://github.com/x/' + name;
    this.files.set(url, b);
    (this.speech[tag] ||= []).push({
      name,
      size: b.length,
      updated_at: '2026',
      browser_download_url: url,
      digest: 'sha256:' + sha(b)
    });
  }
  async fetch(u, o = {}) {
    this.asked.push(u);
    if (!this.online) throw new TypeError('fetch failed');
    const url = new URL(u),
      json = v => new Response(JSON.stringify(v), { status: v ? 200 : 404 });
    let m;
    if (url.host === 'api.github.com') {
      if ((m = url.pathname.match(/^\/repos\/k2-fsa\/sherpa-onnx\/releases\/tags\/(.+)$/)))
        return json({ assets: this.speech[m[1]] || [] });
      if ((m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/releases$/))) return json(this.releases[m[1]] || []);
      if ((m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)$/)))
        return json({ name: m[1].split('/')[1], description: 'Test', license: { spdx_id: 'MIT' }, stargazers_count: 3 });
    }
    if (url.pathname === '/api/models') return json(Object.values(this.repos));
    if ((m = url.pathname.match(/^\/api\/models\/([^/]+\/[^/]+)$/))) return json(this.repos[m[1]]);
    const key = [...this.files.keys()].find(
      k =>
        decodeURIComponent(url.origin + url.pathname) === k ||
        (url.pathname.includes('/k2-fsa/') && k.endsWith('/' + url.pathname.split('/').at(-1))) ||
        (url.host === 'huggingface.co' &&
          url.pathname.split('/resolve/')[0] === new URL(k).pathname.split('/resolve/')[0] &&
          url.pathname.split('/').at(-1) === k.split('/').at(-1))
    );
    if (!key) return new Response('', { status: 404 });
    const b = this.files.get(key),
      from = Number(/bytes=(\d+)-/.exec(o.headers?.Range || '')?.[1] || 0);
    return new Response(b.subarray(from), { status: from ? 206 : 200 });
  }
}
const WS = path.join(HERE, '../node_modules/ws/index.js');
const recipe = (id, repo, kinds) => ({
  schema: 1,
  id,
  name: id,
  source: { repo, tag: '^b\\d+', asset: '-android-arm64\\.tar\\.gz$' },
  keep: ['\\.mjs$', '^version\\.txt$'],
  env: { FAKE_WS: WS },
  check: { cmd: ['{root}/fake-engine.mjs', '--version'], expect: 'version' },
  kinds
});
const CHAT = {
  id: 'chat',
  task: 'chat',
  mode: 'server',
  files: { model: '\\.gguf$' },
  cmd: ['{root}/fake-engine.mjs', 'serve', '-m', '{model}', '--host', '{socket}'],
  health: '/health',
  paths: ['/v1/chat/completions', '/v1/messages'],
  try: {
    path: '/v1/chat/completions',
    body: { messages: [{ role: 'user', content: 'Hi' }] },
    expect: 'choices',
    speed: 'timings.predicted_per_second'
  }
};
const EMBED = {
  ...CHAT,
  id: 'embed',
  task: 'embed',
  name: 'embed',
  paths: ['/v1/embeddings'],
  try: { path: '/v1/embeddings', body: { input: 'x' }, expect: 'embedding' }
};
const HEAR = {
  id: 'hear',
  task: 'listen',
  mode: 'server',
  wire: 'sherpa-ws',
  health: 'tcp',
  name: 'ears',
  files: { model: '\\.onnx$' },
  cmd: ['{root}/fake-engine.mjs', 'hear', '-m', '{model}', '--port', '{port}']
};
const VOICE = {
  id: 'voice',
  task: 'speak',
  mode: 'command',
  output: 'file',
  name: 'voice',
  files: { model: '\\.onnx$' },
  cmd: ['{root}/fake-engine.mjs', 'speak', '-m', '{model}', '--out', '{out}', '--text', '{text}']
};
const CATALOG = {
  models: [
    {
      id: 'tiny',
      name: 'Tiny',
      task: 'chat',
      engine: 'llama',
      repo: 'a/tiny',
      file: 'tiny-Q4_0.gguf',
      size: 100,
      note: 'fast',
      arch: 'tiny'
    },
    {
      id: 'old',
      name: 'Old',
      task: 'chat',
      engine: 'llama',
      repo: 'a/old',
      file: 'old-Q4_0.gguf',
      size: 100,
      note: 'best',
      arch: 'tiny'
    },
    {
      id: 'ears',
      name: 'Ears',
      task: 'listen',
      engine: 'sherpa',
      asset: 'ears-int8.tar.bz2',
      tag: 'asr-models',
      size: 100,
      note: 'best'
    },
    {
      id: 'voice',
      name: 'Voice',
      task: 'speak',
      engine: 'sherpa',
      asset: 'voice-int8.tar.bz2',
      tag: 'tts-models',
      size: 100,
      note: 'best'
    }
  ]
};
let made = 0;
function setup({ memory = () => ({ total: 12e9, free: 6e9 }), state } = {}) {
  const w = new World(),
    base = path.join(TMP, 's' + ++made),
    ship = path.join(base, 'r');
  fs.mkdirSync(ship, { recursive: true });
  fs.writeFileSync(ship + '/llama.json', JSON.stringify(recipe('llama', 'test/brain', [EMBED, CHAT])));
  fs.writeFileSync(ship + '/sherpa.json', JSON.stringify(recipe('sherpa', 'test/speech', [HEAR, VOICE])));
  fs.writeFileSync(base + '/c.json', JSON.stringify(CATALOG));
  w.release('test/brain', 'b1');
  w.release('test/speech', 'b1');
  w.model('a/tiny', { 'tiny-Q8_0.gguf': 'big'.repeat(9), 'tiny-Q4_0.gguf': 'tiny', 'mmproj-x.gguf': 'eyes' });
  w.model('a/old', { 'old-Q4_0.gguf': 'old not-in:b2' });
  w.voice('asr-models', 'ears-int8.tar.bz2', { 'model.int8.onnx': 'e', 'README.md': 'r' });
  w.voice('tts-models', 'voice-int8.tar.bz2', { 'model.int8.onnx': 'v' });
  const events = [],
    local = createLocal({
      state: state || base,
      prefix: PREFIX,
      language: () => 'de',
      fetcher: w.fetch,
      shipped: ship,
      catalogFile: base + '/c.json',
      readMemory: memory,
      onEvent: e => events.push(e)
    });
  open.push(local);
  const done = async j => {
    const r = await until(async () => {
      const v = (await local.view()).jobs.find(x => x.id === j.id);
      return v && ['done', 'failed', 'paused'].includes(v.state) ? v : null;
    });
    return r;
  };
  return { w, local, events, base, done, add: async id => done(local.addModel({ id })) };
}
const fresh = (l, id) => l.engines.latest(id, { fresh: true });
function call(local, method, p, body, headers = {}) {
  return new Promise((ok, no) => {
    const q = http.request({ socketPath: path.join(local.root, 'ctl.sock'), method, path: p, headers }, r => {
      const parts = [];
      r.on('data', d => parts.push(d));
      r.on('end', () => {
        const raw = Buffer.concat(parts);
        let json = null;
        try {
          json = JSON.parse(raw);
        } catch {}
        ok({ status: r.statusCode, raw, json, type: r.headers['content-type'] });
      });
    });
    q.on('error', no);
    q.end(body === undefined ? undefined : typeof body === 'object' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body);
  });
}

/* ---------- Rezepte ---------- */
test('Rezepte: die mitgelieferten sind gültig, falsche nennen den Fehler', () => {
  for (const n of ['llama', 'sherpa']) assert.equal(checkRecipe(shipped(n)).id, n);
  const good = recipe('neu', 'a/b', [CHAT]);
  assert.equal(checkRecipe(good).home, 'https://github.com/a/b');
  const broken = [
    [{ ...good, id: '../x' }, /id must/],
    [{ ...good, source: { repo: 'a/b' } }, /source\.asset/],
    [{ ...good, source: { ...good.source, asset: '(' } }, /not a valid pattern/],
    [{ ...good, kinds: [{ ...CHAT, cmd: ['/bin/sh'] }] }, /starts with "\{root\}/],
    [{ ...good, kinds: [{ ...CHAT, cmd: ['{root}/x', '{socket}', '{home}'] }] }, /unknown placeholder \{home\}/],
    [{ ...good, kinds: [{ ...CHAT, task: 'dance' }] }, /task must/],
    [null, /JSON object/]
  ];
  for (const [r, why] of broken) assert.throws(() => checkRecipe(r), why);
});

test('Rezepte: Platzhalter, Dateirollen und Arten', () => {
  assert.deepEqual(
    fill(['{root}/x', ['--eyes', '{mmproj}'], ['-l', '{lang}'], '{inputs}'], { root: '/r', lang: 'de', inputs: ['a b', 'c'] }),
    ['/r/x', '-l', 'de', 'a b', 'c']
  );
  const s = shipped('sherpa'),
    l = shipped('llama');
  assert.deepEqual(matchFiles({ files: { model: '\\.gguf$', mmproj: '?mmproj.*\\.gguf$' } }, ['a.gguf', 'mmproj-a.gguf']), {
    model: 'a.gguf',
    mmproj: 'mmproj-a.gguf'
  });
  assert.equal(
    kindFor(s, { name: 'parakeet-v3', files: ['decoder.int8.onnx', 'encoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'] })?.kind
      .task,
    'listen'
  );
  assert.deepEqual(
    ['Qwen3-Embedding-0.6B', 'qwen3-reranker-0.6b', 'LFM3-1.7B'].map(name => kindFor(l, { name, files: ['m.gguf'] }).kind.task),
    ['embed', 'rerank', 'chat']
  );
});

test('Vorauswahl: jede Aufgabe ist vertreten und jede Engine hat ein Rezept', () => {
  const c = JSON.parse(fs.readFileSync(path.join(HERE, '../server/local/catalog.json'), 'utf8')).models,
    i18n = fs.readFileSync(path.join(HERE, '../app/src/main/assets/i18n.js'), 'utf8');
  for (const t of ['chat', 'listen', 'speak', 'embed', 'rerank'])
    assert.ok(
      c.some(m => m.task === t),
      t
    );
  assert.equal(new Set(c.map(m => m.id)).size, c.length);
  for (const m of c) {
    assert.ok(shipped(m.engine), m.id);
    assert.ok(m.repo ? m.file : m.asset && m.tag, m.id);
    assert.equal(fits(m.size, 12e9) !== 'no', true, m.id);
    if (m.note) assert.match(i18n, new RegExp(`lo_n_${m.note}\\b`));
  }
});

/* ---------- Laden ---------- */
test('Laden: setzt fort, prüft die Summe und nutzt offline den letzten Stand', async () => {
  const body = crypto.randomBytes(300000),
    dest = path.join(TMP, 'd/x.bin'),
    seen = [];
  let first = true;
  const fetcher = async (u, o) => {
    seen.push(o.headers.Range || '');
    const from = Number(/=(\d+)/.exec(o.headers.Range || '')?.[1] || 0);
    if (first) {
      first = false;
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(body.subarray(0, 100000));
            setTimeout(() => c.error(new Error('weg')), 30);
          }
        })
      );
    }
    return new Response(body.subarray(from), { status: from ? 206 : 200 });
  };
  await download({ url: 'https://x/y', dest, size: body.length, sha256: sha(body), fetcher });
  assert.deepEqual([seen, sha(fs.readFileSync(dest))], [['', 'bytes=100000-'], sha(body)]);
  await assert.rejects(
    download({ url: 'https://x/y', dest: dest + '2', size: 5, sha256: sha(body), fetcher: async () => new Response('hallo') }),
    { code: 'checksum' }
  );
  assert.equal(fs.existsSync(dest + '2') || fs.existsSync(dest + '2.part'), false);
  let up = true;
  const cache = createCache(path.join(TMP, 'c'), {
    fetcher: async () => {
      if (!up) throw new Error('offline');
      return new Response('{"a":1}');
    }
  });
  await cache.load('https://x/a');
  up = false;
  assert.deepEqual(await cache.load('https://x/a', { maxAge: 0 }), { a: 1 });
  await assert.rejects(cache.load('https://x/b'), { code: 'offline' });
});

test('Modell laden: Engine kommt von selbst mit, unnötige Dateien bleiben weg, danach läuft es', async () => {
  const { local, add, events } = setup(),
    j = await add('tiny');
  assert.deepEqual([j.state, j.result], ['done', { id: 'tiny', ok: true }]);
  const m = local.models.get('tiny'),
    v = await local.view();
  assert.deepEqual([m.task, m.checked.ok, m.checked.speed, m.vision], ['chat', true, 12.3, false]);
  assert.deepEqual(fs.readdirSync(local.engines.rootOf('llama')).sort(), ['fake-engine.mjs', 'version.txt']);
  assert.deepEqual([v.defaults.chat, v.defaults.talk, v.shelf.find(x => x.id === 'tiny').installed], ['tiny', 'tiny', true]);
  assert.ok(
    events.some(e => e.type === 'local:job' && e.job.stage === 'engine-download') && events.some(e => e.type === 'local:rev')
  );
});

test('Zu wenig Speicher, kein Netz und fremde Modelle ergeben klare Meldungen', async () => {
  const a = setup({ memory: () => ({ total: 12e9, free: 1e8 }) });
  a.w.voice('asr-models', 'other-int8.tar.bz2', { 'm.onnx': 'x' });
  await a.add('tiny');
  assert.equal(a.local.models.get('tiny').checked.error, 'memory');
  await a.local.listenSocket();
  const r = await call(a.local, 'POST', '/v1/chat/completions', { messages: [{ role: 'user', content: 'x' }] });
  assert.deepEqual([r.status, r.json.error.code], [507, 'memory']);
  const b = setup();
  b.w.online = false;
  const j = await b.add('tiny');
  assert.deepEqual([j.state, j.error.code], ['failed', 'offline']);
  b.w.online = true;
  assert.equal((await b.add('tiny')).state, 'done', 'zweiter Versuch');
  await assert.rejects(b.local.models.plan({ repo: '../x' }), { code: 'repo' });
  b.w.model('a/locked', { 'l-Q4_0.gguf': 'x' }, { gated: 'auto' });
  await assert.rejects(b.local.models.plan({ repo: 'a/locked' }), { code: 'gated' });
});

/* ---------- Engines wechseln ---------- */
test('Engine-Update: erst wenn alle Modelle laufen, sonst bleibt die alte; zurück geht immer', async () => {
  const { w, local, add, done } = setup();
  await add('tiny');
  await add('old');
  w.release('test/brain', 'b2');
  assert.equal((await fresh(local, 'llama')).version, 'b1', 'Zwischenspeicher von eben');
  fs.rmSync(path.join(local.root, 'cache'), { recursive: true });
  await fresh(local, 'llama');
  assert.equal((await local.view()).engines.find(e => e.id === 'llama').update, true);
  const held = await done(local.addEngine('llama'));
  assert.deepEqual([held.state, held.error.code, held.error.models], ['failed', 'held', ['Old']]);
  let e = (await local.view()).engines.find(x => x.id === 'llama');
  assert.deepEqual([e.version, e.held.version], ['b1', 'b2']);
  const forced = await done(await until(() => (local.idle(), local.addEngine('llama', { force: true }))));
  assert.equal(forced.state, 'done');
  e = (await local.view()).engines.find(x => x.id === 'llama');
  assert.deepEqual([e.version, e.previous, e.held], ['b2', 'b1', null]);
  assert.equal((await local.probe(local.models.get('old'))).ok, false);
  assert.equal((await local.probe(local.models.get('tiny'))).ok, true);
  await local.engines.rollback('llama');
  e = (await local.view()).engines.find(x => x.id === 'llama');
  assert.deepEqual(
    [e.version, e.previous, e.update],
    ['b1', 'b2', false],
    'die gerade verlassene Fassung wird nicht wieder angeboten'
  );
  assert.equal((await local.probe(local.models.get('old'))).ok, true);
});

test('Engine-Update: startet eine Fassung gar nicht, ändert sich nichts', async () => {
  const { w, local, add, done } = setup();
  await add('tiny');
  w.release('test/brain', 'b3-dead');
  fs.rmSync(path.join(local.root, 'cache'), { recursive: true });
  const j = await done(local.addEngine('llama'));
  assert.deepEqual([j.state, j.error.code, local.engines.installed('llama')], ['failed', 'selftest', 'b1']);
  assert.deepEqual(fs.readdirSync(path.join(local.root, 'engines/llama')).sort(), ['b1', 'state.json']);
});

test('Neue Engine: Entwurf, eigenes Rezept, Installation und Entfernen', async () => {
  const { w, local, done } = setup();
  w.release('neu/spark.cpp', 'v1.2');
  w.releases['neu/leer'] = [{ tag_name: 'v1', assets: [{ name: 'x-linux-x64.zip', size: 9 }] }];
  const d = await local.engines.draft('https://github.com/neu/spark.cpp');
  assert.deepEqual([d.recipe.id, d.recipe.source.repo, d.known], ['spark', 'neu/spark.cpp', '']);
  assert.match('spark.cpp-v2.0-android-arm64.tar.gz', new RegExp(d.recipe.source.asset));
  assert.match('v1.3', new RegExp(d.recipe.source.tag));
  assert.equal((await local.engines.draft('neu/leer')).recipe, null);
  await assert.rejects(local.engines.draft('quatsch'), { code: 'repo' });
  local.engines.addRecipe({ ...d.recipe, keep: [], check: { cmd: ['{root}/fake-engine.mjs', '--version'] }, kinds: [CHAT] });
  assert.equal((await done(local.addEngine('spark'))).state, 'done');
  assert.equal(local.engines.installed('spark'), 'v1.2');
  assert.throws(() => local.engines.addRecipe({ id: 'x' }));
  await assert.rejects(local.engines.removeRecipe('llama'), { code: 'shipped' });
  await local.engines.removeRecipe('spark');
  assert.deepEqual([local.engines.ids(), fs.existsSync(path.join(local.root, 'engines/spark'))], [['llama', 'sherpa'], false]);
});

test('Geändertes Rezept: Der installierten Fassung fehlen Dateien, also wird sie erneuert', async () => {
  const { local, base, add } = setup();
  await add('ears');
  const f = base + '/r/sherpa.json',
    r = JSON.parse(fs.readFileSync(f));
  r.keep.push('^debug\\.txt$');
  fs.writeFileSync(f, JSON.stringify(r));
  local.engines.reload();
  const e = () => local.engines.list().find(x => x.id === 'sherpa');
  assert.deepEqual([e().partial, e().update], [true, true]);
  await local.engines.install('sherpa');
  assert.deepEqual([e().partial, fs.existsSync(path.join(local.engines.rootOf('sherpa'), 'debug.txt'))], [false, true]);
});

/* ---------- Adresse für Programme ---------- */
test('Adresse: Chat, Umschrift, Stimme und Schlüssel', async () => {
  const { local, add } = setup();
  for (const id of ['tiny', 'ears', 'voice']) {
    const j = await add(id);
    assert.equal(j.state, 'done', id + JSON.stringify(j.error));
  }
  await local.listenSocket();
  assert.equal(fs.statSync(path.join(local.root, 'ctl.sock')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(local.root, 'key')).mode & 0o777, 0o600);
  assert.deepEqual((await call(local, 'GET', '/v1/models')).json.data.map(m => m.id).sort(), ['ears', 'tiny', 'voice']);
  const chat = await call(local, 'POST', '/v1/chat/completions', {
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'Hallo' }]
  });
  assert.deepEqual([chat.json.model, chat.json.choices[0].message.content], ['tiny', 'b1: Hallo']);
  assert.equal((await call(local, 'POST', '/v1/chat/completions', { model: 'gibtsnicht', messages: [] })).status, 404);
  assert.equal((await call(local, 'POST', '/v1/embeddings', { input: 'x' })).json.error.code, 'nomodel');
  const voice = await call(local, 'POST', '/v1/audio/speech', { input: 'eins zwei drei' });
  assert.equal(voice.type, 'audio/wav');
  assert.ok(readWav(voice.raw).pcm.length > 4000);
  const b = 'xx',
    wav = writeWav(tone(1), 16000),
    form = Buffer.concat([
      Buffer.from(
        `--${b}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n\r\n`
      ),
      wav,
      Buffer.from(`\r\n--${b}--\r\n`)
    ]);
  assert.equal(
    (await call(local, 'POST', '/v1/audio/transcriptions', form, { 'Content-Type': 'multipart/form-data; boundary=' + b })).json
      .text,
    'eins zwei.'
  );
  const { key } = (await call(local, 'GET', '/key')).json;
  assert.equal(local.bearerOK('Bearer ' + key), true);
  assert.equal(local.bearerOK(''), false);
  await call(local, 'POST', '/key', {});
  assert.equal(local.bearerOK('Bearer ' + key), false);
  assert.equal((await call(local, 'DELETE', '/models/tiny')).status, 200);
  assert.equal(local.models.get('tiny'), undefined);
  assert.equal((await call(local, 'PATCH', '/models/..%2Fx', {})).status, 404);
});

test('Unterbrochene Aufträge bleiben nach einem Neustart liegen und gehen weiter', async () => {
  const a = setup(),
    slow = a.w.fetch;
  let block = true;
  a.w.files.forEach((v, k) => k.includes('tiny-Q4') && a.w.files.set(k, Buffer.from('tiny')));
  const l = createLocal({
    state: a.base + '/z',
    prefix: PREFIX,
    fetcher: async (u, o) => {
      if (block && /resolve/.test(u)) await new Promise((_, no) => o.signal.addEventListener('abort', () => no(new Error('ab'))));
      return slow(u, o);
    },
    shipped: a.base + '/r',
    catalogFile: a.base + '/c.json',
    readMemory: () => ({ total: 12e9, free: 6e9 })
  });
  l.addModel({ id: 'tiny' });
  await until(async () => (await l.view()).jobs[0]?.stage === 'download');
  l.close();
  block = false;
  await sleep(100);
  const b = createLocal({
    state: a.base + '/z',
    prefix: PREFIX,
    fetcher: slow,
    shipped: a.base + '/r',
    catalogFile: a.base + '/c.json',
    readMemory: () => ({ total: 12e9, free: 6e9 })
  });
  open.push(b);
  const j = (await b.view()).jobs[0];
  assert.deepEqual([j.state, j.want.id], ['paused', 'tiny']);
  b.addModel(j.want);
  await until(async () => b.models.get('tiny')?.checked?.ok);
});

/* ---------- Ton und Text ---------- */
function tone(sec, rate = 16000) {
  const a = new Int16Array(sec * rate);
  for (let i = 0; i < a.length; i++) a[i] = 9000 * Math.sin(i * 0.13);
  return a;
}
const sound = (...parts) =>
  Buffer.concat(
    parts.map(p => {
      const s = p < 0 ? new Int16Array(-p * 16000).map(() => Math.random() * 20 - 10) : tone(p);
      return Buffer.from(s.buffer, s.byteOffset, s.byteLength);
    })
  );

test('Ton: WAV hin und zurück, lange Aufnahmen an Pausen teilen', () => {
  const w = readWav(writeWav(tone(0.5), 16000));
  assert.deepEqual([w.rate, w.pcm.length, w.pcm[100]], [16000, 8000, tone(0.5)[100]]);
  assert.throws(() => readWav(Buffer.from('nix')), { code: 'wav' });
  const b = sound(18, -1, 18),
    pcm = new Int16Array(b.buffer, b.byteOffset, b.length / 2),
    c = cuts(pcm, 16000);
  assert.equal(c.length, 2);
  assert.ok(c[0][1] > 18 * 16000 && c[0][1] < 19.2 * 16000);
  assert.equal(c[1][1], pcm.length);
});

test('Häppchen: das erste kommt früh, Abkürzungen trennen nicht, Auszeichnungen spricht niemand', () => {
  const say = (text, step = 3) => {
    const out = [],
      p = createPhrases({ onPhrase: t => out.push(t) });
    for (let i = 0; i < text.length; i += step) p.push(text.slice(i, i + step));
    p.end();
    return out;
  };
  const a = say(
    'Klar, das geht ganz einfach mit etwas Geduld und Butter. Nimm z. B. drei Eier und 3.5 Löffel Mehl dazu. Fertig!'
  );
  assert.ok(a[0].length <= 46, a[0]);
  assert.ok(a.some(x => /z\. B\. drei Eier und 3\.5 Löffel/.test(x)));
  assert.equal(
    a.join(' ').replace(/\s+/g, ' '),
    'Klar, das geht ganz einfach mit etwas Geduld und Butter. Nimm z. B. drei Eier und 3.5 Löffel Mehl dazu. Fertig!'
  );
  assert.equal(speakable('**Fett** und [Link](https://x.y) 🎉\n- Punkt'), 'Fett und Link Punkt');
  assert.equal(say('Schau: ```js\nlet a = 1. b\n``` so.').join(' ').includes('let a'), false);
  assert.equal(tidyText('<|de|> Hallo , Welt <unk>'), 'Hallo, Welt');
});

/* ---------- Diktat und Gespräch ---------- */
const FAST = { tick: 20, every: 200, least: 300, tail: 60 };
test('Diktat auf dem Gerät: schreibt mit, beendet sauber, wiederholt nach einem Fehler', async () => {
  const { local, add } = setup();
  await add('ears');
  const mic = new FakeMic(path.join(TMP, 'mic1'));
  await mic.listen();
  const log = [],
    at = (id, phase) => until(() => log.find(m => m.id === id && m.phase === phase));
  let fail = false;
  const d = new PhoneDictation({
    micSocket: mic.path,
    hear: (p, r, o) => {
      if (fail) throw Object.assign(new Error('weg'), { code: 'killed' });
      return local.hearPiece(p, r, o);
    },
    warm: l => local.warmEar(l),
    post: m => log.push(m),
    timing: FAST
  });
  mic.setAudio(sound(-0.3, 1.8, -3));
  d.handle({ op: 'start', id: 'a', language: 'de' });
  await until(() => log.some(m => m.phase === 'listening' && /^eins/.test(m.text)));
  await sleep(1500);
  d.handle({ op: 'stop', id: 'a' });
  assert.equal((await at('a', 'done')).text, 'eins zwei drei vier.');
  await sleep(250);
  mic.setAudio(sound(-0.3, 1.8, -3));
  fail = true;
  d.handle({ op: 'start', id: 'b', language: 'de' });
  await at('b', 'listening');
  await sleep(2300);
  d.handle({ op: 'stop', id: 'b' });
  assert.deepEqual([(await at('b', 'error')).code, (await at('b', 'error')).retry], ['killed', true]);
  fail = false;
  await sleep(250);
  d.handle({ op: 'start', id: 'c', retry: true, language: 'de' });
  await at('c', 'listening');
  await sleep(300);
  d.handle({ op: 'stop', id: 'c' });
  assert.match((await at('c', 'done')).text, /^eins zwei drei/, 'der Ton war noch da');
  mic.setAudio(Buffer.alloc(0));
  await sleep(250);
  d.handle({ op: 'start', id: 'd' });
  await at('d', 'listening');
  d.handle({ op: 'cancel', id: 'd' });
  assert.equal((await at('d', 'cancelled')).text, '');
  d.shutdown();
  await mic.close?.();
});

test('Gespräch: hört zu, antwortet in Häppchen, lässt sich unterbrechen und nennt, was fehlt', async () => {
  const { local, add } = setup(),
    out = [],
    client = {},
    talk = createTalk({
      local,
      micSocket: path.join(TMP, 'mic2'),
      send: (c, m) => out.push(m),
      timing: { done: 300, open: 500 }
    }),
    has = f => until(() => out.find(f));
  talk.handle(client, { type: 'talk:start', id: '0', lang: 'de' });
  const no = await has(m => m.phase === 'error');
  assert.deepEqual([no.code, no.need], ['nomodel', ['listen', 'chat', 'speak']]);
  for (const id of ['tiny', 'ears', 'voice']) await add(id);
  const mic = new FakeMic(path.join(TMP, 'mic2'));
  await mic.listen();
  mic.setAudio(sound(-0.4, 1.4, -30));
  mic.arm('t');
  talk.handle(client, { type: 'talk:start', id: '1', lang: 'de' });
  const heard = await has(m => m.id === '1' && m.phase === 'thinking');
  assert.match(heard.said, /^eins zwei/);
  const first = await has(m => m.type === 'talk:audio');
  assert.equal(first.n, 0);
  assert.ok(readWav(Buffer.from(first.wav, 'base64')).pcm.length > 1000);
  assert.ok(out.some(m => m.type === 'talk:level'));
  const before = out.length;
  talk.handle({}, { type: 'talk:stop', id: '1' });
  assert.equal(talk.active(), true, 'fremde Verbindung zählt nicht');
  talk.handle(client, { type: 'talk:tap', id: '1' });
  await until(() => out.slice(before).some(m => m.phase === 'listening'));
  talk.gone(client);
  assert.equal(talk.active(), false);
  assert.equal(out.at(-1).phase, 'ended');
  await mic.close?.();
});

/* ---------- Eingebauter Agent ---------- */
test('Agent: Werkzeuge ändern nur, was eindeutig ist, und melden verständliche Fehler', async () => {
  const cwd = fs.mkdtempSync(path.join(TMP, 'w-')),
    at = p => path.resolve(cwd, String(p)),
    use = (n, a) => useTool(n, a, { cwd, at });
  assert.deepEqual([...CHANGES].sort(), ['edit_file', 'run', 'write_file']);
  for (const t of TOOLS) assert.ok(t.function.parameters.required.length);
  assert.match((await use('write_file', { path: 'a/n.txt', content: 'eins\nzwei\nzwei\n' })).text, /Created/);
  assert.equal((await use('edit_file', { path: 'a/n.txt', old: 'zwei', new: 'x' })).error, true, 'doppelt');
  assert.equal((await use('edit_file', { path: 'a/n.txt', old: 'drei', new: 'x' })).error, true);
  const ok = await use('edit_file', { path: 'a/n.txt', old: 'eins', new: '$& neu' });
  assert.equal(fs.readFileSync(path.join(cwd, 'a/n.txt'), 'utf8'), '$& neu\nzwei\nzwei\n');
  assert.equal(ok.extra.structuredPatch[0].newStart, 1);
  assert.match((await use('list_dir', { path: '.' })).text, /a\//);
  assert.match((await use('read_file', { path: 'fehlt' })).text, /does not exist/);
  assert.match((await use('run', { command: 'echo hallo; exit 3' })).text, /hallo[\s\S]*exit code 3/);
  assert.equal((await use('tanzen', {})).error, true);
});
