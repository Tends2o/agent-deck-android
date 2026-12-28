#!/usr/bin/env node
// Der eingebaute Agent für Modelle auf diesem Gerät. Läuft im Terminal wie die anderen Agenten; die Oberfläche
// erkennt Leerlauf, Arbeit und Rückfragen an denselben Zeilen. Verlauf im Format von Claude Code unter <root>/chats.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CHANGES, TOOLS, asLine, asRecord, pictures, useTool } from './agent-tools.mjs';

const argv = process.argv.slice(2),
  arg = (name, or = '') => {
    const i = argv.indexOf(name);
    return i >= 0 ? (argv[i + 1] ?? or) : or;
  };
const cwd = process.cwd(),
  root = arg('--root'),
  sock = path.join(root, 'ctl.sock');
const MODES = {
  manual: 'asks before every change',
  edit: 'edits files, asks before commands',
  plan: 'reads only',
  auto: 'does not ask'
};
let mode = { local: 'auto', server: 'auto', guarded: 'manual' }[arg('--mode', 'manual')] || arg('--mode', 'manual');
let wanted = arg('--model'),
  model = null,
  session = arg('--session-id', crypto.randomUUID()),
  tools = true,
  allowed = new Set(),
  messages = [];

const at = p => {
  p = String(p || '.').trim();
  return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : path.resolve(cwd, p);
};
const rel = p => {
  const f = at(p);
  return f === cwd ? '.' : f.startsWith(cwd + '/') ? f.slice(cwd.length + 1) : f;
};
const inside = p => {
  const f = at(p);
  return f === cwd || f.startsWith(cwd + '/');
};

/* ---------- Verlauf ---------- */
const slug = cwd.replace(/[^a-zA-Z0-9_-]/g, '-') || '-root',
  chats = path.join(root, 'chats', 'projects', slug);
fs.mkdirSync(chats, { recursive: true, mode: 0o700 });
const file = () => path.join(chats, session + '.jsonl');
const record = r => {
  const full = { sessionId: session, cwd, timestamp: new Date().toISOString(), uuid: crypto.randomUUID(), ...r };
  fs.appendFileSync(file(), JSON.stringify(full) + '\n', { mode: 0o600 });
  return full;
};
function restore() {
  let text = '';
  try {
    text = fs.readFileSync(file(), 'utf8');
  } catch {
    return;
  }
  const seen = new Map(); // Zwischenstände desselben Beitrags: der letzte zählt
  for (const l of text.split('\n')) {
    try {
      const r = JSON.parse(l);
      if (r.message) seen.set(r.uuid, r);
    } catch {}
  }
  const NAME = { Bash: 'run', Read: 'read_file', Write: 'write_file', Edit: 'edit_file', Grep: 'search', list_dir: 'list_dir' };
  for (const {
    message: { role, content }
  } of seen.values()) {
    if (typeof content === 'string') {
      messages.push({ role, content });
      continue;
    }
    for (const c of content || []) {
      if (c.type === 'text' && c.text) messages.push({ role, content: c.text });
      if (c.type === 'tool_use') {
        const i = c.input || {},
          name = NAME[c.name] || c.name,
          a = {
            path: i.file_path || i.path,
            command: i.command,
            content: i.content,
            old: i.old_string,
            new: i.new_string,
            text: i.pattern
          };
        for (const k in a) if (a[k] === undefined) delete a[k];
        messages.push({
          role: 'assistant',
          content: '',
          tool_calls: [{ id: c.id, type: 'function', function: { name, arguments: JSON.stringify(a) } }]
        });
      }
      if (c.type === 'tool_result') messages.push({ role: 'tool', tool_call_id: c.tool_use_id, content: String(c.content) });
    }
  }
}

/* ---------- Bildschirm: Verlauf läuft nach oben durch, unten bleibt ein kleiner Fuß stehen ---------- */
const C = {
  dim: s => `\x1b[2m${s}\x1b[22m`,
  bold: s => `\x1b[1m${s}\x1b[22m`,
  green: s => `\x1b[38;5;79m${s}\x1b[39m`,
  red: s => `\x1b[38;5;204m${s}\x1b[39m`
};
let state = 'idle',
  input = '',
  foot = 0,
  partial = '',
  since = 0,
  doing = 'Working',
  dialog = null,
  clock = null;
const cols = () => Math.max(20, process.stdout.columns || 80);
const wide = ch => {
  const c = ch.codePointAt(0);
  return c >= 0x1100 &&
    (c <= 0x115f ||
      (c >= 0x2e80 && c <= 0xa4cf) ||
      (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe6f) ||
      (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0x1f300 && c <= 0x1faff))
    ? 2
    : 1;
};
const width = s => [...s.replace(/\x1b\[[\d;]*m/g, '')].reduce((n, c) => n + wide(c), 0);
function wrap(text, w, lead = '') {
  const out = [];
  for (const raw of String(text).replace(/\t/g, '  ').split('\n')) {
    let line = '',
      n = 0;
    for (const word of raw.split(/(\s+)/)) {
      const len = width(word);
      if (n + len > w && n) {
        out.push(lead + line.trimEnd());
        line = '';
        n = 0;
        if (/^\s+$/.test(word)) continue;
      }
      if (len > w) {
        for (const ch of word) {
          if (n + wide(ch) > w) {
            out.push(lead + line);
            line = '';
            n = 0;
          }
          line += ch;
          n += wide(ch);
        }
      } else {
        line += word;
        n += len;
      }
    }
    out.push(lead + line);
  }
  return out;
}
const tail = (s, w) => {
  const a = [...s];
  let n = 0,
    i = a.length;
  while (i > 0 && n + wide(a[i - 1]) <= w) n += wide(a[--i]);
  return (i ? '…' : '') + a.slice(i).join('');
};
const rule = () => C.dim('─'.repeat(cols() - 1));
function footLines() {
  if (dialog)
    return [
      rule(),
      ...wrap(dialog.title, cols() - 2),
      ...dialog.options.map((o, i) => `${i === dialog.at ? '❯' : ' '} ${i + 1}. ${tail(o, cols() - 7)}`),
      C.dim('Esc to cancel')
    ];
  if (state === 'working')
    return [
      ...(partial ? wrap(partial, cols() - 3, '  ').slice(-6) : []),
      `✻ ${doing}… (${Math.floor((Date.now() - since) / 1000)}s · esc to interrupt)`,
      rule()
    ];
  const parts = input.split('\n');
  return [
    rule(),
    `❯ ${parts.length > 1 ? tail(parts[0], cols() - 24) + C.dim(` … +${parts.length - 1} lines`) : tail(input, cols() - 5)}`,
    rule(),
    C.dim(tail(`  ? for shortcuts · ${model?.name || 'no model'} · ${mode === 'auto' ? 'does not ask' : mode}`, cols() - 2))
  ];
}
const erase = () => {
  if (foot) process.stdout.write(`\r${foot > 1 ? `\x1b[${foot - 1}A` : ''}\x1b[J`);
  foot = 0;
};
function draw() {
  const l = footLines();
  process.stdout.write('\x1b[?2026h');
  erase();
  process.stdout.write(l.join('\r\n'));
  foot = l.length;
  process.stdout.write('\x1b[?2026l');
}
function print(text = '') {
  process.stdout.write('\x1b[?2026h');
  erase();
  process.stdout.write(text.split('\n').join('\r\n') + '\r\n');
  process.stdout.write('\x1b[?2026l');
  draw();
}
function set(s, what = 'Working') {
  state = s;
  doing = what;
  if (s === 'working') {
    since = Date.now();
    clock ||= setInterval(draw, 1000);
  } else {
    clearInterval(clock);
    clock = null;
  }
  draw();
}
const ask = (title, options) =>
  new Promise(ok => {
    dialog = {
      title,
      options,
      at: 0,
      done: i => {
        dialog = null;
        draw();
        ok(i);
      }
    };
    draw();
  });

/* ---------- Modell ---------- */
function call(method, p, body, { signal, onLine } = {}) {
  return new Promise((ok, no) => {
    const b = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const q = http.request(
      {
        socketPath: sock,
        method,
        path: p,
        signal,
        headers: b ? { 'Content-Type': 'application/json', 'Content-Length': b.length } : {}
      },
      r => {
        let rest = '';
        r.setEncoding('utf8');
        r.on('data', d => {
          rest += d;
          if (!onLine || r.statusCode !== 200) return;
          const l = rest.split('\n');
          rest = l.pop();
          for (const x of l)
            if (x.startsWith('data: {')) {
              try {
                onLine(JSON.parse(x.slice(6)));
              } catch {}
            }
        });
        r.on('error', no);
        r.on('end', () => {
          let j = null;
          try {
            j = JSON.parse(rest);
          } catch {}
          if (r.statusCode >= 200 && r.statusCode < 300) ok(j);
          else
            no(
              Object.assign(new Error(j?.error?.message || j?.error || `HTTP ${r.statusCode}`), {
                status: r.statusCode,
                kind: j?.error?.type
              })
            );
        });
      }
    );
    q.on('error', e =>
      no(['ENOENT', 'ECONNREFUSED'].includes(e.code) ? new Error('Agent Deck is not running. Open the app and try again.') : e)
    );
    if (b) q.write(b);
    q.end();
  });
}
async function look() {
  const list = (await call('GET', '/v1/models')).data.filter(m => m.task === 'chat');
  model = list.find(m => m.id === wanted) || list.find(m => m.default) || list[0] || null;
  return list;
}

function rules() {
  let notes = '';
  for (const n of ['AGENTS.md', 'CLAUDE.md'])
    try {
      notes = fs.readFileSync(path.join(cwd, n), 'utf8').trim().slice(0, 1200);
      if (notes) break;
    } catch {}
  const can =
    tools && mode !== 'plan'
      ? 'You can look at files, change them and run commands with your tools. Before you say something about a file, read it. Never claim to have done something you did not do with a tool.'
      : tools
        ? 'You can look at files with your tools, but you must not change anything. Suggest a plan instead.'
        : '';
  return `You are a helpful assistant on an Android phone, working in a terminal.\nFolder: ${cwd}\nDate: ${new Date().toISOString().slice(0, 10)}\nAnswer in the language of the person. Be brief and correct. ${can}\nFor questions that need no files or commands, answer directly.${notes ? `\n\nNotes for this folder:\n${notes}` : ''}`;
}
/** Passt den Verlauf in das kleine Gedächtnis: erst alte Werkzeug-Ausgaben kürzen, dann die ältesten Beiträge weglassen. */
function fitted(room) {
  const size = m =>
    (typeof m.content === 'string' ? m.content.length : m.content.reduce((n, c) => n + (c.text?.length || 1200), 0)) +
    (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0) +
    20;
  let list = messages.map(m => ({ ...m })),
    sum = list.reduce((n, m) => n + size(m), 0);
  for (let i = 0; i < list.length - 4 && sum > room; i++)
    if (list[i].role === 'tool' && list[i].content.length > 160) {
      sum -= list[i].content.length - 60;
      list[i].content = list[i].content.slice(0, 40) + ' … (shortened)';
    }
  while (sum > room && list.length > 2) {
    const next = list.findIndex((m, i) => i > 0 && m.role === 'user');
    if (next <= 0) break;
    for (const m of list.splice(0, next)) sum -= size(m);
  }
  if (sum > room)
    for (const m of list)
      if (typeof m.content === 'string' && m.content.length > room / 3)
        m.content = m.content.slice(0, Math.floor(room / 3)) + ' … (shortened)';
  return list;
}

async function complete(offer, signal, onText) {
  const ctx = model.context || 4096;
  for (let room = (ctx - 1100) * 2.9, tries = 0; ; tries++, room *= 0.55) {
    let text = '',
      think = 0,
      stop = '';
    const calls = [];
    try {
      await call(
        'POST',
        '/v1/chat/completions',
        {
          model: model.id,
          stream: true,
          temperature: 0.3,
          max_tokens: Math.min(1600, Math.floor(ctx / 3)),
          cache_prompt: true,
          messages: [{ role: 'system', content: rules() }, ...fitted(room)],
          ...(offer.length ? { tools: offer } : {})
        },
        {
          signal,
          onLine: j => {
            const c = j.choices?.[0],
              d = c?.delta || {};
            stop = c?.finish_reason || stop;
            if (d.reasoning_content && !think++) {
              doing = 'Thinking';
              draw();
            }
            if (d.content) {
              text += d.content;
              onText(text);
            }
            for (const t of d.tool_calls || []) {
              const k = (calls[t.index ?? 0] ||= { id: '', name: '', args: '' });
              if (t.id) k.id = t.id;
              if (t.function?.name) k.name += t.function.name;
              if (t.function?.arguments) k.args += t.function.arguments;
            }
          }
        }
      );
      return { text: text.trim(), calls: calls.filter(Boolean), stop };
    } catch (e) {
      if (tries < 3 && !text && /context|exceed/i.test(e.message) && !signal.aborted) continue;
      e.text = text;
      throw e;
    }
  }
}

/* ---------- Ein Auftrag ---------- */
let turn = null;
async function permitted(name, a, signal) {
  const risky = CHANGES.has(name),
    out = !risky && a.path && !inside(a.path);
  if (mode === 'auto' || (!risky && !out)) return true;
  if (mode === 'edit' && name !== 'run' && inside(a.path)) return true;
  if (allowed.has(name) && (name === 'run' || inside(a.path))) return true;
  const what =
    {
      run: `Run command:\n${a.command}`,
      write_file: `Write ${rel(a.path)}:\n${String(a.content ?? '')
        .split('\n')
        .slice(0, 14)
        .join('\n')}`,
      edit_file: `Change ${rel(a.path)}:\n- ${String(a.old ?? '')
        .split('\n')
        .slice(0, 6)
        .join('\n- ')}\n+ ${String(a.new ?? '')
        .split('\n')
        .slice(0, 6)
        .join('\n+ ')}`
    }[name] || `Read outside this folder: ${a.path}`;
  print(wrap(what, cols() - 3, '  ').join('\n'));
  const i = await Promise.race([
    ask('Do you want to proceed?', [
      'Yes',
      `Yes, and do not ask again for ${{ run: 'commands', write_file: 'new files', edit_file: 'edits' }[name] || 'this'} in this session`,
      'No'
    ]),
    new Promise(r =>
      signal.addEventListener(
        'abort',
        () => {
          dialog = null;
          r(-1);
        },
        { once: true }
      )
    )
  ]);
  if (i === 1) allowed.add(name);
  return i === 0 || i === 1;
}

async function work(prompt) {
  const text = prompt.trim();
  if (!text) {
    draw();
    return;
  }
  if (text === '?' || text.startsWith('/')) {
    if (await command(text)) return;
  }
  print(`\n${C.bold('❯')} ${wrap(text, cols() - 4).join('\n  ')}\n`);
  record({ type: 'user', message: { role: 'user', content: text } });
  turn = new AbortController();
  const { signal } = turn,
    begun = Date.now();
  let last = '',
    same = 0;
  set('working');
  try {
    await look();
    if (!model) throw new Error('No chat model is installed. Open "Local models" in Agent Deck and pick one.');
    const pics = model.vision ? pictures(text, at) : [];
    messages.push({ role: 'user', content: pics.length ? [{ type: 'text', text }, ...pics] : text });
    for (let step = 0; ; step++) {
      const offer = tools && step < 16 && same < 2 ? TOOLS.filter(t => mode !== 'plan' || !CHANGES.has(t.function.name)) : [];
      const uuid = crypto.randomUUID(),
        id = 'msg_' + uuid.slice(0, 12);
      let told = 0;
      const save = t =>
        record({
          uuid,
          type: 'assistant',
          message: { id, role: 'assistant', model: model.id, content: [{ type: 'text', text: t }] }
        });
      let r;
      try {
        r = await complete(offer, signal, t => {
          partial = t;
          if (Date.now() - told > 450) {
            told = Date.now();
            save(t);
            draw();
          }
        });
      } catch (e) {
        const t = partial.trim();
        partial = '';
        if (t) {
          save(t);
          messages.push({ role: 'assistant', content: t });
          print(wrap(t, cols() - 3, '  ').join('\n'));
        }
        throw e;
      }
      partial = '';
      if (r.text) {
        save(r.text);
        print(`${C.green('●')} ${wrap(r.text, cols() - 4).join('\n  ')}`);
      }
      if (r.stop === 'length' && !r.calls.length) print(C.dim('  (stopped at the length limit — say "continue")'));
      messages.push({
        role: 'assistant',
        content: r.text,
        ...(r.calls.length
          ? {
              tool_calls: r.calls.map(c => ({
                id: (c.id ||= 'call_' + crypto.randomUUID().slice(0, 8)),
                type: 'function',
                function: { name: c.name, arguments: c.args || '{}' }
              }))
            }
          : {})
      });
      if (!r.calls.length) {
        if (!r.text) throw new Error('The model gave no answer. Try again or choose another model with /model.');
        break;
      }
      for (const c of r.calls) {
        let a = null;
        try {
          a = JSON.parse(c.args || '{}');
        } catch {}
        const rec = asRecord(c.name, a || {}, at),
          sig = c.name + c.args;
        same = sig === last ? same + 1 : 0;
        last = sig;
        record({
          type: 'assistant',
          message: { id: 'msg_' + c.id, role: 'assistant', model: model.id, content: [{ type: 'tool_use', id: c.id, ...rec }] }
        });
        print(
          `${C.green('●')} ${C.bold(c.name)} ${tail(
            String(asLine(c.name, a || {}) || '')
              .split('\n')[0]
              .replaceAll(cwd + '/', ''),
            cols() - c.name.length - 6
          )}`
        );
        let out;
        if (!a) out = { text: 'The arguments were not valid JSON. Try again.', error: true };
        else if (offer.length && !offer.some(t => t.function.name === c.name))
          out = { text: `The tool "${c.name}" is not available now.`, error: true };
        else if (!(await permitted(c.name, a, signal)))
          out = { text: signal.aborted ? 'Interrupted.' : 'The person said no. Ask what to do instead.', error: true, no: true };
        else {
          doing = c.name === 'run' ? 'Running' : 'Working';
          draw();
          out = await useTool(c.name, a, { cwd, at, signal });
          doing = 'Working';
        }
        if (same >= 2) out.text += '\n(You already did exactly this. Do not repeat it; answer now.)';
        record({
          type: 'user',
          ...(out.extra ? { toolUseResult: out.extra } : {}),
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: c.id, content: out.text, is_error: !!out.error }]
          }
        });
        messages.push({ role: 'tool', tool_call_id: c.id, content: out.text });
        const lines = out.text.replaceAll(cwd + '/', '').split('\n');
        print(
          (out.error ? C.red : C.dim)(
            wrap(
              lines.slice(0, 6).join('\n') + (lines.length > 6 ? `\n… +${lines.length - 6} lines` : ''),
              cols() - 6,
              '    '
            ).join('\n')
          )
        );
        if (signal.aborted) throw new Error('aborted');
      }
    }
  } catch (e) {
    const t = signal.aborted ? 'Interrupted.' : e.message;
    // Offene Werkzeug-Aufrufe brauchen eine Antwort, sonst weist die Engine den nächsten Auftrag ab.
    const open = messages.at(-1)?.tool_calls || [];
    for (const c of open) messages.push({ role: 'tool', tool_call_id: c.id, content: 'Interrupted.' });
    print((signal.aborted ? C.dim : C.red)(wrap(t, cols() - 4, '  ').join('\n')));
    record(
      signal.aborted
        ? { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }
        : {
            type: 'assistant',
            isApiErrorMessage: true,
            message: {
              id: 'msg_' + crypto.randomUUID().slice(0, 12),
              role: 'assistant',
              model: model?.id || 'local',
              content: [{ type: 'text', text: t }]
            }
          }
    );
  } finally {
    turn = null;
    partial = '';
    record({ type: 'system', subtype: 'turn_duration', durationMs: Date.now() - begun });
    set('idle');
  }
}

async function command(text) {
  const [c, ...r] = text.split(/\s+/),
    rest = r.join(' '),
    say = t => {
      print(C.dim(wrap(t, cols() - 3, '  ').join('\n')));
      return true;
    };
  if (c === '?' || c === '/help')
    return say(
      '/model  choose a model\n/mode   when to ask: manual, edit, plan, auto\n/tools  files and commands on or off\n/think  let the model think first, on or off\n/clear  start over\nEsc     interrupt'
    );
  if (c === '/clear' || c === '/new') {
    session = crypto.randomUUID();
    messages = [];
    allowed = new Set();
    record({ type: 'user', isMeta: true, message: { role: 'user', content: '' } });
    return say('Started over.');
  }
  if (c === '/tools') {
    tools = rest ? rest === 'on' : !tools;
    return say(`Files and commands: ${tools ? 'on' : 'off'}`);
  }
  if (c === '/mode') {
    if (rest && !MODES[rest]) return say(`Unknown. Choose: ${Object.keys(MODES).join(', ')}`);
    if (rest) mode = rest;
    else {
      const k = Object.keys(MODES),
        i = await ask(
          'Which mode?',
          k.map(x => `${x} – ${MODES[x]}`)
        );
      if (i >= 0) mode = k[i];
    }
    return say(`${mode}: ${MODES[mode]}`);
  }
  if (c === '/model' || c === '/think') {
    try {
      const list = await look();
      if (!list.length) return say('No chat model is installed. Open "Local models" in Agent Deck.');
      if (c === '/think') {
        const on = rest ? rest === 'on' : !model.think;
        await call('PATCH', `/models/${encodeURIComponent(model.id)}`, { think: on });
        await look();
        return say(`${model.name} ${on ? 'thinks first (slower)' : 'answers directly'}`);
      }
      let hit = rest && list.find(m => m.id === rest || m.name.toLowerCase().includes(rest.toLowerCase()));
      if (!hit) {
        const i = await ask(
          'Select model',
          list.slice(0, 9).map(m => m.name + (m.vision ? ' (sees pictures)' : ''))
        );
        hit = list[i];
      }
      if (hit) {
        wanted = hit.id;
        await look();
      }
      return say(`Model: ${model.name}`);
    } catch (e) {
      return say(e.message);
    }
  }
  return false;
}

/* ---------- Tasten ---------- */
let queue = Promise.resolve(),
  paste = null,
  esc = null;
const cancel = () => {
  if (dialog) dialog.done(-1);
  else if (turn) turn.abort();
  else if (input) {
    input = '';
    draw();
  }
};
function feed(s) {
  while (s) {
    if (paste !== null) {
      const e = s.indexOf('\x1b[201~');
      if (e < 0) {
        paste += s;
        return;
      }
      input += (paste + s.slice(0, e)).replace(/\r\n?/g, '\n');
      paste = null;
      s = s.slice(e + 6);
      if (!turn && !dialog) draw();
      continue;
    }
    if (s.startsWith('\x1b[200~')) {
      paste = '';
      s = s.slice(6);
      continue;
    }
    const seq = s.match(/^\x1b(?:\[[\d;?]*[ -/]*[@-~]|O.)/)?.[0];
    if (seq) {
      s = s.slice(seq.length);
      if (dialog && /[AB]$/.test(seq)) {
        const n = dialog.options.length;
        dialog.at = (dialog.at + (seq.endsWith('A') ? n - 1 : 1)) % n;
        draw();
      }
      continue;
    }
    const ch = [...s][0];
    s = s.slice(ch.length);
    if (ch === '\x1b') {
      if (!s) {
        clearTimeout(esc);
        esc = setTimeout(cancel, 30);
      }
      continue;
    }
    if (ch === '\x03') {
      if (!dialog && !turn && !input) process.exit(0);
      cancel();
      continue;
    }
    if (ch === '\x04' && !input && !turn && !dialog) process.exit(0);
    if (dialog) {
      if (ch === '\r' || ch === '\n') dialog.done(dialog.at);
      else if (/[1-9]/.test(ch) && Number(ch) <= dialog.options.length) dialog.done(Number(ch) - 1);
      continue;
    }
    if (ch === '\r') {
      const t = input;
      input = '';
      if (t.trim())
        queue = queue
          .then(() => work(t))
          .catch(e => {
            print(C.red(e.message));
            set('idle');
          });
      continue;
    }
    if (ch === '\x15') input = '';
    else if (ch === '\x17') input = input.replace(/\S*\s*$/, '');
    else if (ch === '\x7f' || ch === '\b') input = [...input].slice(0, -1).join('');
    else if (ch === '\n') input += ch;
    else if (ch >= ' ') input += ch;
    if (!turn) draw();
  }
}
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
  clearTimeout(esc);
  feed(d);
});
process.stdin.on('end', () => process.exit(0));
process.stdout.on('resize', draw);
process.stdout.write('\x1b[?2004h');
process.on('exit', () => {
  try {
    process.stdout.write('\x1b[?2004l');
  } catch {}
});
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => process.exit(0));

restore();
await look().catch(() => {});
print(
  `${C.green('▍')}${C.bold('Agent Deck Local')}  ${model ? model.name : 'no model installed'}\n${C.dim(`▍${tail(cwd, cols() - 4)}`)}${messages.length ? C.dim(`\n  continues with ${messages.length} messages`) : ''}`
);
