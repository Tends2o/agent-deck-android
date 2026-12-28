// Lokale Modelle: Engines, Modelle und Aufträge unter einem Dach, dazu eine feste Adresse für alle Programme.
//   /local/v1/…   wie bei OpenAI und Anthropic (Schlüssel aus <state>/local/key)
//   /api/local/…  Verwaltung für die Oberfläche (Verbindungsschlüssel der App)
//   ctl.sock      beides für Programme dieser App, z. B. deck-models und den eingebauten Agenten
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import Busboy from 'busboy';
import { LocalError, createCache, freeBytes, readJson, writeJson } from './fetch.mjs';
import { childEnv, createEngines, run } from './engines.mjs';
import { createModels, idOf } from './models.mjs';
import { ask, askJson, createRunner, memory } from './runner.mjs';
import { TASKS } from './recipe.mjs';
import { cuts, readWav } from './audio.mjs';
import { hear } from './hear.mjs';

const MB = 1024 * 1024;
const send = (res, status, value) => {
  if (res.headersSent) return res.destroy();
  const b = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
};

function raw(req, limit) {
  return new Promise((ok, no) => {
    const parts = [];
    let n = 0;
    req.on('data', d => {
      n += d.length;
      if (n > limit) {
        no(new LocalError('large', 'Request too large.', { status: 413 }));
        req.destroy();
      } else parts.push(d);
    });
    req.on('end', () => ok(Buffer.concat(parts)));
    req.on('error', no);
  });
}
async function jsonBody(req, limit = MB) {
  const b = await raw(req, limit);
  if (!b.length) return {};
  try {
    const j = JSON.parse(b);
    if (j && typeof j === 'object') return j;
  } catch {}
  throw new LocalError('json', 'Please send valid JSON.');
}

export function createLocal({
  state,
  prefix,
  language = () => 'en',
  onEvent = () => {},
  idleMs,
  fetcher,
  shipped,
  catalogFile,
  readMemory = memory
}) {
  const root = path.join(state, 'local');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, 'local.json');
  const conf = { defaults: {}, jobs: [], ...readJson(file, {}) };
  const saveConf = () => writeJson(file, conf);
  const cache = createCache(path.join(root, 'cache'), { fetcher });
  let rev = 1,
    soon = null,
    stale = [];
  const changed = () => {
    rev++;
    if (!soon) {
      soon = setTimeout(() => {
        soon = null;
        onEvent({ type: 'local:rev', rev });
      }, 120);
      soon.unref?.();
    }
  };

  const engines = createEngines({
    root,
    prefix,
    cache,
    fetcher,
    shipped,
    onChange: changed,
    verify,
    release: async id => {
      await runner.unload({ engine: id });
      await ear.unload({ engine: id });
    }
  });
  const models = createModels({ root, prefix, engines, cache, fetcher, catalogFile, onChange: changed, readMemory });
  // Zwei Plätze: einer für Denkendes (Chat, Suche), einer fürs Zuhören. So geht Diktieren, während ein Modell antwortet.
  const runner = createRunner({ root, prefix, engines, idleMs, onChange: changed, readMemory });
  const ear = createRunner({ name: 'ear', root, prefix, engines, idleMs: 90e3, onChange: changed, readMemory });

  /* ---------- Schlüssel ---------- */
  const keyFile = path.join(root, 'key');
  let key = '';
  try {
    key = fs.readFileSync(keyFile, 'utf8').trim();
  } catch {}
  function newKey() {
    key = 'local-' + crypto.randomBytes(24).toString('base64url');
    fs.writeFileSync(keyFile, key + '\n', { mode: 0o600 });
    return key;
  }
  if (!/^local-[\w-]{20,}$/.test(key)) newKey();
  const keyOK = given => {
    const a = Buffer.from(String(given || '')),
      b = Buffer.from(key);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  /* ---------- Auswahl ---------- */
  function choose(name, task) {
    const list = models.list().filter(m => !task || m.task === task);
    const hit = name && (list.find(m => m.id === name) || list.find(m => m.name.toLowerCase() === String(name).toLowerCase()));
    if (hit) return hit;
    if (name && !/^(auto|default|local|gpt-|whisper-|tts-|text-embedding-|claude-)/i.test(name))
      throw new LocalError('unknown', `Unknown model: ${name}. Installed: ${list.map(m => m.id).join(', ') || 'none'}.`, {
        status: 404
      });
    const best = list.find(m => m.id === conf.defaults[task]) || ranked(list)[0];
    if (!best)
      throw new LocalError('nomodel', `No model for "${task}" is installed. Open "Local models" in Agent Deck.`, {
        status: 404,
        task
      });
    return best;
  }
  /** Ohne eigene Wahl: erst was läuft, dann was die Sprache kann, dann die Güte laut Liste. */
  const WORTH = { best: 6, balanced: 5, fast: 5, tools: 4, eyes: 4, strong: 4, languages: 3, voices: 3, tiny: 1, quick: 0 };
  function ranked(list, prefer = '') {
    const lang = String(language()).slice(0, 2).toLowerCase(),
      shelf = new Map(models.shelf().map(m => [m.id, m]));
    const worth = m =>
      (m.checked?.ok === false ? -100 : 0) +
      (m.langs?.length && !m.langs.includes(lang) ? -20 : 0) +
      (shelf.get(m.id)?.note === prefer ? 10 : 0) +
      (WORTH[shelf.get(m.id)?.note] ?? 3);
    return [...list].sort((x, y) => worth(y) - worth(x) || y.at - x.at);
  }
  /** Im Gespräch zählt Tempo: eigene Wahl, sonst das flotte Modell. */
  const forTalk = () => {
    const l = models.list().filter(m => m.task === 'chat');
    return l.find(m => m.id === conf.talk) || ranked(l, 'fast')[0];
  };
  function defaults() {
    const out = {};
    for (const t of TASKS) {
      const l = models.list().filter(m => m.task === t);
      if (l.length) out[t] = (l.find(m => m.id === conf.defaults[t]) || ranked(l)[0]).id;
    }
    const k = forTalk();
    if (k) out.talk = k.id;
    return out;
  }
  function settle() {
    // nach Installation oder Löschen: Wahl vergessen, die es nicht mehr gibt
    for (const [t, id] of Object.entries(conf.defaults)) if (!models.get(id)) delete conf.defaults[t];
    if (conf.talk && !models.get(conf.talk)) delete conf.talk;
    saveConf();
    changed();
  }

  /* ---------- Sprache ---------- */
  const langFor = (m, want) => {
    const l = String(want && want !== 'auto' ? want : language())
      .slice(0, 2)
      .toLowerCase();
    return !m.langs?.length || m.langs.includes(l) ? l : m.langs.includes('en') ? 'en' : m.langs[0];
  };
  const tmpFile = ext => {
    const d = path.join(root, 'tmp');
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    return path.join(d, crypto.randomBytes(8).toString('hex') + ext);
  };

  async function toWav(buf) {
    if (buf.toString('latin1', 0, 4) === 'RIFF') return buf;
    const ff = path.join(prefix, 'bin', 'ffmpeg');
    if (!fs.existsSync(ff)) throw new LocalError('wav', 'Please send a WAV file, or install ffmpeg for other formats.');
    const from = tmpFile('.in'),
      to = tmpFile('.wav');
    try {
      await fsp.writeFile(from, buf, { mode: 0o600 });
      const r = await run(
        [ff, '-v', 'error', '-nostdin', '-y', '-i', from, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', to],
        { env: childEnv(prefix), timeout: 120000 }
      );
      if (r.code !== 0) throw new LocalError('wav', 'This sound file cannot be read.');
      return await fsp.readFile(to);
    } finally {
      await fsp.rm(from, { force: true });
      await fsp.rm(to, { force: true });
    }
  }

  const earVars = (m, lang) => ({ lang: langFor(m, lang), wishlang: lang && lang !== 'auto' ? String(lang).slice(0, 2) : '' });
  /** Ein Stück Ton (höchstens rund 25 s) erkennen. Das Modell bleibt danach noch kurz geladen. */
  async function hearPiece(pcm, rate, { model, lang, signal, version } = {}) {
    const m = typeof model === 'object' ? model : choose(model, 'listen'),
      kind = engines.recipe(m.engine).kinds.find(k => k.id === m.kind);
    if (kind?.mode === 'command') {
      const f = tmpFile('.wav');
      try {
        await fsp.writeFile(f, (await import('./audio.mjs')).writeWav(pcm, rate), { mode: 0o600 });
        return await ear.command(m, { inputs: [f], ...earVars(m, lang) }, { signal, version });
      } finally {
        await fsp.rm(f, { force: true });
      }
    }
    const s = await ear.acquire(m, { signal, version, vars: earVars(m, lang) });
    try {
      return await hear(s, pcm, rate, { signal });
    } finally {
      s.release();
    }
  }
  async function listen(wav, { model, lang, signal, version } = {}) {
    const m = typeof model === 'object' ? model : choose(model, 'listen'),
      { pcm, rate } = readWav(await toWav(wav)),
      out = [];
    for (const [a, b] of cuts(pcm, rate))
      out.push(await hearPiece(pcm.subarray(a, b), rate, { model: m, lang, signal, version }));
    return { text: out.filter(Boolean).join(' '), model: m.id, seconds: pcm.length / rate };
  }
  /** Hält das Hör-Modell für ein ganzes Gespräch geladen. */
  async function leaseEar(lang, signal) {
    const m = choose('', 'listen'),
      kind = engines.recipe(m.engine).kinds.find(k => k.id === m.kind);
    return kind?.mode === 'server' ? ear.acquire(m, { signal, vars: earVars(m, lang) }) : { release() {} };
  }
  /** Schon laden, sobald jemand das Mikrofon antippt. */
  async function warmEar(lang) {
    const m = choose('', 'listen'),
      kind = engines.recipe(m.engine).kinds.find(k => k.id === m.kind);
    if (kind?.mode === 'server') (await ear.acquire(m, { vars: earVars(m, lang) })).release();
  }

  async function speak(text, { model, lang, voice, speed, steps = 5, signal, version } = {}) {
    const m = typeof model === 'object' ? model : choose(model, 'speak'),
      out = tmpFile('.wav');
    text = String(text || '')
      .replace(/[\0-\x1f]+/g, ' ')
      .trim()
      .slice(0, 6000);
    if (!text) throw new LocalError('empty', 'There is no text to speak.');
    voice ??= m.voice || 0;
    speed ??= m.speed || 1;
    try {
      await runner.command(
        m,
        {
          text: text.startsWith('-') ? ' ' + text : text,
          lang: langFor(m, lang),
          voice: Math.max(0, Math.min(500, Math.trunc(Number(voice)) || 0)),
          speed: Math.max(0.5, Math.min(2, Number(speed) || 1)),
          steps,
          out
        },
        { signal, version }
      );
      return await fsp.readFile(out);
    } finally {
      await fsp.rm(out, { force: true });
    }
  }

  /* ---------- Probe ---------- */
  const testSound = path.join(path.dirname(new URL(import.meta.url).pathname), 'hello.wav');
  /** Lässt ein Modell einmal wirklich arbeiten. Ergebnis und Tempo stehen danach beim Modell. */
  async function probe(m, { signal, version, keep = true } = {}) {
    const at = Date.now(),
      recipe = engines.recipe(m.engine),
      kind = recipe.kinds.find(k => k.id === m.kind),
      v = version || engines.installed(m.engine);
    let r = { ok: false, version: v, at };
    try {
      if (!kind) throw new LocalError('kind', `${recipe.name} no longer knows this kind of model.`);
      if (kind.mode === 'server' && kind.task !== 'listen') {
        const s = await runner.acquire(m, { signal, version });
        try {
          const t = kind.try;
          if (t) {
            const a = await askJson(s.where, {
              method: 'POST',
              path: t.path,
              body: { model: m.id, ...t.body },
              timeout: 90000,
              signal
            });
            if (a.status !== 200 || (t.expect && !a.text.includes(t.expect)))
              throw new LocalError('start', `${m.name} does not answer.`, { detail: a.text.slice(0, 300) });
            const speed = t.speed?.split('.').reduce((o, k) => o?.[k], a.json);
            if (speed > 0) r.speed = Math.round(speed * 10) / 10;
          }
          r.load = s.loadMs;
        } finally {
          s.release();
        }
      } else if (kind.task === 'speak') {
        const wav = readWav(await speak(kind.try?.text || 'One, two, three.', { model: m, lang: 'en', signal, version }));
        if (wav.pcm.length < wav.rate * 0.3) throw new LocalError('start', `${m.name} stays silent.`);
        r.took = Date.now() - at;
      } else {
        const h = await listen(await fsp.readFile(testSound), { model: m, lang: 'en', signal, version });
        if (!h.text) throw new LocalError('start', `${m.name} hears nothing.`);
        r.heard = h.text.slice(0, 80);
        r.took = Date.now() - at;
      }
      r.ok = true;
    } catch (e) {
      if (e.code === 'cancelled') throw e;
      r = { ...r, error: e.code || 'start', message: e.message, detail: String(e.detail || '').slice(0, 900) };
    }
    if (keep && models.get(m.id)) models.put({ ...models.get(m.id), checked: r });
    return r;
  }

  /** Nach einem Engine-Wechsel: Was vorher lief, muss auch jetzt laufen. Speichermangel zählt nicht als Fehler. */
  async function verify(engine, version, { signal, onStage } = {}) {
    const out = [],
      mine = models.list().filter(m => m.engine === engine);
    for (const [i, m] of mine.entries()) {
      onStage?.('models', i, mine.length, m.name);
      const r = await probe(m, { signal, version, keep: false }),
        soft = ['memory', 'killed'].includes(r.error);
      out.push({ id: m.id, name: m.name, ok: r.ok || soft, before: m.checked?.ok !== false, error: r.message });
      if (r.ok) models.put({ ...m, checked: r });
    }
    if (mine.length) {
      await runner.unload({ engine });
      await ear.unload({ engine });
    }
    return out;
  }

  /* ---------- Aufträge ---------- */
  const jobs = new Map();
  for (const j of conf.jobs) jobs.set(j.id, { ...j, state: 'paused' });
  let line = Promise.resolve();
  const viewJob = ({ control, ...j }) => j;
  const keepJobs = () => {
    conf.jobs = [...jobs.values()]
      .filter(j => j.want && j.state !== 'done')
      .map(({ id, kind, name, want, done, total }) => ({ id, kind, name, want, done, total }));
    saveConf();
  };
  function job(id, kind, name, want, fn) {
    const old = jobs.get(id);
    if (old && ['waiting', 'working'].includes(old.state)) return viewJob(old);
    const j = {
      id,
      kind,
      name,
      want,
      state: 'waiting',
      stage: '',
      done: old?.done || 0,
      total: old?.total || 0,
      note: '',
      error: null,
      control: new AbortController()
    };
    jobs.set(id, j);
    keepJobs();
    changed();
    let told = 0;
    const onStage = (stage, done, total, note) => {
      const fresh = stage !== j.stage;
      Object.assign(j, { stage, done: done ?? (fresh ? 0 : j.done), total: total ?? (fresh ? 0 : j.total), note: note || '' });
      if (fresh || Date.now() - told > 350) {
        told = Date.now();
        onEvent({ type: 'local:job', job: viewJob(j) });
      }
    };
    line = line.then(async () => {
      if (jobs.get(id) !== j) return;
      if (j.control.signal.aborted) {
        jobs.delete(id);
        keepJobs();
        changed();
        return;
      }
      j.state = 'working';
      changed();
      try {
        j.result = await fn({ signal: j.control.signal, onStage });
        j.state = 'done';
      } catch (e) {
        if (e.code === 'cancelled') j.state = 'cancelled';
        else {
          j.state = 'failed';
          j.error = {
            code: e.code && e instanceof LocalError ? e.code : 'failed',
            message: e.message,
            detail: e.detail || '',
            models: e.models,
            engine: e.engine,
            arch: e.arch,
            need: e.need,
            free: e.free
          };
          if (!(e instanceof LocalError)) console.error('[local]', e);
        }
      }
      keepJobs();
      changed();
      if (j.state === 'done' || j.state === 'cancelled') {
        const t = setTimeout(
          () => {
            if (jobs.get(id) === j) {
              jobs.delete(id);
              changed();
            }
          },
          j.state === 'done' ? 4000 : 0
        );
        t.unref?.();
      }
    });
    return viewJob(j);
  }

  function addModel(want) {
    const id = 'model:' + (want.id || idOf((want.file || want.asset || want.repo || '').split('/').at(-1)));
    const name =
      models.shelf().find(m => m.id === want.id)?.name ||
      want.name ||
      (want.file || want.asset || want.repo || '').split('/').at(-1);
    return job(id, 'model', String(name).slice(0, 120), want, async ({ signal, onStage }) => {
      const engine = want.asset ? 'sherpa' : want.repo ? 'llama' : models.shelf().find(m => m.id === want.id)?.engine;
      if (engine && !engines.installed(engine))
        await engines.install(engine, {
          signal,
          onStage: (s, a, b, n) => onStage('engine-' + s, a, b, n || engines.recipe(engine).name)
        });
      onStage('look');
      const m = await models.install(await models.plan(want), { signal, onStage });
      onStage('try');
      const r = await probe(m, { signal });
      settle();
      return { id: m.id, ok: r.ok };
    });
  }
  const addEngine = (id, { force } = {}) => {
    const r = engines.recipe(id);
    return job('engine:' + id, 'engine', r.name, null, ({ signal, onStage }) => engines.install(id, { signal, force, onStage }));
  };
  async function cancel(id) {
    const j = jobs.get(id);
    if (!j) return;
    j.control?.abort();
    if (!['working', 'waiting'].includes(j.state)) {
      jobs.delete(id);
      keepJobs();
      changed();
      await tidy();
    }
  }
  const tidy = () => models.sweep([...jobs.values()].filter(j => j.kind === 'model').map(j => j.id.slice(6)));

  async function view() {
    const mem = readMemory();
    return {
      rev,
      engines: engines.list(),
      problems: engines.problems(),
      models: models.list().map(({ dir: _, ...m }) => ({ ...m, outdated: stale.includes(m.id) })),
      shelf: models.shelf(),
      defaults: defaults(),
      jobs: [...jobs.values()].map(viewJob),
      running: runner.status(),
      hearing: ear.status(),
      memory: mem,
      storage: { free: await freeBytes(root), models: models.list().reduce((n, m) => n + m.size, 0) },
      base: '/local/v1'
    };
  }

  /* ---------- Verwaltung ---------- */
  async function control(req, res, p, q) {
    const at = `${req.method} ${p}`,
      body = req.method === 'GET' || req.method === 'DELETE' ? {} : await jsonBody(req);
    const id = decodeURIComponent(p.split('/')[2] || '');
    if (at === 'GET /') return send(res, 200, await view());
    if (at === 'POST /check') {
      const failed = await engines.checkAll({ fresh: body.fresh === true });
      stale = await models.outdated({ maxAge: body.fresh === true ? 60e3 : undefined });
      changed();
      return send(res, 200, { failed, view: await view() });
    }
    if (at === 'GET /search')
      return send(res, 200, { hits: await models.search(q.get('q'), TASKS.includes(q.get('task')) ? q.get('task') : 'chat') });
    if (at === 'GET /repo') return send(res, 200, await models.repo(String(q.get('name') || '')));
    if (at === 'POST /models')
      return send(
        res,
        202,
        addModel({
          id: body.id,
          repo: body.repo,
          file: body.file,
          mmproj: body.mmproj,
          asset: body.asset,
          tag: body.tag,
          name: body.name
        })
      );
    if (at === 'DELETE /jobs') {
      await cancel(q.get('id'));
      return send(res, 200, { ok: true });
    }
    if (at === 'GET /key') return send(res, 200, { key, base: '/local/v1' });
    if (at === 'POST /key') {
      newKey();
      return send(res, 200, { key, base: '/local/v1' });
    }
    if (at === 'POST /unload') {
      await runner.unload();
      await ear.unload();
      return send(res, 200, { ok: true });
    }
    if (at === 'POST /draft') return send(res, 200, await engines.draft(body.repo));
    if (at === 'POST /recipes') {
      const r = engines.addRecipe(body);
      return send(res, 200, { id: r.id, name: r.name });
    }
    if (p.startsWith('/recipes/') && req.method === 'GET') {
      const { custom, replaces, ...r } = engines.recipe(id);
      return send(res, 200, r);
    }
    if (p.startsWith('/recipes/') && req.method === 'DELETE') {
      await engines.removeRecipe(id);
      return send(res, 200, { ok: true });
    }
    if (/^\/engines\/[^/]+$/.test(p) && req.method === 'POST')
      return send(res, 202, addEngine(id, { force: body.force === true }));
    if (/^\/engines\/[^/]+$/.test(p) && req.method === 'DELETE') {
      await engines.remove(id);
      return send(res, 200, { ok: true });
    }
    if (/^\/engines\/[^/]+\/back$/.test(p) && req.method === 'POST') return send(res, 200, await engines.rollback(id));
    if (/^\/models\/[^/]+$/.test(p)) {
      const m = models.get(id);
      if (!m) throw new LocalError('unknown', `Unknown model: ${id}`, { status: 404 });
      if (req.method === 'DELETE') {
        await runner.unload({ model: id });
        await ear.unload({ model: id });
        await models.remove(id);
        settle();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'PATCH') {
        if (typeof body.think === 'boolean') m.think = body.think;
        if (body.voice !== undefined) m.voice = Math.max(0, Math.min(500, Math.trunc(Number(body.voice)) || 0));
        if (body.speed !== undefined) m.speed = Math.max(0.5, Math.min(2, Number(body.speed) || 1));
        if (body.ctx !== undefined) m.ctx = Math.max(0, Math.min(131072, Math.trunc(Number(body.ctx)) || 0));
        models.put(m);
        if (body.default === true) {
          conf.defaults[m.task] = id;
          saveConf();
          changed();
        }
        if (body.talk === true && m.task === 'chat') {
          conf.talk = id;
          saveConf();
          changed();
        }
        return send(res, 200, { ok: true });
      }
    }
    if (/^\/models\/[^/]+\/try$/.test(p) && req.method === 'POST') {
      const m = models.get(id);
      if (!m) throw new LocalError('unknown', `Unknown model: ${id}`, { status: 404 });
      return send(res, 200, await probe(m));
    }
    if (at === 'POST /speak') {
      const wav = await speak(body.text, { model: body.model, lang: body.lang, voice: body.voice, speed: body.speed });
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
      return res.end(wav);
    }
    throw new LocalError('unknown', 'Not found.', { status: 404 });
  }

  /* ---------- Adresse für Programme ---------- */
  const TASK_OF = { '/v1/embeddings': 'embed', '/v1/rerank': 'rerank' };
  async function v1(req, res, p) {
    const gone = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) gone.abort();
    });
    if (req.method === 'GET' && p === '/v1/models')
      return send(res, 200, {
        object: 'list',
        data: models
          .list()
          .map(m => ({
            id: m.id,
            object: 'model',
            created: Math.floor(m.at / 1000),
            owned_by: 'local',
            name: m.name,
            task: m.task,
            vision: m.vision,
            context: m.ctx || engines.recipe(m.engine).kinds.find(k => k.id === m.kind)?.ctx || null,
            default: defaults()[m.task] === m.id
          }))
      });
    if (req.method !== 'POST') throw new LocalError('unknown', 'Not found.', { status: 404 });
    if (p === '/v1/audio/transcriptions') {
      const f = await new Promise((ok, no) => {
        const out = { file: null };
        let bb;
        try {
          bb = Busboy({ headers: req.headers, limits: { fileSize: 64 * MB, files: 1 } });
        } catch {
          no(new LocalError('form', 'Please send a form with a file.'));
          return;
        }
        bb.on('file', (_, s) => {
          const parts = [];
          s.on('data', d => parts.push(d));
          s.on('limit', () => no(new LocalError('large', 'The recording is too large.', { status: 413 })));
          s.on('end', () => {
            out.file = Buffer.concat(parts);
          });
        });
        bb.on('field', (k, v) => {
          out[k === 'file' ? '_' : k] = v;
        });
        bb.on('close', () => ok(out));
        bb.on('error', no);
        req.pipe(bb);
      });
      if (!f.file?.length) throw new LocalError('form', 'Please send a form with a file.');
      const r = await listen(f.file, { model: f.model, lang: f.language, signal: gone.signal });
      if (f.response_format === 'text') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(r.text + '\n');
      }
      return send(
        res,
        200,
        f.response_format === 'verbose_json' ? { text: r.text, duration: r.seconds, model: r.model } : { text: r.text }
      );
    }
    const body = await jsonBody(req, 64 * MB);
    if (p === '/v1/audio/speech') {
      const wav = await speak(body.input, {
        model: body.model,
        voice: body.voice,
        speed: body.speed,
        lang: body.lang,
        signal: gone.signal
      });
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
      return res.end(wav);
    }
    const m = choose(body.model, TASK_OF[p] || 'chat'),
      kind = engines.recipe(m.engine).kinds.find(k => k.id === m.kind);
    if (!kind?.paths?.includes(p)) throw new LocalError('unknown', `${m.name} does not offer ${p}.`, { status: 404 });
    const s = await runner.acquire(m, { signal: gone.signal });
    try {
      const out = Buffer.from(JSON.stringify({ ...body, model: m.id }));
      await new Promise((ok, no) => {
        const up = ask(
          s.where,
          {
            method: 'POST',
            path: p,
            signal: gone.signal,
            headers: { 'Content-Type': 'application/json', 'Content-Length': out.length }
          },
          r => {
            const h = {
              'Content-Type': r.headers['content-type'] || 'application/json',
              'X-Local-Load-Ms': String(s.loadMs || 0)
            };
            if (r.headers['content-length']) h['Content-Length'] = r.headers['content-length'];
            res.writeHead(r.statusCode, h);
            r.on('error', no);
            r.on('end', ok);
            r.on('close', ok);
            r.pipe(res);
          }
        );
        up.on('error', e =>
          gone.signal.aborted
            ? ok()
            : no(
                new LocalError(
                  s.alive() ? 'start' : 'killed',
                  s.alive() ? e.message : `Android ended ${m.name}. Ask again, or choose a smaller model.`,
                  { status: 502 }
                )
              )
        );
        up.end(out);
      });
    } finally {
      s.release();
    }
  }

  /** Einstieg für den Server. p ohne Vorsatz: „/v1/…“ für Programme, alles andere ist Verwaltung. */
  async function handle(req, res, p, q) {
    try {
      await (p.startsWith('/v1/') ? v1(req, res, p) : control(req, res, p, q));
    } catch (e) {
      if (e.code === 'cancelled' && res.destroyed) return;
      const known = e instanceof LocalError;
      if (!known) console.error('[local]', e);
      const { code, message, detail, models: names, engine, arch, need, free, task } = e;
      send(
        res,
        known ? e.status : 500,
        p.startsWith('/v1/')
          ? { error: { message, type: known ? 'invalid_request_error' : 'server_error', code } }
          : { error: message, code: known ? code : 'failed', detail, models: names, engine, arch, need, free, task }
      );
    }
  }

  const sock = path.join(root, 'ctl.sock');
  let ctl = null;
  function listenSocket() {
    fs.rmSync(sock, { force: true });
    ctl = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://local');
      handle(req, res, u.pathname, u.searchParams);
    });
    ctl.requestTimeout = 0;
    ctl.timeout = 0;
    return new Promise((ok, no) => {
      ctl.on('error', no);
      const old = process.umask(0o177);
      ctl.listen(sock, () => {
        process.umask(old);
        fs.chmodSync(sock, 0o600);
        ok(sock);
      });
    });
  }
  const sweepSoon = setTimeout(() => {
    tidy().catch(() => {});
  }, 15000);
  sweepSoon.unref?.();

  return {
    root,
    handle,
    view,
    listenSocket,
    engines,
    models,
    runner,
    ear,
    listen,
    hearPiece,
    warmEar,
    leaseEar,
    language,
    speak,
    probe,
    addModel,
    addEngine,
    cancel,
    choose,
    forTalk,
    settle,
    bearerOK: h => keyOK(/^Bearer (.+)$/.exec(h || '')?.[1] || h),
    has: task => models.list().some(m => m.task === task),
    rev: () => rev,
    idle: () => line,
    close() {
      clearTimeout(soon);
      clearTimeout(sweepSoon);
      for (const j of jobs.values())
        if (j.state === 'working') {
          j.state = 'paused';
        }
      keepJobs();
      for (const j of jobs.values()) j.control?.abort();
      runner.closeSync();
      ear.closeSync();
      try {
        ctl?.close();
        ctl?.closeAllConnections?.();
      } catch {}
      fs.rmSync(sock, { force: true });
    }
  };
}
