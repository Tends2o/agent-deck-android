import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  answerFromQuickAction,
  createLink,
  decisionFromAnswer,
  interactionFromAsk,
  linkSocketPath,
  quickActions,
  trackLinkState,
  usageView
} from '../server/link.mjs';
import { commandView, guardSettings } from '../server/claude.mjs';
import { computeSessionState, stepSessionTransition } from '../server/activity.mjs';
import { agentArgs } from '../server/core.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(5);
  }
  throw new Error('Zeit abgelaufen: ' + fn);
}

// Verhält sich wie das Plugin in Claude Code: hält /link offen, beantwortet Aufträge, stellt Fragen über /ask.
function fakeClaude(socketPath, deck, ops = {}) {
  const post = (p, body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ socketPath, path: p, method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
        let text = '';
        res.on('data', d => {
          text += d;
        });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  const me = {
    closed: false,
    got: [],
    ev: (type, data, sid = 'sid-1') => post('/ev', { deck, sid, type, data }),
    ask: ask => post('/ask', { deck, sid: 'sid-1', ask }).then(r => JSON.parse(r.text || 'null')),
    connect: () =>
      new Promise((resolve, reject) => {
        const req = http.request({ socketPath, path: '/link?deck=' + deck }, res => {
          me.res = res;
          let buf = '';
          res.on('data', d => {
            buf += d;
            for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
              const line = buf.slice(0, i).trim();
              if (!line) continue;
              const m = JSON.parse(line);
              me.got.push(m);
              if (!(m.op in ops)) continue;
              const v = ops[m.op];
              post('/ev', {
                deck,
                sid: 'sid-1',
                type: 'reply',
                data:
                  v instanceof Error
                    ? { id: m.id, ok: false, error: v.message }
                    : { id: m.id, ok: true, value: typeof v === 'function' ? v(m) : v }
              });
            }
          });
          res.on('close', () => {
            me.closed = true;
          });
          resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
      }),
    hangUp: () => me.res.destroy()
  };
  return me;
}

async function setup(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
  const events = [],
    asks = [],
    gone = [];
  const link = createLink({
    socketPath: path.join(dir, 'l.sock'),
    known: id => id.startsWith('s'),
    onEvent: (id, e) => events.push({ id, ...e }),
    onAsk: (id, a) => asks.push(a),
    onAskGone: (id, askId) => gone.push(askId),
    ...opts
  });
  assert.equal(await link.listen(), true);
  t.after(() => {
    link.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { link, events, asks, gone, sock: link.socketPath };
}

const BASH = {
  prompt_id: 'p1',
  tool_name: 'Bash',
  tool_input: { command: 'touch a.txt', description: 'x' },
  permission_mode: 'default',
  permission_suggestions: [
    { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'touch *' }] },
    { type: 'setMode', mode: 'acceptEdits', destination: 'session' }
  ]
};
const QUESTIONS = {
  prompt_id: 'p2',
  tool_name: 'AskUserQuestion',
  tool_input: {
    questions: [
      {
        question: 'Which colour?',
        header: 'Colour',
        multiSelect: true,
        options: [
          { label: 'Red', description: 'warm' },
          { label: 'Blue', description: 'cool' }
        ]
      },
      {
        question: 'Which name?',
        header: 'Name',
        multiSelect: false,
        options: [
          { label: 'A', description: '' },
          { label: 'B', description: '' }
        ]
      }
    ]
  }
};

test('Leitung: Aufträge, Fehler, Zeitlimit, unbekannte Sitzung, neuere Leitung löst die ältere ab', async t => {
  const { link, events, sock } = await setup(t);
  const c = fakeClaude(sock, 's1', { info: { state: { status: 'idle' } }, fill: new Error('dialog') });
  assert.equal(await c.connect(), 200);
  await until(() => link.has('s1') && events.some(e => e.type === 'linked'));
  assert.deepEqual(await link.rpc('s1', 'info'), { state: { status: 'idle' } });
  await assert.rejects(link.rpc('s1', 'fill', { text: 'x' }), /dialog/);
  await assert.rejects(link.rpc('s1', 'usage', {}, 60), /antwortet nicht/);
  assert.equal(await fakeClaude(sock, 'fremd').connect(), 404);
  const c2 = fakeClaude(sock, 's1', { info: 2 });
  await c2.connect();
  await until(() => c.closed);
  assert.equal(await link.rpc('s1', 'info'), 2);
  const waiting = link.rpc('s1', 'agents', {}, 5000);
  c2.hangUp();
  await assert.rejects(waiting, /unterbrochen/);
  await assert.rejects(link.rpc('s1', 'info'), /Keine Verbindung/);
  assert.equal(link.has('s1'), true, 'eine kurze Lücke zählt nicht als Ende');
});

test('Rückfrage: Antwort geht nur an die wartende Anfrage; Freigeben sagt nichts zu', async t => {
  const { link, asks, gone, sock } = await setup(t);
  const c = fakeClaude(sock, 's1');
  const p = c.ask(BASH);
  await until(() => asks.length === 1);
  assert.equal(link.answer('s1', 'falsch', { behavior: 'allow' }), false);
  assert.equal(link.answer('s1', asks[0].askId, { behavior: 'allow' }), true);
  assert.deepEqual(await p, { decision: { behavior: 'allow' } });
  assert.equal(link.answer('s1', asks[0].askId, { behavior: 'allow' }), false, 'zweimal antworten geht nicht');

  const q = c.ask({ ...BASH, prompt_id: 'p9' });
  await until(() => asks.length === 2);
  assert.equal(link.release('s1'), true);
  assert.equal(await q, null);

  // Zwei Unteragenten fragen gleichzeitig: beide warten, der Reihe nach.
  const one = c.ask({ ...BASH, prompt_id: 'a' }),
    two = c.ask({ ...BASH, prompt_id: 'b' });
  await until(() => link.asks('s1').length === 2);
  link.answer('s1', link.asks('s1')[1].askId, { behavior: 'deny', message: 'n' });
  link.answer('s1', link.asks('s1')[0].askId, { behavior: 'allow' });
  assert.deepEqual([(await one).decision.behavior, (await two).decision.behavior].sort(), ['allow', 'deny']);
  assert.equal(gone.length, 0);
});

test('Rückfrage: bricht Claude ab, verschwindet sie', async t => {
  const { link, asks, gone, sock } = await setup(t);
  const req = http.request({ socketPath: sock, path: '/ask', method: 'POST' });
  req.on('error', () => {});
  req.end(JSON.stringify({ deck: 's1', ask: BASH }));
  await until(() => asks.length === 1);
  req.destroy();
  await until(() => gone.length === 1);
  assert.equal(link.asks('s1').length, 0);
});

test('Antworten werden so übersetzt, wie Claude Code sie erwartet', () => {
  assert.deepEqual(
    decisionFromAnswer(QUESTIONS, { allow: true, answers: { 'Which colour?': ['Red', 'Blue'], 'Which name?': ' eigener ' } })
      .decision,
    {
      behavior: 'allow',
      updatedInput: {
        questions: QUESTIONS.tool_input.questions,
        answers: { 'Which colour?': 'Red, Blue', 'Which name?': 'eigener' }
      }
    }
  );
  assert.ok(decisionFromAnswer(QUESTIONS, { allow: true, answers: { 'Which colour?': 'Red' } }).error);
  assert.ok(decisionFromAnswer(QUESTIONS, {}).error);
  assert.match(decisionFromAnswer(QUESTIONS, { allow: false }).decision.message, /skipped/);

  assert.deepEqual(decisionFromAnswer(BASH, { allow: true }).decision, { behavior: 'allow', updatedInput: BASH.tool_input });
  assert.deepEqual(decisionFromAnswer(BASH, { allow: true, suggestion: 0 }).decision.updatedPermissions, [
    BASH.permission_suggestions[0]
  ]);
  assert.ok(decisionFromAnswer(BASH, { allow: true, suggestion: 7 }).error);
  assert.equal(decisionFromAnswer(BASH, { allow: false, note: ' lieber nicht ' }).decision.message, 'lieber nicht');

  const PLAN = { tool_name: 'ExitPlanMode', tool_input: { plan: '# P', planFilePath: '/x.md' } };
  assert.deepEqual(decisionFromAnswer(PLAN, { allow: true, mode: 'acceptEdits' }).decision, {
    behavior: 'allow',
    updatedInput: PLAN.tool_input,
    updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]
  });
  assert.equal(decisionFromAnswer(PLAN, { allow: true, mode: 'root' }).decision.updatedPermissions[0].mode, 'default');
  assert.equal(decisionFromAnswer(PLAN, { allow: false, note: 'Schritt 2 anders' }).decision.message, 'Schritt 2 anders');
});

test('Karten: Fragen, Plan, Freigabe; auf der Benachrichtigung nur, was man ganz sieht', () => {
  const a = ask => interactionFromAsk({ askId: 'x', ask, since: 1 });
  assert.equal(a(QUESTIONS).kind, 'question');
  assert.deepEqual(quickActions(a(QUESTIONS)), [], 'mehrere Fragen gehören in die App');
  const single = a({ ...QUESTIONS, tool_input: { questions: [QUESTIONS.tool_input.questions[1]] } });
  assert.deepEqual(
    quickActions(single).map(x => x.label),
    ['A', 'B']
  );
  assert.deepEqual(answerFromQuickAction(single, 'o1'), { sig: 'ask:x', allow: true, answers: { 'Which name?': 'B' } });
  assert.equal(answerFromQuickAction(single, 'allow'), null);
  const twice = {
    ...QUESTIONS,
    tool_input: { questions: [QUESTIONS.tool_input.questions[1], QUESTIONS.tool_input.questions[1]] }
  };
  assert.equal(a(twice), null, 'gleichlautende Fragen lassen sich nicht zuordnen');

  const run = command => quickActions(a({ ...BASH, tool_input: { command } })).length;
  assert.equal(run('npm test'), 2);
  for (const c of ['a; b', 'a && b', 'a | b', 'echo $(x)', 'echo `x`', 'a > b', 'a\nb', 'x'.repeat(121)])
    assert.equal(run(c), 0, c);
  assert.deepEqual(
    a(BASH).suggestions.map(s => s.kind),
    ['rule', 'edits']
  );
  const big = a({ tool_name: 'Write', tool_input: { file_path: '/a', content: 'x'.repeat(50000) } });
  assert.equal(big.cut, true);
  assert.equal(big.input.content.length, 20480);
});

test('Zustand: exakt aus der Leitung, Menüs sind keine Frage, fertige Arbeit wird gemeldet', () => {
  let l = trackLinkState(null, { status: 'busy' }, 1000);
  l = trackLinkState(l, { status: 'waiting', waitingFor: 'permission prompt' }, 5000);
  assert.equal(l.busyAt, 1000);
  l = trackLinkState(l, { status: 'busy' }, 6000);
  assert.equal(l.busyAt, 1000, 'eine Rückfrage unterbricht die Arbeit nicht');
  assert.equal(trackLinkState(null, { status: 'waiting', waitingFor: 'dialog open' }).status, 'idle');

  const s = {
    id: 'x',
    state: 'running',
    created: 0,
    lastRealSubmitAt: 900,
    rt: { link: trackLinkState(null, { status: 'busy' }, 1000) }
  };
  assert.equal(computeSessionState(s, { input: true }, 1100).state, 'working', 'der Bildschirm zählt dann nicht');
  let step = stepSessionTransition(null, s, {}, { now: 1100 });
  s.rt.link = trackLinkState(s.rt.link, { status: 'idle' }, 9000);
  step = stepSessionTransition(step.track, s, {}, { now: 9001 });
  assert.equal(step.notifyKind, 'done');
  s.state = 'ended';
  assert.equal(computeSessionState(s, null, 9500).state, 'ended');
});

test('Verbrauch misst an der Grenze, ab der Claude zusammenfasst', () => {
  const v = usageView({
    context: {
      tokens: 50000,
      window: 1000000,
      percent: 5,
      breakdown: {
        autoCompactThreshold: 367000,
        rawMaxTokens: 1000000,
        categories: [
          { id: 'a', name: 'A', tokens: 5, kind: 'used' },
          { id: 'b', name: 'B', tokens: 9, kind: 'used' },
          { id: 'c', name: 'C', tokens: 99, kind: 'deferred', isDeferred: true }
        ]
      }
    },
    rateLimits: [{ kind: 'five_hour', percentUsed: 12, resetsAt: '2026-12-26T20:00:00Z' }],
    promptCache: { isWarm: true, expiresAt: 5, ttl: '1h' }
  });
  assert.equal(v.limit, 367000);
  assert.deepEqual(
    v.top.map(x => x.id),
    ['b', 'a']
  );
  assert.deepEqual(v.cache, { warm: true, expiresAt: 5 });
  assert.equal(v.limits[0].percentUsed, 12);
  assert.equal(usageView(null), null);
});

test('Start: Modi, Plugin, Netz', () => {
  const flag = (mode, agent = 'claude') => agentArgs(agent, { mode, sessionId: 'abc' }).join(' ');
  assert.match(flag('guarded'), /--permission-mode auto/);
  assert.match(flag('local'), /--dangerously-skip-permissions/);
  assert.match(flag('auto'), /--dangerously-skip-permissions/);
  assert.match(flag('guarded', 'codex'), /-a on-request/);
  assert.doesNotMatch(flag('guarded', 'grok'), /always-approve/);
  assert.match(
    agentArgs('claude', { mode: 'local', pluginDir: '/p', settingsFile: '/g' }).join(' '),
    /--plugin-dir \/p --settings \/g/
  );
  const deny = guardSettings('/home/x/.agent-deck', '/home/x').permissions.deny;
  assert.ok(deny.includes('Read(~/.agent-deck/secrets.json)'));
  assert.ok(guardSettings('/woanders', '/home/x').permissions.deny.includes('Read(//woanders/secrets.json)'));
  assert.ok(Buffer.byteLength(linkSocketPath('/x'.repeat(80))) <= 107);
  assert.deepEqual(commandView([{ name: 'login', description: 'a\n b' }, { name: '__x' }]), [
    { name: 'login', description: 'a b', source: '', hidden: true }
  ]);
});
