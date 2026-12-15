import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DECK_ROOT = path.resolve(HERE, '..');
const CORE_URL = pathToFileURL(path.join(DECK_ROOT, 'server/core.mjs')).href;

function inspectCoreWithEnv(socketEnv) {
  const env = { ...process.env };
  if (socketEnv === undefined) delete env.DECK_TMUX_SOCKET;
  else env.DECK_TMUX_SOCKET = socketEnv;

  const code = `
    import { TMUX_SOCKET, tmuxSocketArgs } from ${JSON.stringify(CORE_URL)};
    console.log(JSON.stringify({
      TMUX_SOCKET,
      withCfg: tmuxSocketArgs({}),
      noCfg: tmuxSocketArgs({}, { withConfig: false }),
      def: tmuxSocketArgs({ socket: 'default' })
    }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
  return JSON.parse(out.trim());
}

test('TMUX_SOCKET defaults to agentendeck when DECK_TMUX_SOCKET is unset', () => {
  const res = inspectCoreWithEnv(undefined);
  assert.equal(res.TMUX_SOCKET, 'agentendeck');
  assert.equal(res.withCfg[0], '-L');
  assert.equal(res.withCfg[1], 'agentendeck');
  assert.equal(res.withCfg[2], '-f');
  assert.deepEqual(res.noCfg, ['-L', 'agentendeck']);
  assert.deepEqual(res.def, []);
});

test('TMUX_SOCKET and tmuxSocketArgs respect DECK_TMUX_SOCKET', () => {
  const res = inspectCoreWithEnv('agentendeck-dev-test');
  assert.equal(res.TMUX_SOCKET, 'agentendeck-dev-test');
  assert.equal(res.withCfg[0], '-L');
  assert.equal(res.withCfg[1], 'agentendeck-dev-test');
  assert.equal(res.withCfg[2], '-f');
  assert.deepEqual(res.noCfg, ['-L', 'agentendeck-dev-test']);
  assert.deepEqual(res.def, []);
});

test('server.mjs contains no hardcoded agentendeck socket literal', () => {
  const src = fs.readFileSync(path.join(DECK_ROOT, 'server/server.mjs'), 'utf8');
  assert.equal(src.includes("'agentendeck'"), false, 'server.mjs should use TMUX_SOCKET instead of literal agentendeck');
  assert.equal(src.includes('"agentendeck"'), false, 'server.mjs should use TMUX_SOCKET instead of literal agentendeck');
});
