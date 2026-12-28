import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyPresets, copyWorktreeIncludes, gitChanges, projectPresets } from '../server/project-kit.mjs';
import { claudeAdapter } from '../server/adapters/claude.mjs';

function repo(t, { commit = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pk-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  if (commit) {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'eins\n');
    git('add', '.');
    git('commit', '-qm', 'x');
  }
  return { dir, git };
}

test('Änderungen zeigen neue Dateien, ohne den Index des Nutzers anzufassen', async t => {
  const { dir, git } = repo(t);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'zwei\n');
  fs.writeFileSync(path.join(dir, 'neu.txt'), 'neu\n');
  const before = git('status', '--porcelain');
  const r = await gitChanges(path.join(dir, 'sub'));
  assert.match(r.diff, /\+\+\+ b\/neu\.txt/);
  assert.match(r.diff, /\+neu/);
  assert.match(r.diff, /-eins\n\+zwei/);
  assert.equal(git('status', '--porcelain'), before);
  assert.equal(git('diff', '--cached').length, 0);
});

test('Änderungen: vor dem ersten Commit und ohne Repository', async t => {
  const { dir } = repo(t, { commit: false });
  fs.writeFileSync(path.join(dir, 'neu.txt'), 'neu\n');
  assert.match((await gitChanges(dir)).diff, /\+neu/);
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-'));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  assert.equal((await gitChanges(plain)).repo, false);
});

test('Arbeitsordner: nimmt nur ignorierte, ausdrücklich gewünschte Dateien mit', async t => {
  const { dir } = repo(t);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\ngeheim\n');
  fs.writeFileSync(path.join(dir, '.worktreeinclude'), '.env\nb.txt\n');
  for (const f of ['.env', 'geheim', 'b.txt']) fs.writeFileSync(path.join(dir, f), f);
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-'));
  t.after(() => fs.rmSync(dest, { recursive: true, force: true }));
  assert.equal(await copyWorktreeIncludes(dir, dest), 1);
  assert.deepEqual(fs.readdirSync(dest), ['.env']);
});

test('Projekt einrichten: nur Gewünschtes, nie überschreiben, keine Verknüpfungen', async t => {
  const { dir } = repo(t);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude/settings.json'), JSON.stringify({ model: 'x', hooks: { Stop: [{ hooks: [] }] } }));
  assert.deepEqual(
    (await projectPresets(dir)).map(p => p.id),
    ['claude-md', 'tests-pass', 'design-review']
  );
  assert.deepEqual(await applyPresets(dir, ['claude-md', 'tests-pass']), ['CLAUDE.md', '.claude/hooks/tests-pass.sh']);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
  assert.equal(cfg.model, 'x');
  assert.equal(cfg.hooks.Stop.length, 2);
  execFileSync('bash', ['-n', path.join(dir, '.claude/hooks/tests-pass.sh')]);
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'meins');
  assert.deepEqual(await applyPresets(dir, ['claude-md', 'tests-pass']), []);
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'meins');
  const { dir: other } = repo(t);
  fs.symlinkSync(os.tmpdir(), path.join(other, '.claude'));
  await assert.rejects(applyPresets(other, ['design-review']), /Verknüpfung/);
});

test('Verlauf: Ziel, Vorgabe und Gründlichkeit', () => {
  const p = claudeAdapter.createParser({ cwd: '/p' });
  const meta = (...recs) =>
    Object.assign(
      {},
      ...recs
        .flatMap(r => p.push(r, { offset: 1, length: 1 }))
        .filter(o => o.op === 'meta')
        .map(o => o.patch)
    );
  const goal = (met, sentinel) => ({
    type: 'attachment',
    uuid: 'u',
    timestamp: '2026-12-26T10:00:00Z',
    attachment: { type: 'goal_status', met, sentinel, condition: 'Tests laufen' }
  });
  assert.equal(meta(goal(false, true)).goal.condition, 'Tests laufen');
  assert.equal(meta(goal(true, true)).goal, null);
  assert.ok(p.push(goal(true, false), { offset: 5 }).some(o => o.item?.meta.subtype === 'goal_met'));
  const write = {
    type: 'assistant',
    uuid: 'a',
    effort: 'high',
    message: {
      id: 'm',
      model: 'x',
      content: [{ type: 'tool_use', id: 't', name: 'Write', input: { file_path: '/p/specs/timer.md', content: '#' } }]
    }
  };
  const m = meta(write);
  assert.equal(m.spec.name, 'specs/timer.md');
  assert.equal(m.effort, 'high');
  assert.equal(meta({ type: 'user', uuid: 'n', message: { role: 'user', content: 'weiter' } }).spec, null);
});
