// Rezepte: Eine Datei beschreibt eine Engine vollständig – wo sie herkommt, woran man eine passende Fassung erkennt,
// wie man sie prüft und mit welchem Befehl welche Art Modell läuft. Im Programm steht nichts über einzelne Engines.
import fs from 'node:fs';
import path from 'node:path';
import { LocalError } from './fetch.mjs';

export const TASKS = Object.freeze(['chat', 'listen', 'speak', 'embed', 'rerank']);
const WIRES = Object.freeze(['sherpa-ws']);
const ID = /^[a-z][a-z0-9-]{1,30}$/;
const bad = (id, why) => {
  throw new LocalError('recipe', `Recipe ${id || '?'}: ${why}`);
};

const rx = new Map();
export function re(pattern) {
  let r = rx.get(pattern);
  if (!r) rx.set(pattern, (r = new RegExp(pattern, 'i')));
  return r;
}

/** Prüft ein Rezept und gibt es bereinigt zurück. Meldet den ersten Fehler so, dass man ihn beheben kann. */
export function checkRecipe(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) bad('', 'must be a JSON object');
  if (!ID.test(r.id || '')) bad(r.id, 'id must be lower-case letters, digits and dashes');
  if (typeof r.name !== 'string' || !r.name.trim()) bad(r.id, 'name is missing');
  const s = r.source || {};
  if (!/^(?!\.)[\w.-]+\/(?!\.)[\w.-]+$/.test(s.repo || '')) bad(r.id, 'source.repo must be "owner/name" on GitHub');
  if (!s.asset) bad(r.id, 'source.asset (pattern for the file name) is missing');
  const patterns = [['source.asset', s.asset], ['source.tag', s.tag], ...(r.keep || []).map(k => ['keep', k])];
  for (const k of r.kinds || []) {
    if (!ID.test(k.id || '')) bad(r.id, 'every kind needs an id');
    const at = `kind ${k.id}`;
    if (!TASKS.includes(k.task)) bad(r.id, `${at}: task must be one of ${TASKS.join(', ')}`);
    if (!['server', 'command'].includes(k.mode)) bad(r.id, `${at}: mode must be "server" or "command"`);
    if (!Array.isArray(k.cmd) || typeof k.cmd[0] !== 'string' || !k.cmd[0].startsWith('{root}/'))
      bad(r.id, `${at}: cmd must be a list that starts with "{root}/…"`);
    if (!k.files || !Object.keys(k.files).length) bad(r.id, `${at}: files is missing`);
    if (k.mode === 'server' && !(k.health && (WIRES.includes(k.wire) || (Array.isArray(k.paths) && k.paths.length))))
      bad(r.id, `${at}: a server needs health and paths (or wire: ${WIRES.join(', ')})`);
    if (k.mode === 'server' && !JSON.stringify(k.cmd).includes('{socket}') && !JSON.stringify(k.cmd).includes('{port}'))
      bad(r.id, `${at}: a server needs {socket} or {port} in cmd`);
    if (k.mode === 'command' && !['file', 'text', 'json:text'].includes(k.output))
      bad(r.id, `${at}: output must be file, text or json:text`);
    const known = new Set([
      'root',
      'prefix',
      'id',
      'socket',
      'port',
      'ctx',
      'threads',
      'reasoning',
      'lang',
      'wishlang',
      'voice',
      'speed',
      'steps',
      'out',
      'text',
      'inputs',
      ...Object.keys(k.files)
    ]);
    for (const m of JSON.stringify(k.cmd).matchAll(/\{(\w+)\}/g))
      if (!known.has(m[1])) bad(r.id, `${at}: unknown placeholder {${m[1]}}`);
    patterns.push(
      [at, k.name],
      [at, k.notName],
      [at, k.arch],
      ...Object.values(k.files).map(f => [at, f.replace(/^\??\*?/, '')])
    );
  }
  if (r.check && !(Array.isArray(r.check.cmd) && String(r.check.cmd[0]).startsWith('{root}/')))
    bad(r.id, 'check.cmd must be a list that starts with "{root}/…"');
  for (const [where, p] of patterns)
    if (p !== undefined)
      try {
        re(p);
      } catch {
        bad(r.id, `${where}: "${p}" is not a valid pattern`);
      }
  return { schema: 1, formats: [], keep: [], env: {}, kinds: [], home: `https://github.com/${s.repo}`, license: '', ...r };
}

/** Setzt Platzhalter ein. Eine innere Liste ist eine Gruppe, die ganz wegfällt, wenn einer ihrer Werte fehlt. */
export function fill(cmd, vars) {
  const one = s => s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] === undefined || vars[k] === null ? '' : String(vars[k])));
  const out = [];
  for (const part of cmd) {
    if (Array.isArray(part)) {
      const names = [...part.join(' ').matchAll(/\{(\w+)\}/g)].map(m => m[1]);
      if (names.every(n => vars[n] !== undefined && vars[n] !== null && vars[n] !== '')) out.push(...part.map(one));
    } else if (part === '{inputs}') out.push(...(vars.inputs || []));
    else out.push(one(part));
  }
  return out;
}

/** Alle Dateien eines Modellordners, Unterordner mit „/“ am Ende. */
export function filesIn(dir) {
  const out = [];
  const walk = (d, rel, depth) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = rel + e.name;
      if (e.isDirectory()) {
        out.push(p + '/');
        if (depth < 3) walk(path.join(d, e.name), p + '/', depth + 1);
      } else if (e.name !== 'model.json' && !e.name.endsWith('.part')) out.push(p);
    }
  };
  walk(dir, '', 0);
  return out.sort();
}

/**
 * Ordnet den Rollen eines Rezepts die Dateien zu; null, wenn eine fehlt.
 * „?“ davor heißt: darf fehlen, „*“: alle Treffer mit Komma. Kleine Fassungen (int8) gewinnen.
 */
export function matchFiles(kind, files) {
  const roles = {},
    used = new Set();
  const entries = Object.entries(kind.files).map(([role, p]) => ({
    role,
    optional: p.startsWith('?'),
    many: /^\??\*/.test(p),
    rx: re(p.replace(/^\??\*?/, ''))
  }));
  // Dateien, die eine genauere Rolle beansprucht (mmproj), gehen nicht als „irgendein .gguf“ durch.
  entries.sort((a, b) => b.rx.source.length - a.rx.source.length);
  for (const e of entries) {
    const hits = files
      .filter(f => e.rx.test(f) && !used.has(f))
      .sort((a, b) => /int8/.test(b) - /int8/.test(a) || a.length - b.length);
    if (!hits.length) {
      if (e.optional) continue;
      return null;
    }
    roles[e.role] = e.many ? hits : hits[0];
    for (const h of e.many ? hits : [hits[0]]) used.add(h);
  }
  return roles;
}

/** Welche Art Modell ist das? Entscheidet nach Bauart, Name und vorhandenen Dateien. */
export function kindFor(recipe, { name = '', files = [], arch = '' }) {
  for (const k of recipe.kinds) {
    if (k.notName && re(k.notName).test(name)) continue;
    const byArch = k.arch && arch && re(k.arch).test(arch),
      byName = k.name && re(k.name).test(name);
    if ((k.arch || k.name) && !byArch && !byName) continue;
    const roles = matchFiles(k, files);
    if (roles) return { kind: k, roles };
  }
  return null;
}
