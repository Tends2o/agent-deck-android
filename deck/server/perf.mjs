import { monitorEventLoopDelay } from 'node:perf_hooks';

export function normalizeRoute(pathname) {
  return String(pathname || '/')
    .replace(/\/sessions\/[a-f0-9-]+(?=\/|$)/g, '/sessions/:id')
    .replace(/\/preview\/[^/]+(?=\/|$)/g, '/preview/:ticket');
}

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function nsToMs(ns) {
  if (!Number.isFinite(ns) || ns < 0) return 0;
  return round2(ns / 1e6);
}

export function createPerf({ enabled = process.env.DECK_PERF === '1', logIntervalMs = 60000 } = {}) {
  if (!enabled) {
    return {
      enabled: false,
      countProc() {},
      countSnapshot() {},
      countWsOut() {},
      countHttp() {},
      recordTiming() {},
      recordClient() {},
      snapshot() { return { enabled: false }; },
      reset() {},
      stop() {}
    };
  }

  const eld = monitorEventLoopDelay({ resolution: 20 });
  eld.enable();

  let windowStart = Date.now();
  let cpuStart = process.cpuUsage();
  let childProcs = Object.create(null);
  let snapshots = {
    soft: { total: 0, byView: Object.create(null) },
    full: { total: 0, byView: Object.create(null) },
    skipped: Object.create(null)
  };
  let wsOut = Object.create(null);
  let http = Object.create(null);
  let timings = Object.create(null);
  let clientPerf = null;

  function countProc(name) {
    if (!name) return;
    childProcs[name] = (childProcs[name] || 0) + 1;
  }

  function countSnapshot({ soft = false, view = 'terminal', skipped = null } = {}) {
    if (skipped) {
      snapshots.skipped[skipped] = (snapshots.skipped[skipped] || 0) + 1;
      return;
    }
    const bucket = soft ? snapshots.soft : snapshots.full;
    const v = view || 'terminal';
    bucket.total += 1;
    bucket.byView[v] = (bucket.byView[v] || 0) + 1;
  }

  function countWsOut(type, bytes = 0, view = 'terminal') {
    if (!type) return;
    const v = view || 'terminal';
    let entry = wsOut[type];
    if (!entry) {
      entry = { count: 0, bytes: 0, byView: Object.create(null) };
      wsOut[type] = entry;
    }
    const b = Number(bytes) || 0;
    entry.count += 1;
    entry.bytes += b;
    let ve = entry.byView[v];
    if (!ve) {
      ve = { count: 0, bytes: 0 };
      entry.byView[v] = ve;
    }
    ve.count += 1;
    ve.bytes += b;
  }

  function countHttp(method, routeKey) {
    const key = `${method || 'GET'} ${routeKey || '/'}`;
    http[key] = (http[key] || 0) + 1;
  }

  function recordTiming(label, ms) {
    if (!label || !Number.isFinite(ms)) return;
    let t = timings[label];
    if (!t) {
      t = { count: 0, sumMs: 0, maxMs: 0, lastMs: 0, samples: [], idx: 0 };
      timings[label] = t;
    }
    t.count += 1;
    t.sumMs += ms;
    if (ms > t.maxMs) t.maxMs = ms;
    t.lastMs = ms;
    if (t.samples.length < 100) {
      t.samples.push(ms);
    } else {
      t.samples[t.idx] = ms;
      t.idx = (t.idx + 1) % 100;
    }
  }

  function recordClient(payload) {
    if (!payload || typeof payload !== 'object') return;
    const renderMs = Number(payload.renderMs);
    clientPerf = {
      fps: Number.isFinite(Number(payload.fps)) ? Number(payload.fps) : 0,
      domNodes: Number.isFinite(Number(payload.domNodes)) ? Number(payload.domNodes) : 0,
      renderMs: Number.isFinite(renderMs) ? round2(renderMs) : 0,
      wsPerSec: Number.isFinite(Number(payload.wsPerSec)) ? Number(payload.wsPerSec) : 0,
      mutations: Number.isFinite(Number(payload.mutations)) ? Number(payload.mutations) : 0,
      updatedAt: Date.now()
    };
    if (Number.isFinite(renderMs) && renderMs >= 0) {
      recordTiming('renderChat', renderMs);
    }
  }

  function summarizeTimings() {
    const out = {};
    for (const [label, t] of Object.entries(timings)) {
      const sorted = [...t.samples].sort((a, b) => a - b);
      const p50 = sorted.length ? sorted[Math.floor((sorted.length - 1) * 0.5)] : 0;
      const p95 = sorted.length ? sorted[Math.floor((sorted.length - 1) * 0.95)] : 0;
      out[label] = {
        count: t.count,
        avgMs: t.count ? round2(t.sumMs / t.count) : 0,
        p50Ms: round2(p50),
        p95Ms: round2(p95),
        maxMs: round2(t.maxMs),
        lastMs: round2(t.lastMs)
      };
    }
    return out;
  }

  function snapshot() {
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage(cpuStart);
    const userMs = round2(cpu.user / 1000);
    const systemMs = round2(cpu.system / 1000);
    return {
      enabled: true,
      windowMs: Math.max(0, Date.now() - windowStart),
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      cpu: {
        userMs,
        systemMs,
        totalMs: round2(userMs + systemMs)
      },
      eventLoopMs: {
        p50: nsToMs(eld.percentile(50)),
        p95: nsToMs(eld.percentile(95)),
        p99: nsToMs(eld.percentile(99)),
        max: nsToMs(eld.max)
      },
      childProcs: { ...childProcs },
      snapshots: {
        soft: { total: snapshots.soft.total, byView: { ...snapshots.soft.byView } },
        full: { total: snapshots.full.total, byView: { ...snapshots.full.byView } },
        skipped: { ...snapshots.skipped }
      },
      wsOut: JSON.parse(JSON.stringify(wsOut)),
      http: { ...http },
      timings: summarizeTimings(),
      clientPerf: clientPerf ? { ...clientPerf } : null
    };
  }

  function reset() {
    windowStart = Date.now();
    cpuStart = process.cpuUsage();
    childProcs = Object.create(null);
    snapshots = {
      soft: { total: 0, byView: Object.create(null) },
      full: { total: 0, byView: Object.create(null) },
      skipped: Object.create(null)
    };
    wsOut = Object.create(null);
    http = Object.create(null);
    timings = Object.create(null);
    clientPerf = null;
    eld.reset();
  }

  let timer = null;
  if (logIntervalMs > 0) {
    timer = setInterval(() => {
      const s = snapshot();
      const totalHttp = Object.values(s.http).reduce((a, b) => a + b, 0);
      const totalProcs = Object.values(s.childProcs).reduce((a, b) => a + b, 0);
      const rssMb = Math.round(s.rssBytes / (1024 * 1024));
      console.log(
        `[perf] win=${Math.round(s.windowMs / 1000)}s rss=${rssMb}MB cpu=${s.cpu.totalMs}ms el_p99=${s.eventLoopMs.p99}ms http=${totalHttp} procs=${totalProcs} snap=${s.snapshots.soft.total}/${s.snapshots.full.total}`
      );
    }, logIntervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    try { eld.disable(); } catch {}
  }

  return {
    enabled: true,
    countProc,
    countSnapshot,
    countWsOut,
    countHttp,
    recordTiming,
    recordClient,
    snapshot,
    reset,
    stop
  };
}
