import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOutbox, normalizeForMatch } from '../server/outbox.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'deck-outbox-test-'));
}

test('normalizeForMatch strips [Anhänge]/[Attachments] blocks, collapses whitespace, and caps length', () => {
  const txt = `Hallo   Welt\n\nmit   Umlauten 😀\n\n[Anhänge]\n- /tmp/a/shot.png (Bild, 10x10)\n`;
  assert.equal(normalizeForMatch(txt), 'Hallo Welt mit Umlauten 😀');

  const enTxt = `Check file\n\n[Attachments]\n- /tmp/x.txt (Datei, 3 KB)\n`;
  assert.equal(normalizeForMatch(enTxt), 'Check file');
});

test('Outbox lifecycle: queued -> sending -> sent -> delivered via exact match and 60s fallback', async () => {
  const dir = makeTmpDir();
  let now = 100000;
  const events = [];
  const sentCalls = [];
  const ob = createOutbox({
    stateDir: dir,
    nowFn: () => now,
    checkIntervalMs: 0,
    onChange: (sid, entries) => events.push({ sid, entries }),
    sendFn: async (sid, entry) => {
      sentCalls.push({ sid, id: entry.clientMsgId });
      return { immediateDeliver: false };
    }
  });

  try {
    ob.enqueue('s1', {
      clientMsgId: 'c1',
      text: 'Bitte   prüfe   app.js\n\n[Anhänge]\n- /tmp/a.png (Bild, 10x10)',
      state: 'queued'
    });
    assert.equal(ob.hasQueued('s1'), true);
    assert.equal(ob.list('s1')[0].state, 'queued');

    // Withdraw fails if sent, succeeds if queued -> test withdraw on a separate queued item
    ob.enqueue('s1', { clientMsgId: 'c_drop', text: 'abbrechen', state: 'queued' });
    const wOk = ob.withdraw('s1', 'c_drop');
    assert.equal(wOk.ok, true);
    assert.equal(ob.list('s1').length, 1);

    // drainOnIdle Blocked by interaction
    const blocked = await ob.drainOnIdle('s1', { hasInteraction: true });
    assert.equal(blocked.blocked, true);
    assert.equal(sentCalls.length, 0);

    // Enqueue a second item to confirm drainOnIdle only drains ONE entry per idle transition
    ob.enqueue('s1', { clientMsgId: 'c2', text: 'Zweite Aufgabe', state: 'queued' });
    const dr1 = await ob.drainOnIdle('s1', { isEnded: false, hasInteraction: false });
    assert.equal(dr1.drained, true);
    assert.equal(dr1.clientMsgId, 'c1');
    assert.equal(sentCalls.length, 1);
    assert.equal(ob.list('s1').find(x => x.clientMsgId === 'c1').state, 'sent');
    assert.equal(ob.list('s1').find(x => x.clientMsgId === 'c2').state, 'queued');

    // Cannot withdraw while state === 'sent'
    assert.equal(ob.withdraw('s1', 'c1'), null);

    // Exact match delivers c1
    now += 1500;
    const delivered1 = ob.onUserItem('s1', { kind: 'user', text: 'Bitte prüfe app.js' });
    assert.equal(delivered1, true);
    assert.equal(ob.list('s1').some(x => x.clientMsgId === 'c1'), false);

    // Drain c2 and verify 60s fallback delivery when text differs slightly
    await ob.drainOnIdle('s1', {});
    now += 5000;
    const delivered2 = ob.onUserItem('s1', { kind: 'user', text: 'Completely rephrased or command output' });
    assert.equal(delivered2, true);
    assert.equal(ob.list('s1').length, 0);
  } finally {
    ob.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Outbox persists across restart, marks orphaned sending as failed, handles 90s timeout & ended session', async () => {
  const dir = makeTmpDir();
  let now = 200000;
  let ob1 = createOutbox({ stateDir: dir, nowFn: () => now, checkIntervalMs: 0 });
  ob1.enqueue('s1', { clientMsgId: 'm_send', text: 'sending orphan', state: 'sending' });
  ob1.enqueue('s1', { clientMsgId: 'm_sent', text: 'awaiting ack', state: 'sent' });
  ob1.enqueue('s1', { clientMsgId: 'm_q', text: 'waiting idle', state: 'queued' });
  ob1.stop();

  // Reload from disk -> orphaned 'sending' becomes 'failed'
  const ob2 = createOutbox({ stateDir: dir, nowFn: () => now, checkIntervalMs: 0, failTimeoutMs: 90000 });
  try {
    const entries = ob2.list('s1');
    assert.equal(entries.find(e => e.clientMsgId === 'm_send').state, 'failed');
    assert.equal(entries.find(e => e.clientMsgId === 'm_sent').state, 'sent');
    assert.equal(entries.find(e => e.clientMsgId === 'm_q').state, 'queued');

    // Timeout after 90s marks m_sent as failed
    now += 91000;
    const touched = ob2.checkTimeouts(now);
    assert.equal(touched, 1);
    assert.equal(ob2.list('s1').find(e => e.clientMsgId === 'm_sent').state, 'failed');

    // Session ended marks remaining queued items failed
    await ob2.drainOnIdle('s1', { isEnded: true });
    assert.equal(ob2.list('s1').find(e => e.clientMsgId === 'm_q').state, 'failed');

    // Withdraw failed entry succeeds
    assert.equal(ob2.withdraw('s1', 'm_q').ok, true);
  } finally {
    ob2.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
