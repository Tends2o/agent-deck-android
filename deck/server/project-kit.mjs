// Projekthelfer: vollständige Änderungen (auch neue Dateien), Kopien in eigene Arbeitsordner, Einrichtungsvorlagen.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApiError } from './core.mjs';

const MAX_DIFF = 4 * 1024 * 1024;
const MAX_NEW_FILES = 300;

function git(cwd, args, { env, maxBuffer = MAX_DIFF } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer, timeout: 20000, env: env || process.env, encoding: 'utf8' }, (err, out) =>
      err ? reject(err) : resolve(out)
    );
  });
}

/**
 * Status und Diff einschließlich neuer Dateien. Neue Dateien werden nur in einem Wegwerf-Index vorgemerkt;
 * der echte Index des Nutzers bleibt unberührt.
 */
export async function gitChanges(cwd) {
  let top;
  try {
    top = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    return { status: 'Kein Git-Repository.', diff: '', repo: false };
  }
  const status = await git(cwd, ['status', '--short', '--branch']);
  const hasHead = await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD']).then(
    () => true,
    () => false
  );
  const base = hasHead ? 'HEAD' : (await git(cwd, ['hash-object', '-t', 'tree', '/dev/null'])).trim();
  const fresh = (await git(top, ['ls-files', '-o', '--exclude-standard', '-z']).catch(() => '')).split('\0').filter(Boolean);
  const diffArgs = ['diff', '--no-ext-diff', '--no-color', base];
  const tmp = path.join(process.env.TMPDIR || os.tmpdir(), 'deck-idx-' + crypto.randomUUID());
  try {
    let env;
    if (fresh.length && fresh.length <= MAX_NEW_FILES) {
      const real = path.resolve(top, (await git(top, ['rev-parse', '--git-path', 'index'])).trim());
      if (fs.existsSync(real)) fs.copyFileSync(real, tmp);
      env = { ...process.env, GIT_INDEX_FILE: tmp };
      await git(top, ['add', '-N', '--', '.'], { env });
    }
    const diff = await git(top, diffArgs, { env });
    return { status, diff, repo: true, ...(fresh.length > MAX_NEW_FILES ? { newFiles: fresh.length } : {}) };
  } catch (err) {
    const tooBig = err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    const diff = tooBig ? '' : await git(top, diffArgs).catch(() => '');
    return { status, diff, repo: true, newFiles: fresh.length, tooBig };
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(tmp + '.lock', { force: true });
  }
}

/** Ignorierte, aber gewünschte Dateien (.worktreeinclude, z. B. .env) in einen neuen Arbeitsordner mitnehmen. */
export async function copyWorktreeIncludes(top, dest) {
  if (!fs.existsSync(path.join(top, '.worktreeinclude'))) return 0;
  const list = async args => (await git(top, ['ls-files', '-o', '-i', '-z', ...args])).split('\0').filter(Boolean);
  const ignored = new Set(await list(['--exclude-standard']));
  const wanted = (await list(['--exclude-from=.worktreeinclude'])).filter(f => ignored.has(f)).slice(0, 200);
  let copied = 0,
    bytes = 0;
  for (const rel of wanted) {
    const from = path.join(top, rel),
      to = path.join(dest, rel);
    const st = fs.lstatSync(from, { throwIfNoEntry: false });
    if (!st?.isFile() || (bytes += st.size) > 50 * 1024 * 1024) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      copied++;
    } catch {}
  }
  return copied;
}

// --- Projekt einrichten --------------------------------------------------------------------------------

const CLAUDE_MD = name => `# ${name}

One sentence: what this is and for whom.

## Commands
- Run:
- Test one file:
- Build:

## Where things are
-

## Good to know
Things that surprised someone once, each with the reason.
-

## Done means
- The command that proves the change ran, and its output is in the answer.
- For anything visible: looked at in the running app.
`;

const DESIGN_REVIEW = `---
name: design-review
description: Judges the look of a finished screen, page or video from screenshots. Use once when visual work is finished.
tools: Read, Grep, Glob
---

You see a result for the first time, on a phone about 400 px wide. Look at the screenshots you were given before reading any code. Without screenshots, say so and stop.

Judge four things, each in one or two sentences with the place you mean:

- **Design quality**: does it feel like one piece, with a clear order of importance?
- **Originality**: which decision was made for this subject, and what looks like a default?
- **Craft**: spacing, alignment, contrast, type, cut-off text, behaviour with long words.
- **Function**: does a person understand within seconds what this is and what to do?

Motion should be calm and continuous. Flicker, pulsing brightness and hurry are faults.

Then name the three changes with the greatest effect, most important first. If it is already good, say that and name fewer.
`;

const REVIEW_MD = `# What matters in reviews here

Report what would go wrong for a person using this: lost data, wrong results, a crash on a realistic input, something that used to work.

At most three small remarks, and only if they save real trouble later. No remarks on formatting or naming.

Say for each finding how to see it happen.
`;

const TESTS_PASS = command => `#!/usr/bin/env bash
# Stop hook: Claude may finish once TEST passes. After 3 failed tries a person decides.
TEST='${command.replaceAll("'", "'\\''")}'
cd "$CLAUDE_PROJECT_DIR" || exit 0
id=$(sed -n 's/.*"session_id" *: *"\\([A-Za-z0-9-]*\\)".*/\\1/p' | head -1)
mark="\${TMPDIR:?}/tests-pass-\${id:-none}"
now=$( { git rev-parse HEAD; git diff HEAD; git ls-files -o --exclude-standard -z | xargs -0 -r cksum; } 2>/dev/null | cksum)
read -r tries seen < <(cat "$mark" 2>/dev/null; echo) || true
[ "$seen" = "$now" ] && exit 0                       # nothing changed since the last verdict
if out=$(timeout 240 bash -c "$TEST" 2>&1); then echo "0 $now" > "$mark"; exit 0; fi
tries=$(( \${tries:-0} + 1 ))
if [ "$tries" -ge 3 ]; then
  echo "0 $now" > "$mark"
  echo '{"systemMessage":"Tests still fail after 3 tries. Please have a look."}'; exit 0
fi
echo "$tries -" > "$mark"
printf 'Tests fail (try %s of 3):\\n%s\\n' "$tries" "$(tail -n 40 <<<"$out")" >&2
exit 2
`;

const HOOK_COMMAND = 'bash "$CLAUDE_PROJECT_DIR/.claude/hooks/tests-pass.sh"';

function testCommand(cwd) {
  try {
    const script = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).scripts?.test;
    if (script && !/no test specified/.test(script)) return 'npm test --silent';
  } catch {}
  return '';
}

/** Kein Verweis nach draußen: Jeder Teil des Pfads muss ein echter Ordner im Projekt sein. */
function insideProject(cwd, rel) {
  const root = fs.realpathSync(cwd);
  let at = root;
  for (const part of rel.split('/')) {
    at = path.join(at, part);
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw new ApiError(400, `${rel} ist eine Verknüpfung und bleibt unberührt.`);
  }
  return at;
}

function settingsWithHook(cwd) {
  const file = insideProject(cwd, '.claude/settings.json');
  let cfg = {};
  if (fs.existsSync(file)) {
    try {
      cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw new ApiError(409, '.claude/settings.json ist kein gültiges JSON und bleibt unberührt.');
    }
  }
  if (JSON.stringify(cfg.hooks?.Stop || []).includes('tests-pass.sh')) return null;
  cfg.hooks ||= {};
  (cfg.hooks.Stop ||= []).push({ hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 300 }] });
  return { file, text: JSON.stringify(cfg, null, 2) + '\n' };
}

export async function projectPresets(cwd) {
  const has = rel => fs.existsSync(path.join(cwd, rel));
  const test = testCommand(cwd);
  const remote = await git(cwd, ['remote']).then(
    out => out.split('\n').includes('origin'),
    () => false
  );
  return [
    { id: 'claude-md', path: 'CLAUDE.md', content: CLAUDE_MD(path.basename(cwd)), exists: has('CLAUDE.md') },
    ...(test
      ? [
          {
            id: 'tests-pass',
            path: '.claude/hooks/tests-pass.sh',
            content: TESTS_PASS(test),
            exists: has('.claude/hooks/tests-pass.sh')
          }
        ]
      : []),
    {
      id: 'design-review',
      path: '.claude/agents/design-review.md',
      content: DESIGN_REVIEW,
      exists: has('.claude/agents/design-review.md')
    },
    ...(remote ? [{ id: 'review-md', path: 'REVIEW.md', content: REVIEW_MD, exists: has('REVIEW.md') }] : [])
  ];
}

export async function applyPresets(cwd, ids) {
  const wanted = (await projectPresets(cwd)).filter(p => ids.includes(p.id) && !p.exists);
  const done = [];
  for (const p of wanted) {
    const file = insideProject(cwd, p.path);
    const hook = p.id === 'tests-pass' ? settingsWithHook(cwd) : null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(file, p.content, { flag: 'wx', mode: p.path.endsWith('.sh') ? 0o755 : 0o644 });
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    if (hook) {
      fs.writeFileSync(hook.file + '.tmp', hook.text);
      fs.renameSync(hook.file + '.tmp', hook.file);
    }
    done.push(p.path);
  }
  return done;
}
