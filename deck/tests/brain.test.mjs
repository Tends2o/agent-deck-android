import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBrain, redact, secretPath, createPathFinder } from '../server/brain.mjs';
import { placeNodes } from '../server/brain-layout.mjs';
import { indexLine, parseNote, saveNote, slugify } from '../server/brain-notes.mjs';
import { setAgentsHint } from '../server/brain-cli.mjs';

function world() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brain-')));
  const home = root + '/home',
    put = (p, t) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, t);
      return p;
    };
  const slug = home.replace(/[^A-Za-z0-9]/g, '-');
  put(home + '/uhr/app.js', 'x');
  put(home + '/uhr/README.md', '# Die Uhr\nZeigt die Zeit.');
  put(home + '/uhr/.env', 'KEY=1');
  put(home + '/.ssh/id_rsa', 'x');
  put(home + '/uhr/api-token.txt', 'x');
  fs.symlinkSync(home + '/.ssh/id_rsa', home + '/uhr/harmlos.txt');
  const id = '11111111-2222-3333-4444-555555555555',
    file = `${home}/.claude/projects/${slug}/${id}.jsonl`;
  const T0 = Date.parse('2026-12-01T10:00:00Z');
  let n = 0;
  const line = o =>
    JSON.stringify({ timestamp: new Date(T0 + n++ * 60000).toISOString(), cwd: home, uuid: 'u' + n, ...o }) + '\n';
  const user = t => line({ type: 'user', message: { role: 'user', content: t } });
  const tool = (name, input) => line({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
  const say = t => line({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } });
  put(
    file,
    user('Baue mir eine Größe-Uhr. Mein Schlüssel ist sk-ant-REDACTED und password: hunter2hunter') +
      tool('Edit', { file_path: home + '/uhr/app.js' }) +
      tool('Bash', { command: `cd ~/uhr && cat .env harmlos.txt README.md && cat ~/.ssh/id_rsa` }) +
      say('Fertig, die Uhr läuft.')
  );
  put(`${home}/.claude/projects/${slug}/memory/uhr.md`, '---\nname: uhr\ndescription: Alles zur Uhr\n---\nSiehe [[farben]].\n');
  put(`${home}/.claude/projects/${slug}/memory/farben.md`, '---\nname: farben\ndescription: Welche Farben\n---\nBlau.\n');
  put(`${home}/.claude/projects/${slug}/memory/MEMORY.md`, '- [Die Uhr](uhr.md) — Alles zur Uhr\n');
  // Rauschen: Testordner ohne Bedeutung
  put(`${home}/.claude/projects/-nirgends-x/99999999-2222-3333-4444-555555555555.jsonl`, user('Rauschen'));
  const make = () => createBrain({ state: root + '/state', home, prefix: root + '/usr', tmp: '/nirgends', shared: root + '/sd' });
  return { root, home, file, id, slug, user, tool, say, make, end: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('Verzeichnis: findet, was da ist, und wächst mit', async () => {
  const w = world(),
    b = w.make();
  await b.refresh();
  let v = b.get();
  const at = l => v.nodes.label.indexOf(l);
  assert.equal(v.nodes.type.filter(t => t === 'session').length, 1, 'Testordner zählen nicht');
  assert.ok(at('app.js') >= 0 && at('README.md') >= 0);
  assert.equal(v.nodes.proj[v.nodes.type.indexOf('session')], 'uhr');
  assert.equal(v.nodes.label[v.nodes.id.indexOf(`n:${w.slug}/uhr.md`)], 'Die Uhr');
  assert.equal(v.links.length, 1, 'Verweis zwischen Notizen');
  assert.equal(b.search('grosse uhr')[0].id, 's:claude:' + w.id, 'ß und Umlaute stören nicht');
  assert.equal(b.search('uhr lauft')[0].id, 's:claude:' + w.id, 'auch in Antworten');
  assert.deepEqual(b.search('gibtsnicht'), []);
  const before = Object.fromEntries(v.nodes.id.map((id, i) => [id, v.nodes.x[i] + ',' + v.nodes.y[i]]));

  // Halbe letzte Zeile: erst beim nächsten Mal, dann ganz.
  const more = w.user('Jetzt bitte in Blau');
  fs.appendFileSync(w.file, more.slice(0, 40));
  await b.refresh();
  assert.equal(b.node('s:claude:' + w.id).prompts.length, 1);
  fs.appendFileSync(w.file, more.slice(40) + 'x'.repeat(600 * 1024) + '\n' + w.user('Und größer'));
  fs.writeFileSync(w.home + '/uhr/neu.md', '# Neu');
  await b.refresh();
  v = b.get();
  assert.deepEqual(
    b
      .node('s:claude:' + w.id)
      .prompts.map(p => p.text)
      .slice(1),
    ['Jetzt bitte in Blau', 'Und größer']
  );
  for (const [id, xy] of Object.entries(before)) {
    const i = v.nodes.id.indexOf(id);
    assert.equal(v.nodes.x[i] + ',' + v.nodes.y[i], xy, 'nichts wandert');
  }

  // Auch Gespräche mit dem eingebauten Agenten gehören dazu.
  const own = `${w.root}/state/local/chats/projects/${w.slug}/12121212-2222-3333-4444-555555555555.jsonl`;
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, w.user('Zaunkönig ohne Internet'));
  await b.refresh();
  assert.equal(b.search('zaunkonig')[0].id, 's:local:12121212-2222-3333-4444-555555555555');

  // Umgeschrieben: von vorn, nichts doppelt.
  fs.writeFileSync(w.file, w.user('Ganz neu begonnen und viel kürzer'));
  await b.refresh();
  assert.deepEqual(
    b.node('s:claude:' + w.id).prompts.map(p => p.text),
    ['Ganz neu begonnen und viel kürzer']
  );
  b.close();
  const again = w.make();
  assert.ok(await again.open(), 'Stand ist gesichert');
  assert.equal(again.search('neu begonnen').length, 1);
  w.end();
});

test('Abgebrochener erster Lauf: erst zu Ende lesen, dann Plätze vergeben', async () => {
  const w = world(),
    a = w.make();
  await a.refresh();
  a.close();
  const f = fs.readdirSync(w.root + '/state/brain').find(n => n.startsWith('index')),
    j = JSON.parse(fs.readFileSync(w.root + '/state/brain/' + f, 'utf8'));
  assert.equal(j.whole, true);
  fs.writeFileSync(w.root + '/state/brain/' + f, JSON.stringify({ ...j, whole: false }));
  const b = w.make();
  assert.equal(await b.open(), null);
  await b.refresh();
  assert.ok(b.get().nodes.id.length > 2);
  b.close();
});

test('Schutz: Geheimes steht nirgends im Verzeichnis', async () => {
  const w = world(),
    b = w.make();
  await b.refresh();
  b.save();
  const all =
    fs.readFileSync(w.root + '/state/brain/index.json', 'utf8') +
    JSON.stringify(b.get()) +
    JSON.stringify(b.node('s:claude:' + w.id));
  for (const bad of ['REDACTED', 'hunter2', '.ssh', 'id_rsa', '/.env', 'harmlos', 'api-token'])
    assert.ok(!all.includes(bad), bad);
  assert.equal(fs.statSync(w.root + '/state/brain/index.json').mode & 0o77, 0);
  for (const p of [
    '/h/.ssh/x',
    '/h/a/.env.local',
    '/h/a/signing/x',
    '/h/my-secret.txt',
    '/h/x.keystore',
    '/h/node_modules/a/b.js',
    '/h/.claude/settings.json'
  ])
    assert.ok(secretPath(p), p);
  assert.ok(!secretPath('/h/uhr/app.js'));
  assert.equal(redact('nimm ghp_abcdefghijklmnopqrstuvwx bitte'), 'nimm ••• bitte');
  assert.match(redact('Bearer abcdefghijklmnop123'), /^•••$/);
  assert.equal(redact('Das Token-Limit ist erreicht'), redact('Das Token-Limit ist erreicht'));
  await b.clear();
  assert.ok(!fs.existsSync(w.root + '/state/brain/index.json'));
  w.end();
});

test('Mitnehmen und Notizen', async () => {
  const w = world(),
    b = w.make();
  await b.refresh();
  const t = b.takeAlong(['s:claude:' + w.id, `n:${w.slug}/uhr.md`, 'gibt:es:nicht']);
  assert.equal(t.paths.length, 2);
  const digest = fs.readFileSync(t.digest, 'utf8');
  assert.match(digest, /user:\*\* Baue mir eine/);
  assert.match(digest, /~\/uhr\/app\.js \(changed\)/);
  assert.ok(!digest.includes('REDACTED'));
  const r = await b.putNote({ title: 'Größe: der Uhr', body: 'Immer 80 %.', description: 'Maße "genau"' });
  assert.ok(r.ok && r.id.endsWith('/groesse-der-uhr.md'));
  const dir = `${w.home}/.claude/projects/${w.slug}/memory/`;
  assert.match(
    fs.readFileSync(dir + 'MEMORY.md', 'utf8'),
    /^- \[Die Uhr\]\(uhr\.md\).*\n- \[Größe: der Uhr\]\(groesse-der-uhr\.md\) — Maße "genau"\n$/
  );
  assert.equal(b.search('80')[0].id, r.id);
  assert.ok((await b.putNote({ id: r.id, title: 'Größe', body: 'anders', baseMtime: 5 })).conflict, 'nichts überschreiben');
  assert.ok((await b.putNote({ id: r.id, title: 'Größe', body: 'anders', baseMtime: r.mtime })).ok);
  assert.ok(await b.connect(r.id, `n:${w.slug}/farben.md`));
  assert.match(fs.readFileSync(dir + 'groesse-der-uhr.md', 'utf8'), /Verwandt: \[\[farben\]\]/);
  assert.ok(await b.connect(r.id, 's:claude:' + w.id));
  assert.equal(b.node(r.id).links.length, 2);
  assert.ok(fs.readdirSync(w.root + '/state/brain/backup').length > 0);
  assert.equal((await b.putNote({ title: '', body: 'x' })).error, 'empty');
  assert.equal(saveNote({ dir, backupDir: dir, file: '../x.md', title: 'a', body: 'b' }).error, 'name');
  assert.equal(slugify('Österreich & Straße!'), 'oesterreich-strasse');
  assert.equal(indexLine('# Kopf\n\n- [A](a.md)\n', 'a.md', 'B', ''), '# Kopf\n\n- [B](a.md)\n');
  assert.deepEqual(parseNote('ohne Kopf [[a]] [[a|b]]').links, ['a']);
  w.end();
});

test('Plätze: keiner doppelt, gleich bei gleichem Anfang, nichts wandert', async () => {
  const make = (n, from = 0) =>
    Array.from({ length: n }, (_, i) => ({
      id: 'x' + (i + from),
      type: ['session', 'file', 'note'][i % 3],
      proj: 'p' + ((i * i) % 7),
      dir: 'd' + (i % 5),
      first: i
    }));
  const a = {},
    b = {},
    t0 = performance.now();
  await placeNodes(make(700), a);
  await placeNodes(make(700), b);
  assert.ok(performance.now() - t0 < 4000);
  assert.deepEqual(a.cells, b.cells);
  assert.equal(new Set(Object.values(a.cells).map(c => c[0] + ',' + c[1])).size, 700);
  const before = JSON.stringify(a.cells);
  await placeNodes([...make(700), ...make(60, 700)], a);
  for (const [id, c] of Object.entries(JSON.parse(before))) assert.deepEqual(a.cells[id], c);
  await placeNodes(make(10), a, { now: 1e12 });
  assert.ok(a.cells.x500, 'Platz bleibt noch 30 Tage frei');
  await placeNodes(make(10), a, { now: 1e12 + 31 * 864e5 });
  assert.ok(!a.cells.x500);
});

test('Dateien in Befehlen', () => {
  const f = createPathFinder('/h');
  assert.deepEqual(f.inCommand('cd ~/uhr && node bau.mjs src/a.js | tee $HOME/log.txt; cd .. && cat b.md', '/h'), [
    '/h/uhr/bau.mjs',
    '/h/uhr/src/a.js',
    '/h/log.txt',
    '/h/b.md'
  ]);
});

test('Hinweis für alle Agenten: nur der eigene Abschnitt', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hint-')),
    file = home + '/.config/agent-deck/AGENTS.md';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '# Meins\n\nText.\n');
  assert.ok(setAgentsHint(home, true));
  assert.ok(!setAgentsHint(home, true));
  assert.match(fs.readFileSync(file, 'utf8'), /^# Meins\n\nText\.\n\n<!-- agent-deck:brain -->/);
  setAgentsHint(home, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '# Meins\n\nText.\n');
  fs.rmSync(home, { recursive: true, force: true });
});
