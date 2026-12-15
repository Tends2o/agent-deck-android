import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createPerf, normalizeRoute } from '../server/perf.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DECK_ROOT = path.resolve(HERE, '..');

test('normalizeRoute collapses session UUIDs and preview tickets', () => {
  assert.equal(normalizeRoute('/api/sessions/123e4567-e89b-12d3-a456-426614174000/transcript'), '/api/sessions/:id/transcript');
  assert.equal(normalizeRoute('/api/sessions/abcdef01-2345-6789-abcd-ef0123456789'), '/api/sessions/:id');
  assert.equal(normalizeRoute('/preview/secretTicket123/index.html'), '/preview/:ticket/index.html');
});

test('perf disabled mode returns safe no-ops', () => {
  const perf = createPerf({ enabled: false });
  assert.equal(perf.enabled, false);
  perf.countProc('tmux capture-pane');
  perf.countHttp('GET', '/api/sessions');
  perf.countSnapshot({ soft: true, view: 'chat' });
  perf.countWsOut('output', 100, 'terminal');
  perf.recordTiming('history', 12.3);
  perf.recordClient({ fps: 60, renderMs: 5 });
  assert.deepEqual(perf.snapshot(), { enabled: false });
  perf.reset();
  perf.stop();
});

test('perf enabled mode tracks counters, timings, event loop, and resets cleanly', async () => {
  const perf = createPerf({ enabled: true, logIntervalMs: 0 });
  try {
    perf.countProc('tmux capture-pane');
    perf.countProc('tmux capture-pane');
    perf.countSnapshot({ soft: true, view: 'terminal' });
    perf.countSnapshot({ soft: true, view: 'terminal', skipped: 'throttle' });
    perf.countWsOut('output', 256, 'terminal');
    perf.countHttp('GET', '/api/sessions');
    perf.recordTiming('history', 10);
    perf.recordTiming('history', 30);
    perf.recordClient({ fps: 59, domNodes: 40, renderMs: 4.5, wsPerSec: 3, mutations: 1 });

    await new Promise(r => setTimeout(r, 25));
    const snap = perf.snapshot();
    assert.equal(snap.enabled, true);
    assert.ok(snap.rssBytes > 0);
    assert.ok(snap.cpu.totalMs >= 0);
    assert.equal(Number.isFinite(snap.eventLoopMs.p99), true);
    assert.equal(snap.childProcs['tmux capture-pane'], 2);
    assert.equal(snap.snapshots.soft.total, 1);
    assert.equal(snap.snapshots.skipped.throttle, 1);
    assert.equal(snap.wsOut.output.bytes, 256);
    assert.equal(snap.http['GET /api/sessions'], 1);
    assert.equal(snap.timings.history.count, 2);
    assert.equal(snap.timings.history.avgMs, 20);
    assert.equal(snap.timings.renderChat.lastMs, 4.5);
    assert.equal(snap.clientPerf.fps, 59);

    perf.reset();
    const after = perf.snapshot();
    assert.deepEqual(after.childProcs, {});
    assert.equal(after.snapshots.soft.total, 0);
    assert.deepEqual(after.wsOut, {});
    assert.deepEqual(after.http, {});
    assert.deepEqual(after.timings, {});
    assert.equal(after.clientPerf, null);
  } finally {
    perf.stop();
  }
});

test('usage.py runs sequentially (max_workers=1) and respects DECK_USAGE_SKIP', () => {
  const src = fs.readFileSync(path.join(DECK_ROOT, 'server/usage.py'), 'utf8');
  assert.match(src, /max_workers=1/);
  assert.doesNotMatch(src, /max_workers=4/);

  const out = execFileSync('python3', [path.join(DECK_ROOT, 'server/usage.py')], {
    env: { ...process.env, DECK_USAGE_SKIP: 'antigravity,claude,codex,grok', DECK_USAGE_PAUSE: '0' },
    encoding: 'utf8',
    timeout: 5000
  });
  const parsed = JSON.parse(out);
  assert.equal(typeof parsed.updatedAt, 'number');
  assert.deepEqual(parsed.agents, {});
});
