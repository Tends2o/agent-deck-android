#!/usr/bin/env node
// deck-models: lokale Modelle und ihre Engines im Terminal, auch für Agenten. Spricht über ctl.sock mit Agent Deck.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const SOCK = path.join(process.env.DECK_STATE || path.join(os.homedir(), '.agent-deck'), 'local', 'ctl.sock');
const HELP = `deck-models — small AI models that run on this phone

  deck-models                          what is installed and what is running
  deck-models catalog [task]           models worth having (chat, listen, speak, embed, rerank)
  deck-models search <words> [--task t]  everything on Hugging Face and in the speech collection
  deck-models files <owner/name>       the files of one Hugging Face model
  deck-models install <id>             from the catalog
  deck-models install <owner/name> [file.gguf]
  deck-models install <asset.tar.bz2> --task listen|speak
  deck-models test <id> | default <id> | remove <id>

  deck-models ask [-m id] <question>   text on stdin is added to the question
  deck-models listen [-m id] [-l de] <file.wav>
  deck-models speak  [-m id] [-l de] [-o out.wav] <text>

  deck-models engines                  installed versions and updates
  deck-models engine update [id]       newest version, tested with your models first (--force skips that)
  deck-models engine back <id>         return to the previous version
  deck-models engine draft <owner/name>  look at a GitHub project and draft a recipe
  deck-models engine add <recipe.json> | show <id> | remove <id>
  deck-models engine guide             how to write a recipe

  --json prints raw data
`;

const GUIDE = `# Setting up another engine

An engine is described by one JSON file, the recipe. Agent Deck does the rest: finding the newest
release, download with checksum, unpacking, self-test, testing installed models, switching, going back.

1. deck-models engine draft <owner/name>
   Prints a recipe with source and patterns filled in. Only builds for Android arm64 (or static musl
   Linux arm64) can run. No glibc programs, no .apk or .aar.
2. Look at the program: which files are needed, how it is started, which model files it takes.
   Unpack the release into an empty folder under $TMPDIR and try it by hand first.
3. Complete the recipe, then: deck-models engine add recipe.json && deck-models engine update <id>
   To correct it, change the file and add it again. "deck-models engine show llama" is a full example.

Fields
  id, name, home, license
  source.repo       "owner/name" on GitHub
  source.tag        pattern for release names, e.g. "^v\\\\d+\\\\.\\\\d+$"
  source.asset      pattern for the file name; must match future versions too
  source.pointer    optional: a small text file in the latest release that names the real release
  keep              patterns for files to keep (default: all). Common top folder is already removed.
  env               e.g. {"LD_LIBRARY_PATH": "{root}/lib:{prefix}/lib"}
  check             {"cmd": ["{root}/bin/x", "--version"], "expect": "pattern"}
  archIn            optional: library that contains the names of supported model architectures
  kinds[]           one entry per kind of model:
    id, task        task is chat, listen, speak, embed or rerank
    name / notName / arch   patterns that decide whether a model is of this kind
    files           role -> pattern. "?" in front: optional. "*" in front: all matches, comma-separated.
    mode "server"   a program that keeps running and speaks the OpenAI API.
                    needs health (path), paths (offered API paths) and {socket} or {port} in cmd
    mode "command"  runs once per request. output is "file" (writes {out}), "text" or "json:<field>"
    cmd             starts with "{root}/…". An inner list is dropped when one of its values is missing.
    extra           files from the same place that the model needs as well
    try             request for the test, e.g. {"path": "...", "body": {...}, "expect": "choices"}
Placeholders: {root} {prefix} {id} {socket} {port} {ctx} {threads} {reasoning} {lang} {wishlang}
  {voice} {speed} {text} {out} {inputs} and every role from files.
`;

const args = process.argv.slice(2),
  flags = {};
const take = (short, long) => {
  const i = args.findIndex(a => a === short || a === long);
  if (i < 0) return;
  flags[long.slice(2)] = args[i + 1];
  args.splice(i, 2);
};
for (const [s, l] of [
  ['-m', '--model'],
  ['-l', '--lang'],
  ['-o', '--out'],
  ['-t', '--task']
])
  take(s, l);
for (const f of ['--json', '--force']) {
  const i = args.indexOf(f);
  if (i >= 0) {
    flags[f.slice(2)] = true;
    args.splice(i, 1);
  }
}
const out = s => process.stdout.write(s + '\n'),
  fail = m => {
    process.stderr.write(m + '\n');
    process.exit(1);
  };
const gb = n => (n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : Math.round(n / 1e6) + ' MB');

export function request(sock, method, p, body, { raw = false, onChunk, signal, headers = {} } = {}) {
  return new Promise((ok, no) => {
    const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const q = http.request(
      {
        socketPath: sock,
        method,
        path: p,
        signal,
        headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}), ...headers }
      },
      r => {
        const parts = [],
          stream = onChunk && r.statusCode < 300;
        r.on('data', d => (stream ? onChunk(d) : parts.push(d)));
        r.on('error', no);
        r.on('end', () => {
          const b = Buffer.concat(parts);
          if (r.statusCode < 300) {
            ok(raw || stream ? b : JSON.parse(b || '{}'));
            return;
          }
          let e = {};
          try {
            e = JSON.parse(b);
          } catch {}
          const m = e.error?.message || e.error || `HTTP ${r.statusCode}`;
          no(Object.assign(new Error(m), { code: e.code || e.error?.code, detail: e.detail }));
        });
      }
    );
    q.on('error', e =>
      no(['ENOENT', 'ECONNREFUSED'].includes(e.code) ? new Error('Agent Deck is not running, or too old for local models.') : e)
    );
    q.end(data);
  });
}
const call = (m, p, b, o) => request(SOCK, m, p, b, o);

async function follow(job) {
  let last = '';
  for (;;) {
    const v = await call('GET', '/'),
      j = v.jobs.find(x => x.id === job.id);
    if (!j) return v;
    const pct = j.total ? ` ${Math.floor((j.done / j.total) * 100)}%` : '',
      line = `${j.name}: ${j.state === 'working' ? j.stage : j.state}${j.stage.endsWith('download') || (j.stage === 'unpack' && j.total) ? pct : j.note ? ' ' + j.note : ''}`;
    if (line !== last) {
      if (process.stdout.isTTY) process.stdout.write('\r\x1b[K' + line);
      else if (!pct || Math.floor((j.done / j.total) * 10) !== Math.floor((follow.pct || 0) * 10)) out(line);
      follow.pct = j.total ? j.done / j.total : 0;
      last = line;
    }
    if (['done', 'failed', 'cancelled', 'paused'].includes(j.state)) {
      if (process.stdout.isTTY) out('');
      if (j.state === 'failed') fail(`${j.error.message}${j.error.detail ? '\n' + j.error.detail : ''}`);
      return v;
    }
    await new Promise(r => setTimeout(r, 400));
  }
}
const speedOf = m =>
  m.checked?.ok === false
    ? 'does not run: ' + m.checked.message
    : m.checked?.speed
      ? `${m.checked.speed} tokens/s`
      : m.checked?.took
        ? `${(m.checked.took / 1000).toFixed(1)} s for a short sentence`
        : '';
function printEngines(v) {
  for (const e of v.engines)
    out(
      `  ${e.id.padEnd(10)} ${(e.version || 'not installed').padEnd(16)} ${e.tasks.join(', ')}${e.update ? `  update: ${e.latest.version}` : ''}${e.held ? `  ${e.held.version} held back: does not run ${e.held.models.join(', ')}` : ''}${e.custom ? '  (own recipe)' : ''}`
    );
  for (const p of v.problems) out(`  ! ${p.file}: ${p.message}`);
}
async function stdin() {
  if (process.stdin.isTTY) return '';
  const p = [];
  for await (const d of process.stdin) p.push(d);
  return Buffer.concat(p).toString('utf8');
}

async function main() {
  const [cmd, ...rest] = args;
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return out(HELP);
  if (!cmd || cmd === 'status' || cmd === 'engines' || cmd === 'list') {
    if (cmd === 'engines') await call('POST', '/check', {});
    const v = await call('GET', '/');
    if (flags.json) return out(JSON.stringify(v));
    if (cmd !== 'list') {
      out('Engines');
      printEngines(v);
    }
    if (cmd !== 'engines') {
      if (cmd !== 'list') out('Models');
      for (const m of v.models)
        out(
          `  ${m.id.padEnd(26)} ${m.task.padEnd(7)} ${gb(m.size).padStart(7)}  ${speedOf(m)}${v.defaults[m.task] === m.id ? '  default' : ''}${m.outdated ? '  newer file available' : ''}`
        );
      if (!v.models.length) out('  none yet — deck-models catalog');
      if (cmd !== 'list')
        out(
          `${v.running ? `Running: ${v.running.name} (${gb(v.running.memory)})` : 'Nothing is loaded.'} Free memory ${gb(v.memory.free)}, storage ${gb(v.storage.free)}.`
        );
    }
    return;
  }
  if (cmd === 'catalog') {
    const v = await call('GET', '/'),
      l = v.shelf.filter(m => !rest[0] || m.task === rest[0]);
    if (flags.json) return out(JSON.stringify(l));
    for (const m of l)
      out(
        `  ${m.id.padEnd(26)} ${m.task.padEnd(7)} ${gb(m.size + (m.extra || 0)).padStart(7)}  ${[m.pick && 'recommended', m.vision && 'sees images', m.langs?.length ? (m.langs.length > 8 ? m.langs.length + ' languages' : m.langs.join(' ')) : '', m.installed ? 'installed' : m.fit === 'no' ? 'too big for this phone' : m.fit === 'tight' ? 'tight' : ''].filter(Boolean).join(', ')}`
      );
    return;
  }
  if (cmd === 'search') {
    const r = await call(
      'GET',
      `/search?task=${encodeURIComponent(flags.task || 'chat')}&q=${encodeURIComponent(rest.join(' '))}`
    );
    if (flags.json) return out(JSON.stringify(r.hits));
    for (const h of r.hits)
      out(
        `  ${(h.repo || h.asset).padEnd(56)} ${(h.about ? '~' : '') + gb(h.size)}${h.fit === 'tight' ? '  tight' : ''}${h.supported === false ? '  needs a newer engine' : ''}${h.gated ? '  asks for an agreement' : ''}${h.installed ? '  installed' : ''}`
      );
    if (!r.hits.length) out('No match.');
    return;
  }
  if (cmd === 'files') {
    const r = await call('GET', '/repo?name=' + encodeURIComponent(rest[0] || ''));
    if (flags.json) return out(JSON.stringify(r));
    out(`${r.repo}  ${r.arch}, ${r.license || 'license unknown'}${r.supported === false ? ', needs a newer engine' : ''}`);
    for (const f of r.files)
      out(`  ${f.name.padEnd(56)} ${gb(f.size).padStart(7)}${f.best ? '  recommended' : f.fit === 'no' ? '  too big' : ''}`);
    if (r.mmproj) out(`  ${r.mmproj.name.padEnd(56)} ${gb(r.mmproj.size).padStart(7)}  images (added automatically)`);
    return;
  }
  if (cmd === 'install') {
    const [a, f] = rest;
    if (!a) fail('Which model? See: deck-models catalog');
    const want = a.includes('/')
      ? { repo: a, file: f }
      : /\.(tar\.bz2|zip)$/.test(a)
        ? { asset: a, tag: flags.task === 'speak' ? 'tts-models' : 'asr-models' }
        : { id: a };
    const v = await follow(await call('POST', '/models', want));
    const m = v.models.sort((x, y) => y.at - x.at)[0];
    if (m?.checked?.ok === false)
      fail(`${m.name} is installed but ${speedOf(m)}${m.checked.detail ? '\n' + m.checked.detail : ''}`);
    return out(m ? `${m.name} is ready. ${speedOf(m)}` : 'Done.');
  }
  if (cmd === 'test') {
    const r = await call('POST', `/models/${encodeURIComponent(rest[0] || '')}/try`, {});
    if (flags.json) return out(JSON.stringify(r));
    if (!r.ok) fail(`${r.message}${r.detail ? '\n' + r.detail : ''}`);
    return out(`Works. ${speedOf({ checked: r })}`);
  }
  if (cmd === 'default') {
    await call('PATCH', `/models/${encodeURIComponent(rest[0] || '')}`, { default: true });
    return out('Done.');
  }
  if (cmd === 'remove') {
    await call('DELETE', `/models/${encodeURIComponent(rest[0] || '')}`);
    return out('Removed.');
  }
  if (cmd === 'ask') {
    const extra = await stdin(),
      q = [rest.join(' '), extra.trim()].filter(Boolean).join('\n\n');
    if (!q) fail('What is the question?');
    let buf = '';
    await call(
      'POST',
      '/v1/chat/completions',
      {
        model: flags.model,
        stream: true,
        messages: [{ role: 'user', content: q }],
        temperature: 0.3,
        repeat_penalty: 1.05,
        max_tokens: 2048
      },
      {
        onChunk: d => {
          buf += d;
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const l of lines)
            if (l.startsWith('data: {')) {
              const t = JSON.parse(l.slice(6)).choices?.[0]?.delta?.content;
              if (t) process.stdout.write(t);
            }
        }
      }
    );
    return out('');
  }
  if (cmd === 'speak') {
    const text = [rest.join(' '), rest.length ? '' : await stdin()].join(' ').trim(),
      wav = await call('POST', '/speak', { text, model: flags.model, lang: flags.lang }, { raw: true });
    const file = flags.out || 'speech.wav';
    fs.writeFileSync(file, wav);
    return out(file);
  }
  if (cmd === 'listen') {
    const b = '----deck' + Date.now(),
      part = (n, v) => Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`);
    const body = Buffer.concat([
      ...(flags.model ? [part('model', flags.model)] : []),
      ...(flags.lang ? [part('language', flags.lang)] : []),
      Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
      fs.readFileSync(rest[0]),
      Buffer.from(`\r\n--${b}--\r\n`)
    ]);
    return out(
      (
        await call('POST', '/v1/audio/transcriptions', body, {
          headers: { 'Content-Type': 'multipart/form-data; boundary=' + b }
        })
      ).text
    );
  }
  if (cmd === 'engine') {
    const [what, id] = rest;
    if (what === 'guide') return out(GUIDE);
    if (what === 'draft') {
      const r = await call('POST', '/draft', { repo: id });
      if (flags.json) return out(JSON.stringify(r));
      out(`${r.name}: ${r.about}`);
      if (r.known) out(`Already set up as "${r.known}".`);
      for (const f of r.files) out(`  ${f.tag}  ${f.name}  ${gb(f.size)}`);
      return out(r.recipe ? '\n' + JSON.stringify(r.recipe, null, 2) : '\nNo build for Android arm64 in the latest releases.');
    }
    if (what === 'show') return out(JSON.stringify(await call('GET', '/recipes/' + encodeURIComponent(id || '')), null, 2));
    if (what === 'add') {
      const r = await call('POST', '/recipes', JSON.parse(fs.readFileSync(id, 'utf8')));
      return out(`${r.name} added. Install it with: deck-models engine update ${r.id}`);
    }
    if (what === 'remove') {
      const v = await call('GET', '/'),
        e = v.engines.find(x => x.id === id);
      await call('DELETE', (e?.custom ? '/recipes/' : '/engines/') + encodeURIComponent(id || ''));
      return out('Removed.');
    }
    if (what === 'back')
      return out('Now on ' + (await call('POST', `/engines/${encodeURIComponent(id || '')}/back`, {})).version);
    if (what === 'update' || what === 'install') {
      const { failed, view } = await call('POST', '/check', { fresh: true }),
        todo = view.engines.filter(e => (id ? e.id === id : e.version && e.update));
      for (const f of failed) if (!id || f.id === id) process.stderr.write(f.message + '\n');
      if (id && !todo.length) fail(`Unknown engine: ${id}`);
      if (!todo.length) return out('Everything is up to date.');
      for (const e of todo) {
        if (!e.latest) continue;
        if (e.version && e.version === e.latest.version && !e.partial) {
          out(`${e.name} ${e.version} is up to date.`);
          continue;
        }
        await follow(await call('POST', '/engines/' + e.id, { force: !!flags.force }));
      }
      return printEngines(await call('GET', '/'));
    }
  }
  fail(HELP);
}
const self = process.argv[1] && fs.realpathSync(process.argv[1]) === new URL(import.meta.url).pathname;
if (self) main().catch(e => fail(e.message + (e.detail ? '\n' + e.detail : '')));
