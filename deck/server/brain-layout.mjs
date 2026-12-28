// Jeder Eintrag bekommt einmal einen Platz im Raster und behält ihn. Nur so entsteht ein Ortsgedächtnis.
const RANK = { session: 0, note: 1, plan: 1, skill: 1, doc: 2, file: 3 };
const KEEP_GONE_MS = 30 * 864e5;

const key = (x, y) => x * 4096 + y;
const radius = n => Math.sqrt((n + 3) / Math.PI) + 0.75;

let spiral = null;
/** Mögliche Mittelpunkte, für einen hohen schmalen Schirm sortiert. */
function centers() {
  if (spiral) return spiral;
  spiral = [];
  for (let x = -70; x <= 70; x++)
    for (let y = -110; y <= 110; y++) spiral.push([x, y, (1.5 * x) ** 2 + (0.75 * y) ** 2, Math.atan2(y, x)]);
  spiral.sort((a, b) => a[2] - b[2] || a[3] - b[3]);
  return spiral;
}

/**
 * nodes: [{id, type, proj, dir, first}] · state: {cells:{id:[x,y,proj,gone?]}, regions:{proj:[x,y]}}
 * Verändert state und liefert, ob etwas dazukam. `pause` gibt der Ereignisschleife zwischendurch Luft.
 */
export async function placeNodes(nodes, state, { now = Date.now(), pause = null } = {}) {
  state.cells ||= {};
  state.regions ||= {};
  const { cells, regions } = state;
  const occ = new Map(),
    count = new Map(),
    dirs = new Map(),
    alive = new Set(nodes.map(n => n.id));
  let changed = false;
  for (const [id, c] of Object.entries(cells)) {
    if (!alive.has(id)) {
      if (!c[3]) {
        c[3] = now;
        changed = true;
      }
      if (now - c[3] > KEEP_GONE_MS) {
        delete cells[id];
        changed = true;
        continue;
      }
    } else if (c[3]) {
      c.length = 3;
      changed = true;
    }
    occ.set(key(c[0], c[1]), c[2]);
    count.set(c[2], (count.get(c[2]) || 0) + 1);
  }
  const addDir = (n, x, y) => {
    const k = n.proj + '\0' + n.dir,
      d = dirs.get(k) || [0, 0, 0];
    d[0] += x;
    d[1] += y;
    d[2]++;
    dirs.set(k, d);
  };
  const fresh = new Map();
  for (const n of nodes) {
    const c = cells[n.id];
    if (c) {
      if (c[2] === n.proj) addDir(n, c[0], c[1]);
      continue;
    }
    if (!fresh.has(n.proj)) fresh.set(n.proj, []);
    fresh.get(n.proj).push(n);
  }
  if (!fresh.size) return changed;

  const size = p => (count.get(p) || 0) + (fresh.get(p)?.length || 0);
  const order = [...fresh.keys()].sort((a, b) => size(b) - size(a) || (a < b ? -1 : 1));
  for (const p of order) {
    if (regions[p]) continue;
    const r = radius(size(p)),
      others = Object.entries(regions).map(([k, c]) => [c[0], c[1], radius(size(k))]);
    const at = centers().find(c => others.every(o => Math.hypot(c[0] - o[0], 0.86 * (c[1] - o[1])) >= r + o[2] + 0.7)) || [
      0,
      120 + Object.keys(regions).length * 8
    ];
    regions[p] = [at[0], at[1]];
  }
  let slice = performance.now();
  for (const p of order) {
    const [ax, ay] = regions[p];
    const list = fresh
      .get(p)
      .sort(
        (a, b) =>
          (RANK[a.type] ?? 4) - (RANK[b.type] ?? 4) ||
          (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0) ||
          a.first - b.first ||
          (a.id < b.id ? -1 : 1)
      );
    for (const n of list) {
      const d = dirs.get(n.proj + '\0' + n.dir);
      let best = null;
      for (let reach = Math.ceil(radius(size(p))) + 3; !best && reach < 400; reach += 6) {
        for (let x = ax - reach; x <= ax + reach; x++) {
          for (let y = ay - reach; y <= ay + reach; y++) {
            if (occ.has(key(x, y))) continue;
            let e = (x - ax) ** 2 + (y - ay) ** 2;
            if (d) e += 0.9 * ((x - d[0] / d[2]) ** 2 + (y - d[1] / d[2]) ** 2);
            if (best && e >= best[0]) continue;
            for (const q of [key(x + 1, y), key(x - 1, y), key(x, y + 1), key(x, y - 1)]) {
              const o = occ.get(q);
              if (o !== undefined && o !== p) e += 60;
            }
            if (!best || e < best[0]) best = [e, x, y];
          }
        }
      }
      if (!best) continue;
      cells[n.id] = [best[1], best[2], p];
      occ.set(key(best[1], best[2]), p);
      addDir(n, best[1], best[2]);
      if (pause && performance.now() - slice > 4) {
        await pause();
        slice = performance.now();
      }
    }
  }
  return true;
}
