import test from 'node:test';
import assert from 'node:assert/strict';

import { PUBLIC_SESSION_KEYS, publicSession } from '../server/core.mjs';

test('publicSession allowlist preserves all public fields and strips circular/runtime fields', () => {
  const full = {};
  for (const k of PUBLIC_SESSION_KEYS) {
    full[k] = k === 'created' || k === 'updated' || k === 'cols' || k === 'rows' || k === 'liveSince'
      ? 12345
      : k === 'pinned' || k === 'archived' || k === 'imported'
        ? false
        : k === 'baselineIds'
          ? ['b1']
          : k === 'worktree'
            ? { source: '/x', branch: 'deck/1' }
            : `val-${k}`;
  }
  const timer = setTimeout(() => {}, 10000);
  timer.unref?.();
  full.rt = { self: full, timer, cache: new Map() };
  full.rt.circular = full.rt;
  full.clients = new Set([{ ws: true }]);
  full.bridge = { kill() {} };
  full.cmdBridge = { send() {} };
  full.secretRuntime = full;

  const pub = publicSession(full);
  assert.deepEqual(Object.keys(pub).sort(), [...PUBLIC_SESSION_KEYS].sort());
  const roundtrip = JSON.parse(JSON.stringify(pub));
  assert.equal(roundtrip.id, 'val-id');
  assert.equal(roundtrip.rt, undefined);
  assert.equal(roundtrip.clients, undefined);
  assert.equal(roundtrip.bridge, undefined);
  assert.equal(roundtrip.secretRuntime, undefined);
  clearTimeout(timer);
});

test('publicSession omits undefined optional fields', () => {
  const pub = publicSession({ id: '1', agent: 'claude', title: 'Hi', unknownTemp: 42 });
  assert.deepEqual(pub, { id: '1', agent: 'claude', title: 'Hi' });
});
