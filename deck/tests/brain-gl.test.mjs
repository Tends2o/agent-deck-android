import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const box = {};
vm.runInNewContext(fs.readFileSync(new URL('../app/src/main/assets/brain/brain-gl.js', import.meta.url), 'utf8'), box);
const G = box.DeckBrainGL,
  { depthOf, ageOf, view, project, unproject, matrix, frame, pick, route, tileMesh } = G.pure;
const W = 411,
  H = 890;
const near = (a, b, e = 1e-3, m = '') => assert.ok(Math.abs(a - b) < e, `${m} ${a} ≠ ${b}`);
const cams = [
  { x: 3, y: -4, h: 40, az: 0, pi: 0 },
  { x: 0, y: 5, h: 22, az: G.AZ_TIME, pi: G.PI_TIME },
  { x: -7, y: 1, h: 60, az: -0.5, pi: 0.1 }
];

test('Matrix, Hin- und Rückrechnung stimmen überein', () => {
  for (const cam of cams) {
    const v = view(cam, W, H),
      m = matrix(v);
    for (const p of [
      [0, 0, 0],
      [5, -8, -3],
      [-9, 12, -14]
    ]) {
      const c = [0, 1, 2, 3].map(r => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
      const s = project(v, ...p);
      near(((c[0] / c[3] + 1) / 2) * W, s[0], 0.05, 'x');
      near(((1 - c[1] / c[3]) / 2) * H, s[1], 0.05, 'y');
      near(c[3], s[2], 0.01, 'w');
      assert.ok(Math.abs(c[2] / c[3]) < 1, 'im Tiefenbereich');
      const b = unproject(v, s[0], s[1], p[2]);
      near(b[0], p[0], 0.01);
      near(b[1], p[1], 0.01);
    }
  }
});

test('Beim Kippen bleibt der Blickpunkt, wo er ist, und gleich groß', () => {
  const flat = view({ x: 2, y: 3, h: 30, az: 0, pi: 0 }, W, H),
    turned = view({ x: 2, y: 3, h: 30, az: G.AZ_TIME, pi: G.PI_TIME }, W, H);
  const a = project(flat, 2, 3, flat.tz),
    b = project(turned, 2, 3, turned.tz);
  near(a[0], b[0], 0.01);
  near(a[1], b[1], 0.01);
  near(a[3], b[3], 0.01);
  assert.equal(flat.depth, 0, 'von vorn ist alles im Raster');
});

test('Alter und Tiefe', () => {
  near(depthOf(24 * 3.6e6), -3.18, 0.05);
  near(depthOf(365 * 24 * 3.6e6), -17.6, 0.1);
  assert.equal(Math.abs(depthOf(-5)), 0);
  near(ageOf(depthOf(5e8)), 5e8, 1);
});

test('Rahmen: alles liegt im freien Teil des Schirms', () => {
  const b = [-10, -20, 12, 18],
    c = frame(b, W, H, { top: 80, bottom: 300, margin: 1 }),
    v = view({ ...c, az: 0, pi: 0 }, W, H);
  const a = { az: G.AZ_TIME, pi: G.PI_TIME },
    c2 = frame(b, W, H, { top: 80, bottom: 200, margin: 1, back: -12, ...a }),
    v2 = view({ ...c2, ...a }, W, H);
  const pts = [-10, 12].flatMap(x => [-20, 18].flatMap(y => [0, -12].map(z => project(v2, x, y, z * v2.depth))));
  const lo = Math.min(...pts.map(p => p[0])),
    hi = Math.max(...pts.map(p => p[0])),
    up = Math.min(...pts.map(p => p[1])),
    dn = Math.max(...pts.map(p => p[1]));
  assert.ok(lo > -4 && hi < W + 4 && up > 76 && dn < H - 196, [lo, hi, up, dn].join());
  assert.ok(hi - lo > W * 0.8 || dn - up > (H - 280) * 0.8, 'füllt den Platz auch gekippt');
  for (const [x, y] of [
    [-10, -20],
    [12, 18]
  ]) {
    const s = project(v, x, y, 0);
    assert.ok(s[0] >= 0 && s[0] <= W && s[1] >= 80 && s[1] <= H - 300, s.join());
  }
});

test('Treffen: die nächste, bei Gleichstand die vordere; daneben keine', () => {
  const n = { length: 3, x: [0, 4, 4], y: [0, 0, 0], z: [0, -9, -1] };
  const v = { ...view({ x: 0, y: 0, h: 30, az: 0, pi: 0 }, W, H), depth: 1 },
    p = project(v, 4, 0, -1);
  assert.equal(pick(v, n, p[0] + 5, p[1]), 2);
  assert.equal(pick(v, n, p[0] + 60, p[1] + 90), -1);
});

test('Wege laufen rechtwinklig in den Fugen', () => {
  const r = route([0, 0, -1], [5, 7, -6]);
  for (let i = 1; i < r.length; i++) assert.equal(r[i].filter((c, k) => Math.abs(c - r[i - 1][k]) > 1e-9).length <= 1, true);
  assert.equal(Math.abs(r[2][0] % 1), 0.5);
});

test('Kacheln: gültige Netze', () => {
  for (const h of [false, true]) {
    const m = tileMesh(h),
      n = m.vtx.length / 7;
    assert.ok(Math.max(...m.idx) < n && m.idx.length / 3 < 400);
    for (let i = 0; i < n; i++) near(Math.hypot(m.vtx[i * 7 + 4], m.vtx[i * 7 + 5], m.vtx[i * 7 + 6]), 1, 1e-4, 'Normale');
  }
});
