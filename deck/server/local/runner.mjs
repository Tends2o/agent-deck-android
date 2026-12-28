// Hält höchstens einen Modell-Server am Leben: startet ihn bei Bedarf, reicht ihn weiter, beendet ihn, wenn er ruht
// oder der Speicher knapp wird. Android beendet Prozesse ohne Vorwarnung; dann startet die nächste Anfrage neu.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { LocalError } from './fetch.mjs';
import { run } from './engines.mjs';
import { fill } from './recipe.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function memory(file = '/proc/meminfo') {
  try {
    const m = Object.fromEntries(
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .map(l => l.match(/^(\w+):\s+(\d+)/))
        .filter(Boolean)
        .map(x => [x[1], x[2] * 1024])
    );
    return { total: m.MemTotal || 0, free: m.MemAvailable || 0 };
  } catch {
    return { total: 0, free: 0 };
  }
}

/** Die großen Kerne. Mit den kleinen zusammen wird es langsamer, weil alle auf den langsamsten warten. */
function bigCores(base = '/sys/devices/system/cpu') {
  const f = [];
  try {
    for (const n of fs.readdirSync(base))
      if (/^cpu\d+$/.test(n)) {
        try {
          f.push(Number(fs.readFileSync(path.join(base, n, 'cpufreq/cpuinfo_max_freq'), 'utf8')));
        } catch {}
      }
  } catch {}
  if (!f.length) return 4;
  const low = Math.min(...f),
    big = f.filter(x => x > low).length;
  return Math.max(2, Math.min(6, big || Math.ceil(f.length / 2)));
}

/** Anfrage an einen Modell-Server, über Socket oder Anschlussnummer. */
export const ask = (where, opts, cb) =>
  http.request({ ...(typeof where === 'number' ? { host: '127.0.0.1', port: where } : { socketPath: where }), ...opts }, cb);

export function askJson(where, { method = 'GET', path: p, body, timeout = 60000, signal } = {}) {
  return new Promise((ok, no) => {
    const raw = body === undefined ? null : JSON.stringify(body);
    const q = ask(
      where,
      {
        method,
        path: p,
        signal,
        timeout,
        headers: raw ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {}
      },
      r => {
        let t = '';
        r.setEncoding('utf8');
        r.on('data', d => {
          t += d;
        });
        r.on('error', no);
        r.on('end', () => {
          let j = null;
          try {
            j = JSON.parse(t);
          } catch {}
          ok({ status: r.statusCode, json: j, text: t });
        });
      }
    );
    q.on('timeout', () => q.destroy(new Error('timeout')));
    q.on('error', no);
    q.end(raw);
  });
}

/** Nimmt dort schon jemand Verbindungen an? Für Server ohne eigene Auskunft über ihren Zustand. */
const answers = where =>
  new Promise(ok => {
    const s = net.connect(typeof where === 'number' ? { host: '127.0.0.1', port: where } : { path: where }, () => {
      s.destroy();
      ok(true);
    });
    s.on('error', () => ok(false));
  });
const freePort = () =>
  new Promise((ok, no) => {
    const s = net.createServer();
    s.on('error', no);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

export function createRunner({
  name = 'm',
  root,
  prefix,
  engines,
  idleMs = 5 * 60e3,
  onChange = () => {},
  threads = bigCores(),
  readMemory = memory
}) {
  const dir = path.join(root, 'run');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let cur = null,
    turn = Promise.resolve(),
    closed = false,
    timer = null,
    commands = Promise.resolve();

  const lastWords = file => {
    try {
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(l => l.trim())
        .slice(-12)
        .join('\n')
        .slice(-900);
    } catch {
      return '';
    }
  };

  function varsFor(model, version) {
    const at = engines.rootOf(model.engine, version),
      roles = {};
    for (const [k, v] of Object.entries(model.roles))
      roles[k] = Array.isArray(v) ? v.map(f => path.join(model.dir, f)).join(',') : path.join(model.dir, v);
    return { root: at, prefix, id: model.id, threads, reasoning: model.think ? 'auto' : 'off', ...roles };
  }
  const ctxOf = (model, kind) => {
    const want = model.ctx || kind.ctx || 4096;
    return model.arch?.ctx ? Math.min(want, model.arch.ctx) : want;
  };

  async function stop(c = cur) {
    if (!c) return;
    if (cur === c) cur = null;
    if (c.child.exitCode === null && !c.child.signalCode) {
      if (c.held) {
        try {
          c.child.kill('SIGCONT');
        } catch {}
      }
      const gone = new Promise(r => c.child.once('close', r));
      try {
        c.child.kill('SIGTERM');
      } catch {}
      if ((await Promise.race([gone.then(() => 1), sleep(2500)])) !== 1) {
        try {
          c.child.kill('SIGKILL');
        } catch {}
        await Promise.race([gone, sleep(1500)]);
      }
    }
    if (typeof c.where === 'string') fs.rmSync(c.where, { force: true });
    onChange();
  }

  async function start(model, version, signal, more) {
    const recipe = engines.recipe(model.engine),
      kind = recipe.kinds.find(k => k.id === model.kind);
    if (!kind) throw new LocalError('kind', `${recipe.name} no longer knows models of the kind ${model.kind}.`, { status: 409 });
    const v = version || engines.installed(model.engine);
    if (!v) throw new LocalError('noengine', `${recipe.name} is not installed.`, { status: 409, engine: recipe.id });
    const mem = readMemory(),
      need = model.size * 0.9 + 250e6;
    if (mem.free && mem.free < need)
      throw new LocalError(
        'memory',
        `${model.name} needs about ${(need / 1e9).toFixed(1)} GB of memory, ${(mem.free / 1e9).toFixed(1)} GB are free.`,
        { status: 507, need, free: mem.free }
      );
    const usesPort = JSON.stringify(kind.cmd).includes('{port}');
    const where = usesPort ? await freePort() : path.join(dir, `${name}${process.pid}.sock`);
    if (!usesPort) fs.rmSync(where, { force: true });
    const vars = { ...varsFor(model, v), ...more, ctx: ctxOf(model, kind), socket: where, port: where };
    const cmd = [...fill(kind.cmd, vars), ...(model.args || [])],
      log = path.join(dir, `${name}-${recipe.id}.log`),
      fd = fs.openSync(log, 'w', 0o600);
    const at = Date.now();
    const child = spawn(cmd[0], cmd.slice(1), {
      env: engines.envOf(recipe, vars.root),
      cwd: model.dir,
      stdio: ['ignore', fd, fd]
    });
    fs.closeSync(fd);
    const c = {
      model: model.id,
      name: model.name,
      engine: recipe.id,
      version: v,
      kind,
      where,
      child,
      ctx: vars.ctx,
      active: 0,
      used: Date.now(),
      state: 'starting'
    };
    let failed = null;
    child.on('error', e => {
      failed = e;
    });
    child.on('close', () => {
      c.state = 'gone';
      if (cur === c) {
        cur = null;
        onChange();
      }
    });
    // Wird es eng, soll der Kern zuerst das Modell beenden und nicht die Sitzungen.
    try {
      fs.writeFileSync(`/proc/${child.pid}/oom_score_adj`, '900');
    } catch {}
    cur = c;
    onChange();
    for (;;) {
      if (signal?.aborted) {
        await stop(c);
        throw new LocalError('cancelled', 'Cancelled.');
      }
      if (failed || c.state === 'gone') {
        const words = lastWords(log),
          killed = child.signalCode === 'SIGKILL';
        throw killed
          ? new LocalError(
              'killed',
              `Android ended ${model.name} while it was loading. Close other apps or choose a smaller model.`,
              { status: 507 }
            )
          : new LocalError('start', `${model.name} does not start with ${recipe.name} ${v}.`, {
              status: 500,
              detail: failed?.message || words
            });
      }
      if (Date.now() - at > 120000) {
        await stop(c);
        throw new LocalError('start', `${model.name} did not answer within two minutes.`, {
          status: 504,
          detail: lastWords(log)
        });
      }
      try {
        if (
          kind.health === 'tcp'
            ? await answers(where)
            : (await askJson(where, { path: kind.health, timeout: 2000 })).status === 200
        )
          break;
      } catch {}
      await sleep(120);
    }
    c.state = 'ready';
    c.loadMs = Date.now() - at;
    c.used = Date.now();
    onChange();
    return c;
  }

  /** Reiht sich ein, wechselt wenn nötig das Modell und gibt den Zugang zurück. release() gibt ihn frei. */
  function acquire(model, { signal, version, vars = {} } = {}) {
    const mine = turn.then(async () => {
      if (closed) throw new LocalError('closed', 'Agent Deck is shutting down.', { status: 503 });
      if (signal?.aborted) throw new LocalError('cancelled', 'Cancelled.');
      const same =
        cur &&
        cur.model === model.id &&
        cur.state === 'ready' &&
        (!version || cur.version === version) &&
        cur.ctx === ctxOf(model, cur.kind) &&
        cur.stamp === stampOf(model, vars);
      if (!same) {
        while (cur?.active) {
          if (signal?.aborted) throw new LocalError('cancelled', 'Cancelled.');
          await sleep(80);
        }
        await stop();
        const c = await start(model, version, signal, vars);
        c.stamp = stampOf(model, vars);
      }
      const c = cur;
      if (!c) throw new LocalError('killed', `Android ended ${model.name}.`, { status: 507 });
      c.active++;
      watch();
      let done = false;
      return {
        where: c.where,
        kind: c.kind,
        ctx: c.ctx,
        loadMs: c.loadMs,
        version: c.version,
        alive: () => c.state === 'ready',
        release() {
          if (done) return;
          done = true;
          c.active--;
          c.used = Date.now();
        }
      };
    });
    turn = mine.catch(() => {});
    return mine;
  }
  // Nur Angaben, die wirklich im Startbefehl stehen, verlangen einen Neustart (z. B. die Sprache bei Canary).
  function stampOf(m, vars) {
    const cmd = JSON.stringify(engines.recipe(m.engine).kinds.find(k => k.id === m.kind)?.cmd || '');
    return JSON.stringify([
      m.think || false,
      m.args || [],
      m.roles,
      Object.entries(vars).filter(([k]) => cmd.includes(`{${k}}`))
    ]);
  }

  function watch() {
    if (timer) return;
    timer = setInterval(() => {
      if (!cur) {
        clearInterval(timer);
        timer = null;
        return;
      }
      if (cur.active || cur.state !== 'ready') return;
      const idle = Date.now() - cur.used;
      if (idle > idleMs || (idle > 20000 && readMemory().free < 700e6)) stop().catch(() => {});
    }, 5000);
    timer.unref?.();
  }

  /** Einmalige Befehle (Sprache). Immer nur einer zur Zeit. */
  function command(model, vars, { signal, version, timeout = 180000 } = {}) {
    const mine = commands.then(async () => {
      if (closed) throw new LocalError('closed', 'Agent Deck is shutting down.', { status: 503 });
      const recipe = engines.recipe(model.engine),
        kind = recipe.kinds.find(k => k.id === model.kind);
      const v = version || engines.installed(model.engine);
      if (!v) throw new LocalError('noengine', `${recipe.name} is not installed.`, { status: 409, engine: recipe.id });
      const all = { ...varsFor(model, v), steps: 5, ...vars };
      const r = await run(fill(kind.cmd, all), { env: engines.envOf(recipe, all.root), cwd: model.dir, timeout, signal });
      if (signal?.aborted) throw new LocalError('cancelled', 'Cancelled.');
      if (r.code !== 0)
        throw new LocalError('start', `${model.name} failed with ${recipe.name} ${v}.`, {
          status: 500,
          detail: (r.err || r.out).trim().split('\n').slice(-12).join('\n').slice(-900)
        });
      if (kind.output === 'file') {
        if (!fs.existsSync(all.out))
          throw new LocalError('start', `${model.name} produced no file.`, { status: 500, detail: r.err.slice(-600) });
        return all.out;
      }
      if (kind.output === 'text') return r.out.trim();
      const field = kind.output.split(':')[1],
        texts = [];
      for (const line of (r.out + '\n' + r.err).split('\n'))
        if (line.startsWith('{') && line.trimEnd().endsWith('}'))
          try {
            const j = JSON.parse(line);
            if (typeof j[field] === 'string') texts.push(j[field].trim());
          } catch {}
      if (!texts.length)
        throw new LocalError('start', `${model.name} returned nothing readable.`, { status: 500, detail: r.err.slice(-600) });
      return texts.filter(Boolean).join(' ');
    });
    commands = mine.catch(() => {});
    return mine;
  }

  /** Den Modell-Server kurz anhalten, damit etwas Eiliges (die erste Silbe) die Kerne für sich hat. */
  function hold(on) {
    const c = cur;
    if (!c || c.state !== 'ready' || !!c.held === on) return;
    try {
      c.child.kill(on ? 'SIGSTOP' : 'SIGCONT');
      c.held = on;
    } catch {}
  }

  const rss = pid => {
    try {
      return Number(fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)[1]) * 1024;
    } catch {
      return 0;
    }
  };
  const status = () =>
    cur
      ? {
          model: cur.model,
          name: cur.name,
          engine: cur.engine,
          state: cur.state,
          busy: cur.active > 0,
          ctx: cur.ctx,
          memory: rss(cur.child.pid)
        }
      : null;
  const unload = async ({ engine, model } = {}) => {
    if (cur && (!engine || cur.engine === engine) && (!model || cur.model === model)) await stop();
  };

  function closeSync() {
    closed = true;
    clearInterval(timer);
    if (cur) {
      try {
        if (cur.held) cur.child.kill('SIGCONT');
        cur.child.kill('SIGTERM');
      } catch {}
      if (typeof cur.where === 'string') fs.rmSync(cur.where, { force: true });
    }
  }
  return { acquire, command, hold, status, unload, closeSync, threads };
}
