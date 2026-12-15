import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';

import { rotateTermLog, streamTermLog } from '../server/termlog.mjs';

function makeCollectorRes() {
  const chunks = [];
  const headers = {};
  const res = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    }
  });
  res.setHeader = (k, v) => { headers[k.toLowerCase()] = v; };
  res.getData = () => Buffer.concat(chunks).toString('utf8');
  res.headers = headers;
  return res;
}

test('rotateTermLog leaves small files untouched and rotates oversized files', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agdeck-tlog-'));
  try {
    const log = path.join(dir, 'sess.terminal');
    assert.equal(await rotateTermLog(log, 1024), false);

    await fsp.writeFile(log, 'A'.repeat(500));
    assert.equal(await rotateTermLog(log, 1024), false);
    assert.equal(fs.existsSync(log + '.1'), false);

    await fsp.writeFile(log, 'B'.repeat(1500));
    assert.equal(await rotateTermLog(log, 1024), true);
    assert.equal(fs.readFileSync(log + '.1', 'utf8'), 'B'.repeat(1500));
    assert.equal(fs.statSync(log).size, 0);

    await fsp.appendFile(log, 'C'.repeat(200));
    const res = makeCollectorRes();
    const ok = await streamTermLog(log, res);
    assert.equal(ok, true);
    assert.equal(res.getData(), 'B'.repeat(1500) + 'C'.repeat(200));

    // Second rotation overwrites .1
    await fsp.writeFile(log, 'D'.repeat(1600));
    assert.equal(await rotateTermLog(log, 1024), true);
    assert.equal(fs.readFileSync(log + '.1', 'utf8'), 'D'.repeat(1600));
    assert.equal(fs.statSync(log).size, 0);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('streamTermLog handles missing and empty-only logs', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agdeck-tlog-empty-'));
  try {
    const log = path.join(dir, 'none.terminal');
    assert.equal(await streamTermLog(log, makeCollectorRes()), false);

    await fsp.writeFile(log, '');
    const res = makeCollectorRes();
    assert.equal(await streamTermLog(log, res), true);
    assert.equal(res.getData(), '');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
