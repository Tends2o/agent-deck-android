// Werkzeuge des eingebauten Agenten. Wenige und einfache: Kleine Modelle treffen damit deutlich sicherer.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const OUT = 3200;
const clip = (s, n = OUT) => {
  s = String(s)
    .replace(/\x1b\[[\d;?]*[a-zA-Z]/g, '')
    .replace(/\r\n?/g, '\n');
  return s.length <= n
    ? s
    : s.slice(0, Math.floor(n * 0.65)) + `\n… ${s.length - n} characters left out …\n` + s.slice(-Math.floor(n * 0.35));
};
const fn = (name, description, properties, required) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } }
});
const str = description => ({ type: 'string', description });

export const TOOLS = [
  fn('list_dir', 'List the files in a folder.', { path: str('Folder, e.g. "." or "src"') }, ['path']),
  fn(
    'read_file',
    'Read a text file.',
    { path: str('File'), from_line: { type: 'integer', description: 'First line, for long files' } },
    ['path']
  ),
  fn(
    'search',
    'Find files by name, or by text inside them.',
    { text: str('File name or text to find'), path: str('Folder, default "."') },
    ['text']
  ),
  fn('write_file', 'Create a file or replace it completely.', { path: str('File'), content: str('The whole new content') }, [
    'path',
    'content'
  ]),
  fn(
    'edit_file',
    'Replace one exact piece of text in a file.',
    { path: str('File'), old: str('Exact text that is there now'), new: str('Text that takes its place') },
    ['path', 'old', 'new']
  ),
  fn('run', 'Run a shell command (bash) and return its output.', { command: str('The command') }, ['command'])
];
export const CHANGES = new Set(['write_file', 'edit_file', 'run']);

/** So heißen die Schritte im Verlauf, damit die Oberfläche sie wie bei den anderen Agenten zeigt. */
export function asRecord(name, a, at) {
  if (name === 'run') return { name: 'Bash', input: { command: String(a.command || '') } };
  if (name === 'read_file')
    return { name: 'Read', input: { file_path: at(a.path), ...(a.from_line > 1 ? { offset: a.from_line } : {}) } };
  if (name === 'write_file') return { name: 'Write', input: { file_path: at(a.path), content: String(a.content ?? '') } };
  if (name === 'edit_file')
    return { name: 'Edit', input: { file_path: at(a.path), old_string: String(a.old ?? ''), new_string: String(a.new ?? '') } };
  if (name === 'search') return { name: 'Grep', input: { pattern: String(a.text || ''), path: at(a.path || '.') } };
  return { name: 'list_dir', input: { path: at(a.path || '.') } };
}
export const asLine = (name, a) => ({ run: a.command, search: `${a.text} in ${a.path || '.'}` })[name] || a.path || '.';

function sh(cmd, args, { cwd, signal, timeout }) {
  return new Promise(ok => {
    const c = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '',
      why = '';
    const kill = () => {
      try {
        process.kill(-c.pid, 'SIGTERM');
      } catch {}
      setTimeout(() => {
        try {
          process.kill(-c.pid, 'SIGKILL');
        } catch {}
      }, 1500).unref();
    };
    const stop = () => {
        why = 'interrupted';
        kill();
      },
      timer = setTimeout(() => {
        why = `stopped after ${timeout / 1000} s`;
        kill();
      }, timeout);
    const add = d => {
      if (out.length < 400000) out += d;
    };
    c.stdout.on('data', add);
    c.stderr.on('data', add);
    signal?.addEventListener('abort', stop, { once: true });
    const end = code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      ok({ code, out, why });
    };
    c.on('error', e => {
      out += e.message;
      end(-1);
    });
    c.on('close', end);
  });
}

const EXTRA = {
  structuredPatch: (file, before, a) => {
    const at = before.slice(0, before.indexOf(a.old)).split('\n').length,
      o = a.old.split('\n'),
      n = a.new.split('\n');
    return [
      {
        oldStart: at,
        oldLines: o.length,
        newStart: at,
        newLines: n.length,
        lines: [...o.map(l => '-' + l), ...n.map(l => '+' + l)]
      }
    ];
  }
};

export async function useTool(name, a, { cwd, at, signal }) {
  const bad = text => ({ text, error: true });
  try {
    if (name === 'list_dir') {
      const dir = at(a.path || '.'),
        list = (await fsp.readdir(dir, { withFileTypes: true }))
          .filter(e => e.name !== '.git')
          .sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name));
      return {
        text: list.length
          ? clip(
              list
                .slice(0, 120)
                .map(e => e.name + (e.isDirectory() ? '/' : ''))
                .join('\n') + (list.length > 120 ? `\n… and ${list.length - 120} more` : '')
            )
          : '(empty folder)'
      };
    }
    if (name === 'read_file') {
      const f = at(a.path),
        st = await fsp.stat(f);
      if (st.isDirectory()) return bad(`${a.path} is a folder. Use list_dir.`);
      if (st.size > 4e6) return bad(`${a.path} is too large (${(st.size / 1e6).toFixed(1)} MB). Use search or run.`);
      const b = await fsp.readFile(f);
      if (b.subarray(0, 4000).includes(0)) return bad(`${a.path} is not a text file.`);
      const all = b.toString('utf8').split('\n'),
        from = Math.max(1, Math.trunc(Number(a.from_line)) || 1);
      let text = '',
        i = from - 1;
      for (; i < all.length && text.length + all[i].length < OUT + 1200; i++) text += all[i] + '\n';
      if (i === from - 1 && i < all.length) {
        text = all[i].slice(0, OUT) + '…\n';
        i++;
      }
      return {
        text:
          (text || '(empty file)') +
          (i < all.length ? `… continues: lines ${from}–${i} of ${all.length}. Use from_line ${i + 1} for more.` : '')
      };
    }
    if (name === 'search') {
      if (!a.text) return bad('"text" is missing.');
      const r = await sh(
        'rg',
        ['-n', '-F', '-i', '--no-heading', '--max-columns', '180', '-m', '6', '--', String(a.text), at(a.path || '.')],
        { cwd, signal, timeout: 30000 }
      );
      if (r.why) return bad(r.why);
      const all = await sh('rg', ['--files', at(a.path || '.')], { cwd, signal, timeout: 15000 }),
        want = path.basename(String(a.text)).toLowerCase();
      const names = all.out
          .split('\n')
          .filter(f => path.basename(f).toLowerCase().includes(want))
          .slice(0, 15),
        short = t => t.replaceAll(cwd + '/', '');
      return {
        text:
          [
            names.length ? 'Files with this name:\n' + short(names.join('\n')) : '',
            r.out ? 'Text found in:\n' + clip(short(r.out)) : ''
          ]
            .filter(Boolean)
            .join('\n') || 'Nothing found.'
      };
    }
    if (name === 'write_file') {
      const f = at(a.path),
        old = await fsp.readFile(f, 'utf8').catch(() => null);
      await fsp.mkdir(path.dirname(f), { recursive: true });
      await fsp.writeFile(f, String(a.content ?? ''));
      return {
        text: `${old === null ? 'Created' : 'Replaced'} ${a.path}.`,
        extra: { filePath: f, content: String(a.content ?? ''), type: old === null ? 'create' : 'update' }
      };
    }
    if (name === 'edit_file') {
      const f = at(a.path),
        before = await fsp.readFile(f, 'utf8'),
        o = String(a.old ?? ''),
        n = String(a.new ?? '');
      if (!o) return bad('"old" is empty. Give the exact text that is there now.');
      const hits = before.split(o).length - 1;
      if (!hits) return bad(`This text is not in ${a.path}. Read the file first and copy the text exactly.`);
      if (hits > 1) return bad(`This text is ${hits} times in ${a.path}. Give a longer piece that occurs once.`);
      await fsp.writeFile(
        f,
        before.replace(o, () => n)
      );
      return {
        text: `Changed ${a.path}.`,
        extra: { filePath: f, oldString: o, newString: n, structuredPatch: EXTRA.structuredPatch(f, before, { old: o, new: n }) }
      };
    }
    if (name === 'run') {
      if (!String(a.command || '').trim()) return bad('"command" is missing.');
      const r = await sh('bash', ['-c', String(a.command)], { cwd, signal, timeout: 180000 }),
        text = clip(r.out.trimEnd()) || '(no output)';
      return {
        text: r.why ? `${text}\n(${r.why})` : r.code ? `${text}\n(exit code ${r.code})` : text,
        error: !!(r.why || r.code),
        extra: { stdout: r.out.slice(0, 100000), stderr: '', interrupted: r.why === 'interrupted', isImage: false }
      };
    }
    return bad(`There is no tool "${name}". Tools: ${TOOLS.map(t => t.function.name).join(', ')}.`);
  } catch (e) {
    return bad(
      e.code === 'ENOENT' ? `${a.path} does not exist.` : e.code === 'EACCES' ? `No permission for ${a.path}.` : e.message
    );
  }
}

/** Bilder, deren Pfad im Text steht, für Modelle mit Augen. */
export function pictures(text, at) {
  const out = [];
  for (const m of text.matchAll(/(?:file:\/\/)?((?:\/|~\/|\.{0,2}\/)?[^\s'"<>()[\]`]+\.(?:png|jpe?g|bmp))\b/gi)) {
    try {
      const f = at(m[1]),
        st = fs.statSync(f);
      if (st.isFile() && st.size < 12e6 && out.length < 3)
        out.push({
          type: 'image_url',
          image_url: {
            url: `data:image/${/png$/i.test(f) ? 'png' : /bmp$/i.test(f) ? 'bmp' : 'jpeg'};base64,${fs.readFileSync(f).toString('base64')}`
          }
        });
    } catch {}
  }
  return out;
}
