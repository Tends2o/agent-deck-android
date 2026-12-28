import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

// Kleinstes Fenster, das der Bewegungskern braucht. Die Uhr läuft von Hand.
let now = 0;
const frames = [],
  listeners = {};
globalThis.performance = { now: () => now };
globalThis.requestAnimationFrame = cb => frames.push(cb);
globalThis.addEventListener = (n, f) => {
  (listeners[n] ||= []).push(f);
};
const run = (ms, step = 8) => {
  for (let t = 0; t < ms; t += step) {
    now += step;
    for (const f of frames.splice(0)) f(now);
  }
};
await import(path.resolve(import.meta.dirname, '../app/src/main/assets/motion.js'));
const M = globalThis.DeckMotion;

function surface() {
  const l = {};
  return {
    addEventListener: (n, f) => {
      l[n] = f;
    },
    removeEventListener: n => {
      delete l[n];
    },
    setPointerCapture() {},
    fire: (n, x, y, o = {}) =>
      l['pointer' + n]?.({
        pointerId: 1,
        clientX: x,
        clientY: y,
        timeStamp: now,
        pointerType: 'touch',
        cancelable: true,
        preventDefault() {},
        target: null,
        ...o
      })
  };
}
const swipe = (el, pts, dt = 8) => {
  el.fire('down', ...pts[0]);
  for (const p of pts.slice(1)) {
    now += dt;
    el.fire('move', ...p);
  }
  now += 1;
  el.fire('up', ...pts.at(-1));
};

test('Feder: gleicher Weg bei 60 und 120 Hz, kein Überschwingen, kommt zur Ruhe', () => {
  const at = step => {
    let x = 0,
      v = 0;
    for (let k = Math.round(0.1 / step); k > 0; k--) [x, v] = M.advance(x, v, 100, 22, 1, step);
    return x;
  };
  assert.ok(Math.abs(at(1 / 60) - at(1 / 120)) < 1e-6);
  let rested = 0,
    top = 0;
  const s = M.spring({
    onUpdate: x => {
      top = Math.max(top, x);
    },
    onRest: () => rested++
  });
  s.to(100);
  run(1200);
  assert.equal(s.x, 100);
  assert.equal(rested, 1);
  assert.ok(top <= 100.01);
  assert.equal(M.busy, false, 'danach läuft keine Uhr mehr');
  assert.equal(frames.length, 0);
});

test('Feder: im Lauf greifen und mit Schwung umkehren', () => {
  const s = M.spring({ x: 0 });
  s.to(300);
  run(64);
  const x = s.grab();
  assert.ok(x > 10 && x < 290);
  run(100);
  assert.equal(s.x, x, 'gehalten bleibt gehalten');
  s.to(0, { velocity: 4000 });
  run(24);
  assert.ok(s.x > x, 'Schwung wirkt erst weiter');
  run(1200);
  assert.equal(s.x, 0);
});

test('Wischen: Schwelle ohne Sprung, senkrecht gehört dem Rollen', () => {
  const el = surface(),
    seen = [];
  M.pan(el, { axis: 'x', slop: 10, ratio: 1.4, onMove: m => seen.push(m.dx), onEnd: m => seen.push(m) });
  swipe(el, [
    [200, 100],
    [195, 100],
    [188, 100],
    [170, 101]
  ]);
  assert.deepEqual(seen.slice(0, 2), [-2, -20], 'zählt ab der Schwelle');
  assert.ok(seen.at(-1).vx < -500);
  seen.length = 0;
  swipe(el, [
    [200, 100],
    [201, 120],
    [160, 140],
    [100, 141]
  ]);
  assert.deepEqual(seen, []);
});

test('Wischen: Schwung aus der Zeit der Ereignisse, Ruckler verschlucken nichts', () => {
  const el = surface();
  let end;
  M.pan(el, {
    axis: 'x',
    slop: 5,
    onEnd: m => {
      end = m;
    }
  });
  const t0 = now,
    at = dt => ({ timeStamp: t0 + dt });
  el.fire('down', 300, 0, at(0));
  now += 120; // Hauptfaden steckt fest, dann kommt alles auf einmal
  el.fire('move', 240, 0, {
    ...at(30),
    getCoalescedEvents: () => [
      { clientX: 280, clientY: 0, ...at(10) },
      { clientX: 260, clientY: 0, ...at(20) },
      { clientX: 240, clientY: 0, ...at(30) }
    ]
  });
  el.fire('up', 240, 0, at(32));
  assert.ok(Math.abs(end.vx + 2000) < 60, end.vx + ' px/s');
  // Finger steht vor dem Loslassen: kein Schwung
  swipe(el, [
    [300, 0],
    [280, 0],
    [260, 0]
  ]);
  el.fire('down', 300, 0);
  el.fire('move', 250, 0);
  now += 90;
  el.fire('up', 250, 0);
  assert.equal(end.vx, 0);
});

test('Wischen: ein Finger hat höchstens einen Besitzer, ein zweiter Finger stört nicht', () => {
  const inner = surface(),
    outer = surface(),
    log = [];
  M.pan(inner, { axis: 'x', slop: 5, onStart: () => log.push('innen') });
  M.pan(outer, { axis: 'x', slop: 5, onStart: () => log.push('außen') });
  for (const el of [inner, outer]) el.fire('down', 0, 0);
  for (const el of [inner, outer]) el.fire('move', 30, 0);
  assert.deepEqual(log, ['innen']);
  for (const el of [inner, outer]) el.fire('up', 30, 0);
  outer.fire('down', 0, 0);
  outer.fire('down', 50, 50, { pointerId: 2 });
  outer.fire('move', 30, 0);
  assert.deepEqual(log, ['innen'], 'zwei Finger sind kein Wischen');
});

test('Ruhige Bewegung: sofort am Ziel', async () => {
  M.configure({ calm: true });
  let rest = 0;
  const s = M.spring({ onRest: () => rest++ });
  s.to(50);
  assert.equal(s.x, 50);
  await Promise.resolve();
  assert.equal(rest, 1);
  M.configure({ calm: false });
});
