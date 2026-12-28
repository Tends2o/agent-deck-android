import assert from 'node:assert/strict';
import test from 'node:test';
import { TmuxLink, isGone } from '../server/tmux-link.mjs';

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));

/** Nachgebaute Steuerleitung: merkt sich Befehle, kann abreißen, ohne den letzten Befehl zu sehen. */
function fakeWorld({ openFails = false } = {}) {
  const w = { seen: [], fallback: [], controls: [], openFails, silent: false };
  w.link = new TmuxLink({
    bin: 'tmux',
    retryMs: 30,
    fallback: async args => {
      w.fallback.push(args.join(' '));
      if (args[0] === 'boom') throw new Error('nein');
      return 'prozess\n';
    },
    createControl: opts => {
      const waiting = [];
      const c = {
        alive: false,
        open: async () => {
          await tick(3);
          if (w.openFails) throw new Error('no sessions');
          c.alive = true;
        },
        run: cmd =>
          new Promise((resolve, reject) => {
            if (!c.alive) {
              reject(new Error('closed'));
              return;
            }
            if (w.silent) {
              waiting.push(reject);
              return;
            }
            w.seen.push(cmd);
            if (cmd.startsWith('has-session')) reject(Object.assign(new Error("can't find session: x"), { tmux: true }));
            else resolve(['antwort']);
          }),
        close: () => {
          c.alive = false;
        },
        drop: () => {
          c.alive = false;
          for (const r of waiting.splice(0)) r(new Error('tmux control connection ended'));
          opts.onExit();
        }
      };
      w.controls.push(c);
      return c;
    }
  });
  return w;
}

test('Abfragen laufen über eine einzige Leitung, auch gleichzeitig', async () => {
  const w = fakeWorld();
  const out = await Promise.all([1, 2, 3].map(i => w.link.exec(['capture-pane', '-p', '-t', 'deck-' + i + ':0.0'])));
  assert.deepEqual(out, ['antwort\n', 'antwort\n', 'antwort\n']);
  assert.equal(w.controls.length, 1);
  assert.equal(w.fallback.length, 0);
});

test('Fehler von tmux bleiben Fehler, Störungen weichen auf einen Prozess aus', async () => {
  const w = fakeWorld();
  await assert.rejects(w.link.exec(['has-session', '-t', '=x']), err => isGone(err));
  assert.equal(w.fallback.length, 0);
  const off = fakeWorld({ openFails: true });
  assert.equal(await off.link.exec(['capture-pane', '-p']), 'prozess\n');
  assert.equal(await off.link.exec(['capture-pane', '-p']), 'prozess\n');
  assert.equal(off.controls.length, 1, 'Nach einem Fehlschlag wird kurz nicht neu versucht');
  assert.equal(isGone(new Error('Command failed: timeout')), false);
  assert.equal(isGone(Object.assign(new Error('x'), { stderr: 'no server running on /tmp/a' })), true);
});

test('new-session und kill-session laufen nie über die Leitung', async () => {
  const w = fakeWorld();
  await w.link.exec(['new-session', '-d']);
  await w.link.exec(['kill-session', '-t', '=x']);
  assert.deepEqual(w.fallback, ['new-session -d', 'kill-session -t =x']);
  assert.equal(w.controls.length, 0);
});

test('Tasten kommen auch über einen Abriss hinweg genau einmal und in Reihenfolge an', async () => {
  const w = fakeWorld();
  w.link.cast(['send-keys', 'a']);
  w.link.cast(['send-keys', 'b']);
  await tick(15);
  w.silent = true; // tmux liest nicht mehr, die Leitung stirbt gleich
  w.link.cast(['send-keys', 'c']);
  w.link.cast(['send-keys', 'd']);
  await tick();
  w.silent = false;
  w.controls[0].alive = false; // Prozess ist weg, das Ende aber noch nicht gemeldet
  w.link.cast(['send-keys', 'e']);
  await tick(10);
  w.controls[0].drop();
  await tick(20);
  assert.deepEqual(w.seen, ['send-keys a', 'send-keys b', 'send-keys c', 'send-keys d', 'send-keys e']);
  assert.equal(w.controls.length, 2);
});

test('Ohne Leitung gehen Tasten einzeln, aber geordnet hinaus', async () => {
  const w = fakeWorld({ openFails: true });
  for (const k of ['a', 'b', 'c']) w.link.cast(['send-keys', k]);
  await tick(20);
  assert.deepEqual(w.fallback, ['send-keys a', 'send-keys b', 'send-keys c']);
});
