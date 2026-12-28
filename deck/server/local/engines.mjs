// Engines: finden, laden, prüfen, umschalten, zurückgehen. Jede Fassung liegt in ihrem eigenen Ordner;
// die laufende wird erst abgelöst, wenn die neue startet und alle vorhandenen Modelle mit ihr laufen.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { LocalError, download, freeBytes, readJson, writeJson } from './fetch.mjs';
import { checkRecipe, fill, re } from './recipe.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const API = 'https://api.github.com/repos/';
const VERSION = /^[\w.+-]{1,60}$/;

export function run(cmd, { env, cwd, timeout = 60000, signal, maxBuffer = 4 << 20, onOut } = {}) {
  return new Promise(resolve => {
    let out = '',
      err = '',
      timer,
      child;
    try {
      child = spawn(cmd[0], cmd.slice(1), { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, out, err: e.message });
      return;
    }
    const stop = () => {
      try {
        child.kill('SIGKILL');
      } catch {}
    };
    timer = setTimeout(() => {
      err += '\ntimeout';
      stop();
    }, timeout);
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', d => {
      if (out.length < maxBuffer) out += d;
      onOut?.(String(d));
    });
    child.stderr.on('data', d => {
      if (err.length < maxBuffer) err += d;
    });
    child.on('error', e => {
      err += e.message;
    });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve({ code: code ?? (sig ? -1 : 0), signal: sig, out, err });
    });
  });
}

export function childEnv(prefix, extra = {}) {
  const e = {};
  for (const k of ['HOME', 'PATH', 'PREFIX', 'TMPDIR', 'LANG', 'LD_PRELOAD', 'ANDROID_ROOT', 'ANDROID_DATA'])
    if (process.env[k]) e[k] = process.env[k];
  return { ...e, PREFIX: prefix, ...extra };
}

/** Aus „llama-b13368-bin…“ wird ein Muster, das auch die nächste Fassung trifft. */
const loosen = s =>
  s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\d+(?:\\\.\d+)*/g, m => (/^(?:64|8|32)$/.test(m) ? m : '[\\d.]+'));

export function createEngines({
  root,
  prefix,
  cache,
  fetcher = fetch,
  shipped = path.join(HERE, 'recipes'),
  onChange = () => {},
  verify = async () => [],
  release = async () => {}
}) {
  const dir = path.join(root, 'engines'),
    own = path.join(root, 'recipes');
  let recipes = new Map(),
    problems = [];
  const latestSeen = new Map(),
    busy = new Set();

  function loadRecipes() {
    recipes = new Map();
    problems = [];
    for (const [base, custom] of [
      [shipped, false],
      [own, true]
    ]) {
      let names = [];
      try {
        names = fs
          .readdirSync(base)
          .filter(n => n.endsWith('.json'))
          .sort();
      } catch {}
      for (const n of names) {
        try {
          const r = checkRecipe(JSON.parse(fs.readFileSync(path.join(base, n), 'utf8')));
          recipes.set(r.id, { ...r, custom, replaces: custom && recipes.has(r.id) });
        } catch (e) {
          problems.push({ file: n, message: e.message });
        }
      }
    }
  }
  loadRecipes();

  const recipe = id => {
    const r = recipes.get(id);
    if (!r) throw new LocalError('unknown', `Unknown engine: ${id}`, { status: 404 });
    return r;
  };
  const stateFile = id => path.join(dir, id, 'state.json');
  const stateOf = id => ({ current: '', previous: '', versions: {}, held: null, ...readJson(stateFile(id), {}) });
  const rootOf = (id, version = stateOf(id).current) => (version ? path.join(dir, id, version) : '');
  const envOf = (r, at) =>
    childEnv(prefix, Object.fromEntries(Object.entries(r.env).map(([k, v]) => [k, fill([v], { root: at, prefix })[0]])));

  function installed(id) {
    const s = stateOf(id);
    return s.current && fs.existsSync(rootOf(id, s.current)) ? s.current : '';
  }

  /** Hat sich das Rezept seit der Installation geändert, können der installierten Fassung Dateien fehlen. */
  const partial = (r, s, v) => !!v && s.versions[v]?.keep !== JSON.stringify(r.keep);

  /** Die passende Fassung beim Anbieter. Drei Wege, damit ein Umbau dort nicht gleich alles anhält. */
  async function latest(id, { fresh = false } = {}) {
    const r = recipe(id),
      s = r.source,
      maxAge = fresh ? 60e3 : 6 * 3600e3,
      base = API + s.repo + '/releases';
    const slim = x => ({
      tag: x.tag_name,
      pre: !!x.prerelease || !!x.draft,
      at: x.published_at,
      assets: (x.assets || [])
        .map(a => ({ name: a.name, size: a.size, url: a.browser_download_url, digest: a.digest || '' }))
        .filter(a => re(s.asset).test(a.name) || a.name === s.pointer)
    });
    const found = rel => {
      const a = rel?.assets.find(x => re(s.asset).test(x.name));
      return a && VERSION.test(rel.tag)
        ? {
            version: rel.tag,
            at: rel.at,
            url: a.url,
            size: a.size,
            sha256: a.digest.startsWith('sha256:') ? a.digest.slice(7) : ''
          }
        : null;
    };
    let hit = null;
    if (s.pointer) {
      const top = await cache.load(base + '/latest', { maxAge, pick: slim, key: base + '/latest#' + s.asset });
      const note = top.assets.find(a => a.name === s.pointer);
      if (note) {
        const tag = String(await cache.load(note.url, { maxAge: 30 * 86400e3, as: 'text' })).trim();
        if (VERSION.test(tag))
          hit = found(
            await cache.load(`${base}/tags/${tag}`, { maxAge: 7 * 86400e3, pick: slim, key: `${base}/tags/${tag}#${s.asset}` })
          );
      }
      hit ||= found(top);
    }
    if (!hit) {
      const list = await cache.load(base + '?per_page=30', { maxAge, pick: l => l.map(slim), key: base + '#' + s.asset });
      hit =
        list
          .filter(x => !x.pre && (!s.tag || re(s.tag).test(x.tag)))
          .map(found)
          .find(Boolean) || null;
    }
    if (!hit)
      throw new LocalError('norelease', `${r.name}: no matching file in the releases of ${s.repo}. The recipe needs an update.`, {
        status: 502,
        engine: id
      });
    latestSeen.set(id, hit);
    return hit;
  }

  async function selfTest(r, at) {
    if (!r.check) return;
    const t = await run(fill(r.check.cmd, { root: at, prefix }), { env: envOf(r, at), timeout: 30000 });
    const text = t.out + t.err;
    if (t.code !== 0 || (r.check.expect && !re(r.check.expect).test(text)))
      throw new LocalError(
        'selftest',
        `${r.name} does not start on this phone: ${text.trim().split('\n').at(-1)?.slice(0, 200) || 'exit ' + t.code}`,
        { status: 500 }
      );
  }

  /** Programme ohne Prüfzeichen kommen ungekürzt: 325 MB Debug-Daten bei llama.cpp. Kürzen ist Kür, nie Pflicht. */
  async function shrink(at) {
    const strip = ['llvm-strip', 'strip'].map(n => path.join(prefix, 'bin', n)).find(p => fs.existsSync(p));
    if (!strip) return;
    const files = [];
    const walk = async d => {
      for (const e of await fsp.readdir(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.isFile()) {
          const h = await fsp.open(p);
          const b = Buffer.alloc(4);
          await h.read(b, 0, 4, 0);
          await h.close();
          if (b.equals(Buffer.from('\x7fELF'))) files.push(p);
        }
      }
    };
    await walk(at);
    if (files.length) await run([strip, '--strip-unneeded', ...files], { env: childEnv(prefix), timeout: 120000 });
  }

  async function sizeOf(d) {
    let n = 0;
    for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(d, e.name);
      n += e.isDirectory() ? await sizeOf(p) : (await fsp.lstat(p)).size;
    }
    return n;
  }

  async function prune(id, s) {
    const keep = new Set([s.current, s.previous, s.held?.version].filter(Boolean));
    for (const e of await fsp.readdir(path.join(dir, id), { withFileTypes: true }).catch(() => []))
      if (e.isDirectory() && !keep.has(e.name)) await fsp.rm(path.join(dir, id, e.name), { recursive: true, force: true });
    s.versions = Object.fromEntries(Object.entries(s.versions).filter(([v]) => keep.has(v)));
  }

  async function guarded(id, fn) {
    if (busy.has(id)) throw new LocalError('running', `${recipe(id).name} is already being changed.`, { status: 409 });
    busy.add(id);
    try {
      return await fn();
    } finally {
      busy.delete(id);
      onChange();
    }
  }

  /**
   * Installiert die passende Fassung oder aktualisiert auf sie. force: auch wenn vorhandene Modelle damit nicht laufen.
   * Rückgabe: { version, changed, results }
   */
  const install = (id, { signal, force = false, onStage = () => {} } = {}) =>
    guarded(id, async () => {
      const r = recipe(id),
        s = stateOf(id),
        now = await latest(id, { fresh: true });
      const at = rootOf(id, now.version);
      if (installed(id) === now.version && !partial(r, s, now.version))
        return { version: now.version, changed: false, results: [] };
      if (!(s.held?.version === now.version && fs.existsSync(at) && !partial(r, s, now.version))) {
        if ((await freeBytes(root)) < now.size * 6 + 200e6)
          throw new LocalError('space', 'Not enough free storage.', { status: 507 });
        const work = path.join(dir, id, '.new'),
          file = path.join(root, 'tmp', `${id}-${now.version}.archive`);
        await download({
          url: now.url,
          dest: file,
          size: now.size,
          sha256: now.sha256,
          signal,
          fetcher,
          onBytes: n => onStage('download', n, now.size)
        });
        try {
          onStage('unpack');
          await fsp.rm(work, { recursive: true, force: true });
          const u = await run([path.join(prefix, 'bin', 'python3'), '-I', path.join(HERE, 'unpack.py'), file, work, ...r.keep], {
            env: childEnv(prefix),
            timeout: 300000,
            signal
          });
          if (signal?.aborted) throw new LocalError('cancelled', 'Cancelled.');
          if (u.code !== 0)
            throw new LocalError(
              'unpack',
              `The archive could not be unpacked: ${u.err.trim().split('\n').at(-1)?.slice(0, 160)}`,
              { status: 500 }
            );
          await shrink(work);
          onStage('check');
          await selfTest(r, work);
          if (s.current === now.version) await release(id);
          await fsp.rm(at, { recursive: true, force: true });
          await fsp.rename(work, at);
        } finally {
          await fsp.rm(work, { recursive: true, force: true });
          await fsp.rm(file, { force: true });
        }
        s.versions[now.version] = { at: Date.now(), size: await sizeOf(at), released: now.at, keep: JSON.stringify(r.keep) };
      }
      onStage('models');
      const results = await verify(id, now.version, { signal, onStage });
      if (signal?.aborted) throw new LocalError('cancelled', 'Cancelled.');
      const broken = results.filter(x => !x.ok && x.before);
      if (broken.length && !force) {
        s.held = { version: now.version, models: broken.map(b => b.name), at: Date.now() };
        writeJson(stateFile(id), s);
        throw new LocalError(
          'held',
          `${r.name} ${now.version} does not run ${broken.map(b => b.name).join(', ')}. ${s.current} stays in use.`,
          { status: 409, models: broken.map(b => b.name) }
        );
      }
      await release(id);
      if (s.current && s.current !== now.version) s.previous = s.current;
      s.current = now.version;
      s.held = null;
      await prune(id, s);
      writeJson(stateFile(id), s);
      archs.delete(id);
      return { version: now.version, changed: true, results };
    });

  const rollback = id =>
    guarded(id, async () => {
      const s = stateOf(id);
      if (!s.previous || !fs.existsSync(rootOf(id, s.previous)))
        throw new LocalError('noprevious', 'There is no previous version.', { status: 409 });
      await selfTest(recipe(id), rootOf(id, s.previous));
      await release(id);
      [s.current, s.previous] = [s.previous, s.current];
      writeJson(stateFile(id), s);
      archs.delete(id);
      return { version: s.current };
    });

  const remove = id =>
    guarded(id, async () => {
      await release(id);
      await fsp.rm(path.join(dir, id), { recursive: true, force: true });
      archs.delete(id);
    });

  // Bauarten: Die Bibliothek enthält die Namen aller Modellarten, die sie kennt.
  const archs = new Map();
  function supports(id, arch) {
    const r = recipe(id),
      v = installed(id);
    if (!r.archIn || !arch || !v) return null;
    if (!archs.has(id)) {
      try {
        archs.set(id, { lib: fs.readFileSync(path.join(rootOf(id, v), r.archIn)), known: new Map() });
        setTimeout(() => {
          const a = archs.get(id);
          if (a) a.lib = null;
        }, 60000).unref();
      } catch {
        return null;
      }
    }
    const a = archs.get(id);
    if (!a.known.has(arch)) {
      a.lib ||= fs.readFileSync(path.join(rootOf(id, v), r.archIn));
      a.known.set(arch, a.lib.includes(Buffer.from(arch + '\0')));
    }
    return a.known.get(arch);
  }

  function addRecipe(raw) {
    const r = checkRecipe(raw),
      { custom, replaces, ...clean } = r;
    writeJson(path.join(own, r.id + '.json'), clean);
    loadRecipes();
    latestSeen.delete(r.id);
    onChange();
    return recipe(r.id);
  }
  async function removeRecipe(id) {
    const r = recipe(id);
    if (!r.custom) throw new LocalError('shipped', 'This recipe belongs to the app.', { status: 409 });
    if (!r.replaces) await remove(id);
    await fsp.rm(path.join(own, id + '.json'), { force: true });
    loadRecipes();
    onChange();
  }

  /** Sieht sich ein GitHub-Projekt an und entwirft ein Rezept: Quelle und Muster stehen fest, Arten fehlen noch. */
  async function draft(input) {
    const repo = String(input || '')
      .trim()
      .replace(/^https?:\/\/github\.com\//, '')
      .replace(/\.git$|\/$/g, '')
      .split('/')
      .slice(0, 2)
      .join('/');
    if (!/^(?!\.)[\w.-]+\/(?!\.)[\w.-]+$/.test(repo)) throw new LocalError('repo', 'Enter a GitHub project as "owner/name".');
    const info = await cache.load(API + repo, {
      maxAge: 3600e3,
      pick: x => ({ name: x.name, about: x.description || '', license: x.license?.spdx_id || '', stars: x.stargazers_count })
    });
    const list = await cache.load(API + repo + '/releases?per_page=20', {
      maxAge: 3600e3,
      pick: l =>
        l.map(x => ({
          tag: x.tag_name,
          pre: x.prerelease,
          at: x.published_at,
          assets: (x.assets || []).map(a => ({ name: a.name, size: a.size }))
        }))
    });
    const score = n => {
      if (
        !/arm64|aarch64|armv8/i.test(n) ||
        /\.(apk|aar|aab|deb|rpm|sha256|asc|sig|txt|json|whl)$/i.test(n) ||
        !/\.(tar\.(gz|bz2|xz)|tgz|zip)$/i.test(n)
      )
        return 0;
      if (/termux/i.test(n)) return 4;
      if (/android/i.test(n)) return 3;
      return /linux.*musl|musl.*linux/i.test(n) ? 2 : 0;
    };
    const finds = list
      .flatMap(x => x.assets.map(a => ({ tag: x.tag, pre: x.pre, at: x.at, ...a, score: score(a.name) })))
      .filter(a => a.score)
      .sort((a, b) => a.pre - b.pre || b.score - a.score || String(b.at).localeCompare(String(a.at)));
    const best = finds[0] || null;
    const id =
      info.name
        .toLowerCase()
        .replace(/\.(cpp|js|rs)$/, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^[^a-z]+|-+$/g, '')
        .slice(0, 30) || 'engine';
    return {
      repo,
      ...info,
      files: finds.slice(0, 12),
      known: [...recipes.values()].find(r => r.source.repo.toLowerCase() === repo.toLowerCase())?.id || '',
      recipe: best && {
        schema: 1,
        id,
        name: info.name,
        home: `https://github.com/${repo}`,
        license: info.license,
        formats: [],
        source: { repo, tag: `^${loosen(best.tag)}$`, asset: `^${loosen(best.name)}$` },
        keep: [],
        env: { LD_LIBRARY_PATH: '{root}:{root}/lib:{prefix}/lib' },
        kinds: []
      }
    };
  }

  function list() {
    return [...recipes.values()].map(r => {
      const s = stateOf(r.id),
        v = installed(r.id),
        l = latestSeen.get(r.id) || null;
      return {
        id: r.id,
        name: r.name,
        home: r.home,
        license: r.license,
        formats: r.formats,
        custom: r.custom,
        replaces: !!r.replaces,
        tasks: [...new Set(r.kinds.map(k => k.task))],
        version: v,
        size: s.versions[v]?.size || 0,
        released: s.versions[v]?.released || '',
        previous: s.previous && fs.existsSync(rootOf(r.id, s.previous)) ? s.previous : '',
        latest: l && { version: l.version, size: l.size, at: l.at },
        update: !!(v && l && (partial(r, s, v) || (l.version !== v && l.version !== s.previous))),
        partial: partial(r, s, v),
        held: s.held && s.held.version !== v ? s.held : null,
        busy: busy.has(r.id)
      };
    });
  }
  async function checkAll(opts) {
    const out = await Promise.all(
      [...recipes.keys()].map(id =>
        latest(id, opts).then(
          () => null,
          e => ({ id, code: e.code, message: e.message })
        )
      )
    );
    onChange();
    return out.filter(Boolean);
  }

  return {
    list,
    recipe,
    ids: () => [...recipes.keys()],
    problems: () => problems,
    latest,
    checkAll,
    install,
    rollback,
    remove,
    installed,
    rootOf,
    envOf,
    stateOf,
    supports,
    addRecipe,
    removeRecipe,
    draft,
    reload: loadRecipes
  };
}
