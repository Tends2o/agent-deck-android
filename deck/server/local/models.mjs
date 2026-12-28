// Modelle auf diesem Telefon: Verzeichnis, Vorauswahl, Suche und Installation.
// Was passt, entscheidet nicht eine Liste im Programm, sondern die Engine, die gerade installiert ist.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { LocalError, download, freeBytes, readJson, writeJson } from './fetch.mjs';
import { childEnv, run } from './engines.mjs';
import { filesIn, kindFor, re } from './recipe.mjs';
import { memory } from './runner.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const HF = 'https://huggingface.co',
  SHERPA = 'https://api.github.com/repos/k2-fsa/sherpa-onnx/releases/tags/';
const REPO = /^(?!\.)[\w.-]+\/(?!\.)[\w.-]+$/,
  FILE = /^[\w.()+ -]+(?:\/[\w.()+ -]+){0,3}$/;
const SPEECH_TAGS = { listen: 'asr-models', speak: 'tts-models' };
export const idOf = s =>
  String(s)
    .toLowerCase()
    .replace(/\.(gguf|tar\.\w+|zip)$/, '')
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 70);

/** Welche Größe geht hier? Ein Modell teilt sich den Speicher mit Android, der App und den Sitzungen. */
export function fits(size, total) {
  return !total || size <= total * 0.27 ? 'good' : size <= total * 0.42 ? 'tight' : 'no';
}

// ARM-Kerne rechnen Q4_0 am schnellsten: Die Engine ordnet die Zahlen beim Laden für den Prozessor um.
const QUANTS = [
  /(^|[-_.])Q4_0([-_.]|$)/i,
  /Q4_K_M/i,
  /Q4_K_S/i,
  /UD-Q4_K_XL/i,
  /(^|[-_.])Q2_0/i,
  /IQ4/i,
  /Q4/i,
  /Q8_0/i,
  /Q5/i,
  /Q6/i
];
const quantRank = n => {
  const i = QUANTS.findIndex(q => q.test(n));
  return i < 0 ? 99 : i;
};
const quantOf = n => n.match(/(?:UD-)?I?Q\d+(?:_[0-9A-Z]+)*|BF16|F16|F32|NVFP4/i)?.[0].toUpperCase() || '';

/** Welche Art käme dem Namen nach in Frage? Sicher ist es erst mit den Dateien. */
const kindOf = (recipe, name, task) =>
  recipe.kinds.find(k => k.task === task && !(k.notName && re(k.notName).test(name)) && (!k.name || re(k.name).test(name)));

const slimModel = m => ({
  repo: m.id,
  downloads: m.downloads || 0,
  likes: m.likes || 0,
  gated: !!m.gated,
  at: m.lastModified || '',
  params: m.gguf?.total || 0,
  arch: m.gguf?.architecture || '',
  ctx: m.gguf?.context_length || 0,
  license: (m.tags || []).find(t => t.startsWith('license:'))?.slice(8) || '',
  files: (m.siblings || [])
    .map(f => ({ name: f.rfilename, size: f.size || 0, sha256: f.lfs?.sha256 || '' }))
    .filter(f => /\.gguf$/i.test(f.name)),
  rev: m.sha || ''
});

export function createModels({
  root,
  prefix,
  engines,
  cache,
  fetcher = fetch,
  catalogFile = path.join(HERE, 'catalog.json'),
  onChange = () => {},
  readMemory = memory
}) {
  const dir = path.join(root, 'models'),
    tmp = path.join(root, 'tmp');
  let all = null;

  function load() {
    if (all) return all;
    all = new Map();
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {}
    for (const n of names) {
      const m = readJson(path.join(dir, n, 'model.json'));
      if (m?.id === n && m.engine) all.set(n, m);
    }
    return all;
  }
  const withDir = m => m && { ...m, dir: path.join(dir, m.id) };
  const list = () => [...load().values()].sort((a, b) => b.at - a.at).map(withDir);
  const get = id => withDir(load().get(id));
  function put(m) {
    const { dir: _, ...clean } = m;
    load().set(m.id, clean);
    writeJson(path.join(dir, m.id, 'model.json'), clean);
    onChange();
    return withDir(clean);
  }

  let catalog = null;
  const readCatalog = () => (catalog ||= readJson(catalogFile, { models: [] }));

  /** Vorauswahl mit dem, was für dieses Gerät gilt: passt es in den Speicher, ist es schon da, kann die Engine es. */
  function shelf() {
    const { total } = readMemory();
    return readCatalog().models.map(m => ({
      ...m,
      fit: fits(m.size, total),
      installed: load().has(m.id),
      supported: m.arch ? engines.supports(m.engine, m.arch) : null
    }));
  }

  /** Aktuelle Dateien eines Hugging-Face-Verzeichnisses, mit Prüfsummen. */
  async function repo(name, { maxAge = 3600e3 } = {}) {
    if (!REPO.test(name)) throw new LocalError('repo', 'Enter a model as "owner/name".');
    const m = await cache.load(`${HF}/api/models/${name}?blobs=true`, { maxAge, pick: slimModel });
    const { total } = readMemory();
    const plain = m.files.filter(
      f => !/(^|[-_/.])(mmproj|mtp|imatrix|draft)[-_.]/i.test(f.name) && !/-\d{5}-of-\d{5}/.test(f.name) && f.size
    );
    const files = plain
      .map(f => ({ ...f, quant: quantOf(f.name), fit: fits(f.size, total) }))
      .sort((a, b) => quantRank(a.name) - quantRank(b.name) || a.size - b.size);
    const small = /embed|rerank|bert/i.test(name + m.arch) ? files.find(f => /Q8_0/i.test(f.name) && f.fit !== 'no') : null;
    const best = small || files.find(f => f.fit !== 'no') || null;
    const eyes =
      m.files
        .filter(f => /mmproj/i.test(f.name) && f.size)
        .sort((a, b) => /Q8/i.test(b.name) - /Q8/i.test(a.name) || a.size - b.size)[0] || null;
    return {
      ...m,
      files: files.map(f => ({ ...f, best: f === best })),
      mmproj: eyes,
      supported: engines.supports('llama', m.arch)
    };
  }

  async function speech(task) {
    const tag = SPEECH_TAGS[task];
    return cache.load(SHERPA + tag, {
      maxAge: 24 * 3600e3,
      pick: r =>
        (r.assets || [])
          .filter(a => /\.(tar\.bz2|zip|txt|onnx|bin)$/.test(a.name))
          .map(a => ({ name: a.name, size: a.size, at: a.updated_at, sha256: (a.digest || '').replace(/^sha256:/, '') }))
    });
  }

  /** Sucht überall gleichzeitig. Ohne Suchwort: was gerade viel genutzt wird und klein genug ist. */
  async function search(q, task = 'chat') {
    q = String(q || '')
      .trim()
      .slice(0, 80);
    const { total } = readMemory();
    if (task === 'listen' || task === 'speak') {
      const recipe = engines.recipe('sherpa'),
        words = q.toLowerCase().split(/\s+/).filter(Boolean);
      return (
        (await speech(task))
          .filter(
            a =>
              words.every(w => a.name.toLowerCase().includes(w)) &&
              a.size > 5e6 &&
              /\.(tar\.bz2|zip)$/.test(a.name) &&
              !/rknn|qnn|rk35|ascend|axera|streaming|espeak-ng-data|\d+-seconds/i.test(a.name)
          )
          // Ob es wirklich läuft, zeigen erst die Dateien. Der Name verrät aber, ob eine Art in Frage kommt.
          .filter(a => kindOf(recipe, a.name, task))
          .map(a => ({
            asset: a.name,
            tag: SPEECH_TAGS[task],
            title: a.name.replace(/\.(tar\.bz2|zip)$/, '').replace(/^sherpa-onnx-/, ''),
            size: a.size,
            at: a.at,
            fit: fits(a.size, total),
            installed: load().has(idOf(a.name))
          }))
          .sort((a, b) => (words.length ? a.size - b.size : String(b.at).localeCompare(String(a.at))))
          .slice(0, 40)
      );
    }
    const term = q || (task === 'embed' ? 'embedding' : task === 'rerank' ? 'reranker' : '');
    const url =
      `${HF}/api/models?filter=gguf&sort=${q ? 'downloads' : 'trendingScore'}&direction=-1&limit=${q ? 60 : 100}${term ? '&search=' + encodeURIComponent(term) : ''}` +
      ['gguf', 'downloads', 'likes', 'gated', 'tags', 'lastModified'].map(x => '&expand[]=' + x).join('');
    const hits = await cache.load(url, { maxAge: 1800e3, pick: l => l.map(slimModel) });
    // Gewichte mit rund einem halben Byte je Parameter: So lässt sich die Größe schätzen, bevor man die Dateien kennt.
    return hits
      .map(m => ({
        repo: m.repo,
        title: m.repo.split('/')[1].replace(/[-_.]?gguf$/i, ''),
        by: m.repo.split('/')[0],
        size: Math.round(m.params * 0.62),
        about: true,
        downloads: m.downloads,
        likes: m.likes,
        gated: m.gated,
        license: m.license,
        arch: m.arch,
        at: m.at,
        fit: m.params ? fits(m.params * 0.62, total) : 'no',
        supported: engines.supports('llama', m.arch),
        installed: list().some(x => x.source?.repo === m.repo)
      }))
      .filter(m => m.fit !== 'no')
      .slice(0, 40);
  }

  /** Aus Vorauswahl, Suchtreffer oder Adresse wird ein Plan mit allen Dateien. */
  async function plan(want) {
    const c = want.id ? readCatalog().models.find(m => m.id === want.id) : null;
    if (want.id && !c) throw new LocalError('unknown', `Unknown model: ${want.id}`, { status: 404 });
    const src = c || want;
    if (src.repo) {
      const r = await repo(src.repo, { maxAge: 60e3 });
      if (r.gated) throw new LocalError('gated', `${src.repo} asks for an agreement on Hugging Face first.`, { status: 403 });
      const pick = src.file ? r.files.find(f => f.name === src.file) : r.files.find(f => f.best);
      if (!pick && src.file && c) {
        const again = r.files.find(f => f.best);
        if (again) return plan({ ...c, id: undefined, file: again.name, as: c });
      }
      if (!pick) throw new LocalError('gone', `${src.repo} has no file that fits this phone.`, { status: 404 });
      if (!(want.as || c)?.arch ? r.arch && r.supported === false : engines.supports('llama', (want.as || c).arch) === false)
        throw new LocalError('arch', `The installed engine does not know "${r.arch}" yet. Update the engine.`, {
          status: 409,
          arch: r.arch
        });
      const all = await cache.load(`${HF}/api/models/${src.repo}?blobs=true`, { maxAge: 3600e3, pick: slimModel });
      const eyes = src.mmproj === false ? null : src.mmproj ? all.files.find(f => f.name === src.mmproj) || r.mmproj : r.mmproj;
      const files = [pick, eyes].filter(Boolean),
        base = want.as || c;
      if (files.some(f => !FILE.test(f.name) || f.name.includes('..'))) throw new LocalError('gone', 'Unexpected file name.');
      return {
        id: base?.id || idOf(pick.name.split('/').at(-1)),
        name:
          base?.name ||
          pick.name
            .split('/')
            .at(-1)
            .replace(/\.gguf$/i, ''),
        engine: 'llama',
        format: 'gguf',
        files: files.map(f => ({
          ...f,
          to: f.name.split('/').at(-1),
          url: `${HF}/${src.repo}/resolve/${r.rev || 'main'}/${f.name.split('/').map(encodeURIComponent).join('/')}`
        })),
        arch: { name: base?.arch || r.arch, ctx: r.ctx, params: r.params },
        license: base?.license || r.license,
        langs: base?.langs,
        args: base?.args,
        ctx: base?.ctx,
        source: { type: 'hf', repo: src.repo, file: pick.name, rev: r.rev, sha256: pick.sha256 }
      };
    }
    if (src.asset) {
      const task = Object.keys(SPEECH_TAGS).find(k => SPEECH_TAGS[k] === src.tag);
      if (!task) throw new LocalError('unknown', 'Unknown source.');
      const offered = await speech(task),
        a = offered.find(x => x.name === src.asset);
      if (!a) throw new LocalError('gone', `${src.asset} is no longer offered.`, { status: 404 });
      const more = (kindOf(engines.recipe('sherpa'), a.name, task)?.extra || [])
        .map(n => offered.find(x => x.name === n))
        .filter(Boolean);
      return {
        id: c?.id || idOf(a.name.replace(/^sherpa-onnx-/, '')),
        name: c?.name || a.name.replace(/\.(tar\.bz2|zip)$/, '').replace(/^sherpa-onnx-/, ''),
        engine: 'sherpa',
        format: 'archive',
        files: [a, ...more].map(f => ({
          ...f,
          to: f.name,
          url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/${src.tag}/${encodeURIComponent(f.name)}`
        })),
        license: c?.license || '',
        langs: c?.langs,
        args: c?.args,
        source: { type: 'release', tag: src.tag, asset: a.name, sha256: a.sha256 }
      };
    }
    throw new LocalError('unknown', 'Nothing to install.');
  }

  async function install(p, { signal, onStage = () => {} } = {}) {
    const recipe = engines.recipe(p.engine),
      to = path.join(dir, p.id),
      total = p.files.reduce((n, f) => n + f.size, 0);
    const room = await freeBytes(root),
      need = total * (p.format === 'archive' ? 2.6 : 1.02) + 500e6;
    if (room < need)
      throw new LocalError(
        'space',
        `This needs ${(need / 1e9).toFixed(1)} GB of storage, ${(room / 1e9).toFixed(1)} GB are free.`,
        { status: 507, need, free: room }
      );
    const work = path.join(tmp, 'm-' + p.id);
    await fsp.mkdir(work, { recursive: true, mode: 0o700 });
    let before = 0;
    for (const f of p.files) {
      const dest = path.join(work, f.to),
        done = await fsp.stat(dest).then(
          s => s.size === f.size,
          () => false
        );
      if (!done)
        await download({
          url: f.url,
          dest,
          size: f.size,
          sha256: f.sha256,
          signal,
          fetcher,
          onBytes: n => onStage('download', before + n, total)
        });
      before += f.size;
    }
    if (p.format === 'archive') {
      onStage('unpack');
      const out = path.join(work, '.out');
      await fsp.rm(out, { recursive: true, force: true });
      const u = await run(
        [path.join(prefix, 'bin', 'python3'), '-I', path.join(HERE, 'unpack.py'), path.join(work, p.files[0].to), out],
        {
          env: childEnv(prefix),
          timeout: 600000,
          signal,
          onOut: t => {
            const m = t.match(/% (\d+) (\d+)/);
            if (m) onStage('unpack', +m[1], +m[2]);
          }
        }
      );
      if (signal?.aborted) throw new LocalError('cancelled', 'Cancelled.');
      if (u.code !== 0)
        throw new LocalError('unpack', `The archive could not be unpacked: ${u.err.trim().split('\n').at(-1)?.slice(0, 160)}`, {
          status: 500
        });
      await fsp.rm(path.join(work, p.files[0].to), { force: true });
      for (const n of await fsp.readdir(out)) {
        if (/^(test_wavs|README.*|.*\.py|.*\.sh|bpe\.model)$/i.test(n)) continue;
        await fsp.rename(path.join(out, n), path.join(work, n));
      }
      await fsp.rm(out, { recursive: true, force: true });
    }
    const fit = kindFor(recipe, {
      name: `${p.id} ${p.name} ${p.source.asset || p.source.file || ''}`,
      files: filesIn(work),
      arch: p.arch?.name
    });
    if (!fit) {
      await fsp.rm(work, { recursive: true, force: true });
      throw new LocalError('kind', `${recipe.name} has no recipe for this kind of model yet.`, { status: 409 });
    }
    await fsp.rm(to, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsp.rename(work, to);
    const size = filesIn(to)
      .filter(f => !f.endsWith('/'))
      .reduce((n, f) => n + fs.statSync(path.join(to, f)).size, 0);
    return put({
      id: p.id,
      name: p.name,
      engine: p.engine,
      kind: fit.kind.id,
      task: fit.kind.task,
      roles: fit.roles,
      vision: !!fit.roles.mmproj,
      size,
      arch: p.arch,
      license: p.license || '',
      langs: p.langs || fit.kind.langs || [],
      args: p.args || [],
      ctx: p.ctx || 0,
      think: false,
      source: p.source,
      at: Date.now(),
      checked: null
    });
  }

  async function remove(id) {
    if (!get(id)) throw new LocalError('unknown', `Unknown model: ${id}`, { status: 404 });
    await fsp.rm(path.join(dir, id), { recursive: true, force: true });
    load().delete(id);
    onChange();
  }
  /** Räumt halbe Downloads weg, zu denen es keinen Auftrag mehr gibt. */
  async function sweep(keep = []) {
    const names = new Set(keep.map(id => 'm-' + id));
    for (const n of await fsp.readdir(tmp).catch(() => []))
      if (
        n.startsWith('m-')
          ? !names.has(n)
          : /\.archive(\.part)?$/.test(n) && Date.now() - (await fsp.stat(path.join(tmp, n))).mtimeMs > 3 * 86400e3
      )
        await fsp.rm(path.join(tmp, n), { recursive: true, force: true });
  }

  /** Gibt es dasselbe Modell inzwischen in einer neueren Datei? */
  async function outdated({ maxAge = 6 * 3600e3 } = {}) {
    const out = [];
    await Promise.all(
      list().map(async m => {
        try {
          const s = m.source;
          const now =
            s.type === 'hf'
              ? (await cache.load(`${HF}/api/models/${s.repo}?blobs=true`, { maxAge, pick: slimModel })).files.find(
                  f => f.name === s.file
                )
              : (await speech(m.task)).find(a => a.name === s.asset);
          if (now?.sha256 && s.sha256 && now.sha256 !== s.sha256) out.push(m.id);
        } catch {}
      })
    );
    return out;
  }

  return {
    list,
    get,
    put,
    shelf,
    repo,
    search,
    plan,
    install,
    remove,
    sweep,
    outdated,
    reload: () => {
      all = null;
    }
  };
}
