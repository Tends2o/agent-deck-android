// Notizen im Gedächtnisformat von Claude Code: eine Datei je Gedanke, dazu eine Zeile in MEMORY.md.
import fs from 'node:fs';
import path from 'node:path';

const KEEP_BACKUPS = 20;

export const projectDirName = cwd => String(cwd).replace(/[^A-Za-z0-9]/g, '-');
export const memoryDir = home => path.join(home, '.claude', 'projects', projectDirName(home), 'memory');

export function slugify(title) {
  const s = String(title || '')
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return s || 'notiz-' + Date.now().toString(36);
}

export function parseNote(text) {
  const raw = String(text || '');
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const head = m ? m[1] : '';
  const field = k => (head.match(new RegExp(`^\\s*${k}:\\s*(.+)$`, 'm'))?.[1] || '').trim().replace(/^(["'])([\s\S]*)\1$/, '$2');
  const body = m ? raw.slice(m[0].length) : raw;
  return {
    hasHead: !!m,
    head,
    body: body.trim(),
    name: field('name'),
    description: field('description'),
    type: field('type'),
    links: [...new Set([...body.matchAll(/\[\[([^\]|\n]{1,80})(?:\|[^\]\n]*)?\]\]/g)].map(x => x[1].trim()))]
  };
}

const oneLine = s =>
  String(s || '')
    .replace(/\s+/g, ' ')
    .trim();
// Ein Doppelpunkt oder ein Anführungszeichen würde den Kopf sonst unlesbar machen.
const yaml = s => (/^[\w(„“][^:#"'\\]*$/.test(s) ? s : JSON.stringify(s));

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function backup(file, backupDir) {
  if (!fs.existsSync(file)) return;
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  fs.copyFileSync(file, path.join(backupDir, `${Date.now()}-${path.basename(file)}`));
  const old = fs.readdirSync(backupDir).sort();
  for (const f of old.slice(0, Math.max(0, old.length - KEEP_BACKUPS))) fs.rmSync(path.join(backupDir, f), { force: true });
}

/** Zeile in MEMORY.md setzen oder ersetzen. Alles andere in der Datei bleibt, wie es ist. */
export function indexLine(current, file, title, description) {
  const line = `- [${oneLine(title).replace(/[[\]]/g, '')}](${file})${description ? ' — ' + oneLine(description) : ''}`;
  const lines = String(current || '')
    .replace(/\s+$/, '')
    .split('\n')
    .filter((l, i, all) => l || i < all.length - 1);
  const at = lines.findIndex(l => l.includes(`](${file})`));
  if (at >= 0) lines[at] = line;
  else lines.push(line);
  return lines.filter((l, i) => l || i).join('\n') + '\n';
}

/**
 * Speichert eine Notiz. `file` = vorhandene Notiz ändern; `baseMtime` = Stand, den der Nutzer gesehen hat.
 * Wurde sie inzwischen geändert, wird nichts überschrieben.
 */
export function saveNote({ dir, backupDir, file = '', title, description = '', body, baseMtime = 0, type = 'project' }) {
  title = oneLine(title).slice(0, 120);
  body = String(body || '').trim();
  if (!title || !body) return { error: 'empty' };
  if (file && (path.basename(file) !== file || !file.endsWith('.md') || file === 'MEMORY.md')) return { error: 'name' };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!file) {
    const base = slugify(title);
    let n = 1;
    do {
      file = base + (n > 1 ? '-' + n : '') + '.md';
      n++;
    } while (fs.existsSync(path.join(dir, file)) || file === 'memory.md');
  }
  const full = path.join(dir, file);
  let head = '';
  if (fs.existsSync(full)) {
    const now = fs.statSync(full).mtimeMs;
    const cur = fs.readFileSync(full, 'utf8');
    if (Math.abs(now - Number(baseMtime || 0)) > 1) return { conflict: true, mtime: now, text: cur };
    head = parseNote(cur).head;
  }
  description = oneLine(description).slice(0, 240);
  if (head) {
    head = /^description:/m.test(head)
      ? head.replace(/^description:.*$/m, () => `description: ${yaml(description)}`)
      : `${head}\ndescription: ${yaml(description)}`;
  } else {
    head = `name: ${file.slice(0, -3)}\ndescription: ${yaml(description || title)}\nmetadata:\n  type: ${/^(user|feedback|project|reference)$/.test(type) ? type : 'project'}`;
  }
  const memory = path.join(dir, 'MEMORY.md');
  backup(full, backupDir);
  backup(memory, backupDir);
  writeAtomic(full, `---\n${head}\n---\n\n${body}\n`);
  let index = '';
  try {
    index = fs.readFileSync(memory, 'utf8');
  } catch {}
  writeAtomic(memory, indexLine(index, file, title, description));
  return { ok: true, file, path: full, mtime: fs.statSync(full).mtimeMs };
}

/** Verweis [[name]] an eine Notiz anhängen. */
export function linkNote({ full, target, backupDir, remove = false }) {
  const cur = fs.readFileSync(full, 'utf8');
  const has = parseNote(cur).links.includes(target);
  if (remove) {
    if (!has) return false;
    backup(full, backupDir);
    writeAtomic(full, cur.replaceAll(`[[${target}]]`, target).replace(/\n+Verwandt: *\n*$/, '\n'));
    return true;
  }
  if (has) return false;
  backup(full, backupDir);
  const m = cur.match(/\nVerwandt: (.*)\n*$/);
  writeAtomic(
    full,
    m ? cur.replace(/\s*$/, '') + `, [[${target}]]\n` : cur.replace(/\s*$/, '') + `\n\nVerwandt: [[${target}]]\n`
  );
  return true;
}
