import assert from 'node:assert/strict';
import test from 'node:test';
import { nextDaily, newTask, runDue } from '../server/schedule.mjs';

test('Tägliche Aufgabe behält ihre Uhrzeit, auch wenn sie einmal zu spät lief', async () => {
  const due = new Date(2026, 2, 10, 7, 30).getTime();
  const task = newTask({ id: 't', session: 's', text: 'Guten Morgen', due, daily: true });
  const late = new Date(2026, 2, 10, 11, 5).getTime();
  await runDue([task], { now: late, deliver: async () => {} });
  assert.equal(task.due, new Date(2026, 2, 11, 7, 30).getTime());
  assert.equal(task.state, 'geplant');
});

test('Uhrzeit bleibt über die Zeitumstellung gleich', () => {
  const at = nextDaily(7, 30, new Date(2026, 2, 28, 12, 0).getTime());
  assert.deepEqual([new Date(at).getDate(), new Date(at).getHours(), new Date(at).getMinutes()], [29, 7, 30]);
});

test('Ein Fehler beendet eine tägliche Aufgabe nicht, eine einmalige schon', async () => {
  const past = Date.now() - 1000;
  const daily = newTask({ id: 'a', session: 's', text: 'x', due: past, daily: true });
  const once = newTask({ id: 'b', session: 's', text: 'x', due: past });
  const old = { id: 'c', session: 's', text: 'x', due: past, daily: true, state: 'geplant' }; // aus älterer Version
  assert.equal(
    await runDue([daily, once, old], {
      deliver: async () => {
        throw new Error('Sitzung beendet');
      }
    }),
    true
  );
  assert.deepEqual([daily.state, daily.error, daily.due > Date.now()], ['geplant', 'Sitzung beendet', true]);
  assert.equal(once.state, 'fehlgeschlagen');
  assert.equal(old.state, 'geplant');
  assert.equal(await runDue([daily, once, old], { deliver: async () => assert.fail('nicht fällig') }), false);
});
