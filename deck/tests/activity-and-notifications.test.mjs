import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  normalizeScreenForChange,
  readScreen,
  publicSession
} from '../server/core.mjs';
import {
  recordScreenSample,
  stepSessionTransition,
  trackTerminalInput,
  recordSubmit,
  isUiSlashCommand,
  isShellCommandBusy
} from '../server/activity.mjs';

function hashScreen(text) {
  return crypto.createHash('sha1').update(normalizeScreenForChange(text)).digest('hex');
}

function makeHarness(agent = 'antigravity', { created = 1000, imported = false } = {}) {
  const s = {
    id: 'sess-1',
    agent,
    state: 'running',
    created,
    updated: created,
    imported
  };
  let screen = null;
  let track = null;
  const events = [];

  function sample(text, now, { beingViewed = false, paneCommand = '' } = {}) {
    const parsed = readScreen(text);
    const hash = hashScreen(text);
    screen = recordScreenSample(screen, s, { hash, parsed, paneCommand, now });
    const res = stepSessionTransition(track, s, screen, { now, beingViewed });
    track = res.track;
    if (res.notifyKind) {
      events.push({ kind: res.notifyKind, now, state: res.live.state });
    }
    return res.live;
  }

  return { s, sample, events, getScreen: () => screen, getTrack: () => track };
}

const AGY_USAGE_SCREEN = (wMin, hMin) => `
  ~

───────────────────────────────────────────────────────
> Auto mode: edits & safe commands auto-approved (s...
───────────────────────────────────────────────────────
└ Models & Quota

  Account: user@example.com

GEMINI MODELS
  Models within this group: Gemini 4 Neon, Gemini 4 Car

  Weekly Limit Remaining
    [████░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░] 10.37
    Refreshes in 3d 23h ${wMin}m

  Five Hour Limit Remaining
    [███████████████████████████████████████████] 99.48
    Refreshes in 4h ${hMin}m

  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom
  ctrl+home Top · esc Close
                           auto · Gemini 4 Neon · xhigh
`;

const AGY_IDLE_SCREEN = `
  Antigravity CLI 1.5.20
  ~

● Done updating the files.
───────────────────────────────────────────────────────
>
───────────────────────────────────────────────────────
? for shortcuts            auto · Gemini 4 Neon · xhigh
`;

const AGY_WORKING_SCREEN = (sec = 1, spinner = '⡿') => `
● Explored 3 files
○ Running (npm test) (ctrl+o to expand)
${spinner}  Running command... ${sec}s
└ Tip: Press shift+tab to cycle modes
───────────────────────────────────────────────────────
>
───────────────────────────────────────────────────────
esc to cancel              auto · Gemini 4 Neon · xhigh
`;

test('normalizeScreenForChange ignores /usage countdowns, tips, clocks, and recording timers', () => {
  assert.equal(hashScreen(AGY_USAGE_SCREEN(11, 57)), hashScreen(AGY_USAGE_SCREEN(10, 57)));
  assert.equal(hashScreen(AGY_USAGE_SCREEN(10, 57)), hashScreen(AGY_USAGE_SCREEN(9, 56)));

  const usageRolloverA = 'Weekly Limit Remaining\n  Refreshes in 1h 0m\n';
  const usageRolloverB = 'Weekly Limit Remaining\n  Refreshes in 59m\n';
  assert.equal(hashScreen(usageRolloverA), hashScreen(usageRolloverB));

  const recA = '>\n● Recording 00:33  enter or f5 to insert · esc to discard\n';
  const recB = '>\n○ Recording 00:34  enter or f5 to insert · esc to discard\n';
  assert.equal(hashScreen(recA), hashScreen(recB));

  const tipA = 'Hello\n● Tip Run /connect to add an AI provider\n';
  const tipB = 'Hello\n● Tip Press Ctrl+P for commands\n';
  assert.equal(hashScreen(tipA), hashScreen(tipB));

  // Real content changes still produce different hashes
  assert.notEqual(hashScreen('Output line A\n>'), hashScreen('Output line A\nOutput line B\n>'));
});

test('readScreen distinguishes UI overlays, non-work spinners, real work, and approval prompts', () => {
  const usage = readScreen(AGY_USAGE_SCREEN(10, 56));
  assert.equal(usage.busy, false);
  assert.equal(usage.input, false);
  assert.equal(usage.uiOverlay, true);

  const modelPicker = readScreen(`
Switch Model
  Search:
> Gemini 4 Neon (current)
  Gemini 4 Carbon
Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back
  `);
  assert.equal(modelPicker.busy, false);
  assert.equal(modelPicker.input, false);
  assert.equal(modelPicker.uiOverlay, true);

  const claudeUsage = readScreen(`
❯ /usage
──────────────────────────────────────────────────────────────────────
  Settings  Status   Config   Usage   Stats
  Total duration (wall):  1s
  ←/→ to switch · r to retry · Esc to close
  `);
  assert.equal(claudeUsage.busy, false);
  assert.equal(claudeUsage.input, false);
  assert.equal(claudeUsage.uiOverlay, true);

  const signIn = readScreen('Welcome to the Antigravity CLI.\n ⣷  Signing in...\n');
  assert.equal(signIn.busy, false);

  const claudeRefreshing = readScreen('❯ /usage\n⠋ Refreshing usage...\n');
  assert.equal(claudeRefreshing.busy, false);

  const proseWithParens = readScreen('Summary:\nWorking (local mode)\nModels... (1-16 of 32 lines)\n>\n? for shortcuts\n');
  assert.equal(proseWithParens.busy, false);

  const answeredPrompt = readScreen('[agy-termux] Would you like to update now? [Y/n]: y\nAntigravity CLI\n>\n? for shortcuts\n');
  assert.equal(answeredPrompt.input, false);

  const historicalApprovalAboveIdle = readScreen('I answered "Do you want to proceed?" earlier.\n>\n? for shortcuts\n');
  assert.equal(historicalApprovalAboveIdle.input, false);

  const activeWork = readScreen(AGY_WORKING_SCREEN(2));
  assert.equal(activeWork.busy, true);
  assert.equal(activeWork.uiOverlay, false);
  assert.equal(activeWork.input, false);

  const claudeWork = readScreen('✻ Brewing… (12s · ↑ 1.2k tokens · esc to interrupt)\n❯\n');
  assert.equal(claudeWork.busy, true);
  assert.equal(claudeWork.status, 'Brewing… 12s');

  const approvalPrompt = readScreen('Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel · Tab to amend\n');
  assert.equal(approvalPrompt.input, true);
  assert.equal(approvalPrompt.busy, false);

  const shellConfirm = readScreen('Delete file? [y/N]: ');
  assert.equal(shellConfirm.input, true);
});

test('Scenario A: /usage open with app closed produces ZERO working flips and ZERO notifications across minute ticks', () => {
  const h = makeHarness('antigravity', { created: 0 });
  h.sample(AGY_IDLE_SCREEN, 100000, { beingViewed: true });
  trackTerminalInput(h.s, '/usage\r', 101000);
  assert.ok(h.s.lastUiCommandAt === 101000);
  assert.ok(!h.s.lastRealSubmitAt);

  // /usage opens while user views it, then user closes app
  let live = h.sample(AGY_USAGE_SCREEN(11, 57), 101500, { beingViewed: true });
  assert.equal(live.state, 'idle');
  h.s.lastViewedAt = 102000;

  // Simulate 5 minutes of polling & countdown ticks while app is closed
  for (let i = 1; i <= 60; i++) {
    const t = 102000 + i * 5000;
    const wMin = 11 - Math.floor(i / 12);
    const hMin = 57 - Math.floor((i + 2) / 12);
    live = h.sample(AGY_USAGE_SCREEN(wMin, hMin), t, { beingViewed: false });
    assert.equal(live.state, 'idle', `Should stay idle at t=${t}`);
  }
  assert.equal(h.events.length, 0);
});

test('Scenario B: unnormalized single-frame idle screen changes every 30s NEVER trigger working or done notifications', () => {
  const h = makeHarness('antigravity', { created: 0 });
  h.sample(AGY_IDLE_SCREEN, 100000, { beingViewed: false });

  for (let round = 1; round <= 5; round++) {
    const base = 100000 + round * 30000;
    const changed = `Notice #${round}\n>\n? for shortcuts\n`;
    for (let step = 0; step < 6; step++) {
      const live = h.sample(changed, base + step * 1500, { beingViewed: false });
      assert.equal(live.state, 'idle');
    }
  }
  assert.equal(h.events.length, 0);
});

test('Scenario C: real Antigravity turn notifies ONCE when done while app is closed, then stays quiet', () => {
  const h = makeHarness('antigravity', { created: 0 });
  h.sample(AGY_IDLE_SCREEN, 100000, { beingViewed: true });

  // User submits a real prompt and closes the app 500ms later
  trackTerminalInput(h.s, 'Fix the notification bug\r', 101000);
  assert.equal(h.s.lastRealSubmitAt, 101000);
  h.s.lastViewedAt = 101500;

  // Agent works for ~4.5s
  assert.equal(h.sample(AGY_WORKING_SCREEN(1, '⠋'), 102000, { beingViewed: false }).state, 'working');
  assert.equal(h.sample(AGY_WORKING_SCREEN(2, '⠙'), 103500, { beingViewed: false }).state, 'working');
  assert.equal(h.sample(AGY_WORKING_SCREEN(4, '⠹'), 105000, { beingViewed: false }).state, 'working');

  // Agent finishes -> settles for BUSY_SETTLE_MS (2000ms) -> transitions to idle and notifies
  assert.equal(h.sample(AGY_IDLE_SCREEN, 106500, { beingViewed: false }).state, 'working');
  assert.equal(h.events.length, 0);
  assert.equal(h.sample(AGY_IDLE_SCREEN, 108600, { beingViewed: false }).state, 'idle');
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].kind, 'done');

  // Stays quiet afterwards
  for (let i = 1; i <= 10; i++) {
    assert.equal(h.sample(AGY_IDLE_SCREEN, 108600 + i * 5000, { beingViewed: false }).state, 'idle');
  }
  assert.equal(h.events.length, 1);
});

test('Scenario D: multi-step turn with brief pause between tools notifies only ONCE at the end', () => {
  const h = makeHarness('antigravity', { created: 0 });
  h.sample(AGY_IDLE_SCREEN, 100000, { beingViewed: true });
  recordSubmit(h.s, 'Refactor and build', 100500);
  h.s.lastViewedAt = 100800;

  assert.equal(h.sample(AGY_WORKING_SCREEN(1, '⠋'), 101500).state, 'working');
  assert.equal(h.sample(AGY_WORKING_SCREEN(3, '⠙'), 103000).state, 'working');
  // Brief 1.2s non-busy pause between tool calls (< BUSY_SETTLE_MS)
  assert.equal(h.sample(AGY_IDLE_SCREEN, 104500).state, 'working');
  assert.equal(h.events.length, 0);
  // Resumes working
  assert.equal(h.sample(AGY_WORKING_SCREEN(1, '⠹'), 105700).state, 'working');
  assert.equal(h.sample(AGY_WORKING_SCREEN(3, '⠸'), 107200).state, 'working');
  // Truly done
  assert.equal(h.sample(AGY_IDLE_SCREEN, 108700).state, 'working');
  assert.equal(h.sample(AGY_IDLE_SCREEN, 110800).state, 'idle');
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].kind, 'done');
});

test('Scenario E: work that finished while user was looking does NOT notify after closing the app', () => {
  const h = makeHarness('antigravity', { created: 0 });
  h.sample(AGY_IDLE_SCREEN, 100000, { beingViewed: true });
  recordSubmit(h.s, 'Quick question', 100500);

  // User watches the entire turn finish
  h.sample(AGY_WORKING_SCREEN(1, '⠋'), 101000, { beingViewed: true });
  h.sample(AGY_WORKING_SCREEN(3, '⠙'), 102500, { beingViewed: true });
  h.sample(AGY_IDLE_SCREEN, 104000, { beingViewed: true }); // busyEndedAt = 104000, lastViewedAt = 104000

  // User closes app 500ms later (during the 2s settle tail)
  h.s.lastViewedAt = 104500;
  const live = h.sample(AGY_IDLE_SCREEN, 106500, { beingViewed: false });
  assert.equal(live.state, 'idle');
  assert.equal(h.events.length, 0, 'Must not notify for work the user already saw finish');
});

test('Scenario F: startup grace ignores initial login spinners before any user submit', () => {
  const h = makeHarness('antigravity', { created: 100000 });
  h.sample('⠋ Initializing workspace...\n', 101000);
  h.sample('⠙ Initializing workspace...\n', 102500);
  h.sample(AGY_IDLE_SCREEN, 104000);
  h.sample(AGY_IDLE_SCREEN, 106500);
  assert.equal(h.events.length, 0);
});

test('Scenario G: shell terminal ignores quick ls and vim, but notifies on long running commands', () => {
  assert.equal(isShellCommandBusy('shell', 'bash'), false);
  assert.equal(isShellCommandBusy('shell', 'vim'), false);
  assert.equal(isShellCommandBusy('shell', 'ld-linux-aarch64.so.1'), false);
  assert.equal(isShellCommandBusy('shell', 'javac'), true);
  assert.equal(isShellCommandBusy('antigravity', 'javac'), false);

  const h = makeHarness('shell', { created: 0 });
  h.sample('~ $ ', 100000, { beingViewed: true, paneCommand: 'bash' });

  // Quick `ls` finishes immediately -> no working, no notification
  trackTerminalInput(h.s, 'ls\r', 101000);
  h.s.lastViewedAt = 101500;
  assert.equal(h.sample('~ $ ls\nfile1 file2\n~ $ ', 102000, { beingViewed: false, paneCommand: 'bash' }).state, 'idle');
  assert.equal(h.sample('~ $ ls\nfile1 file2\n~ $ ', 107000, { beingViewed: false, paneCommand: 'bash' }).state, 'idle');
  assert.equal(h.events.length, 0);

  // Long build command runs for 4.5s -> notifies when done
  trackTerminalInput(h.s, 'bash tools/build.sh\r', 120000);
  h.s.lastViewedAt = 120300;
  assert.equal(h.sample('[build] Java\n', 121000, { beingViewed: false, paneCommand: 'javac' }).state, 'working');
  assert.equal(h.sample('[build] dex\n', 123000, { beingViewed: false, paneCommand: 'd8' }).state, 'working');
  assert.equal(h.sample('[build] fertig\n~ $ ', 125000, { beingViewed: false, paneCommand: 'bash' }).state, 'working');
  assert.equal(h.sample('[build] fertig\n~ $ ', 127200, { beingViewed: false, paneCommand: 'bash' }).state, 'idle');
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].kind, 'done');
});

test('Scenario H: fallback sustained output stream requires real submit and >=3.5s active span', () => {
  const h = makeHarness('opencode', { created: 0 });
  h.sample('Ask anything\n', 100000, { beingViewed: false });

  // Without real submit, even repeated screen updates do not trigger working/done
  h.sample('Banner 1\n', 101000);
  h.sample('Banner 2\n', 103000);
  h.sample('Banner 3\n', 105000);
  h.sample('Banner 3\n', 110000);
  assert.equal(h.events.length, 0);

  // With real submit and sustained multi-second streaming output -> notifies once done
  recordSubmit(h.s, 'Explain this repo', 120000);
  h.s.lastViewedAt = 120200;
  h.sample('Chunk 1\n', 121000);
  assert.equal(h.sample('Chunk 2\n', 122600).state, 'working');
  assert.equal(h.sample('Chunk 3\n', 124800).state, 'working');
  assert.equal(h.sample('Chunk 3\n', 128500).state, 'idle');
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].kind, 'done');
});

test('Scenario I: voice-dictated submit (empty buffer + Enter) counts as real submit, while UI slash commands do not', () => {
  assert.equal(isUiSlashCommand('/usage'), true);
  assert.equal(isUiSlashCommand('  /model  '), true);
  assert.equal(isUiSlashCommand('/plan'), true);
  assert.equal(isUiSlashCommand('/plan build an API'), false);
  assert.equal(isUiSlashCommand('/review'), false);
  assert.equal(isUiSlashCommand('/compact'), false);
  assert.equal(isUiSlashCommand(''), false);

  const s = { id: 's2', agent: 'antigravity', created: 0 };
  trackTerminalInput(s, '/usage\r', 1000);
  assert.equal(s.lastUiCommandAt, 1000);
  assert.equal(s.lastRealSubmitAt, undefined);

  // Backspace & Escape reset buffer; empty Enter (e.g., after F5 voice insert) marks real submit
  trackTerminalInput(s, '/us\x1b', 2000);
  assert.equal(s.inputBuf, '');
  trackTerminalInput(s, '\r', 3000);
  assert.equal(s.lastRealSubmitAt, 3000);
});

test('Scenario J: approval prompt fires input ONCE, then notifies done after approval and completion', () => {
  const h = makeHarness('claude', { created: 0 });
  h.sample('❯\n? for shortcuts\n', 100000, { beingViewed: true });
  recordSubmit(h.s, 'Run tests', 100500);
  h.s.lastViewedAt = 100800;

  // Agent works then pauses for tool approval
  assert.equal(h.sample('✻ Working… (2s · esc to interrupt)\n❯\n', 101500).state, 'working');
  assert.equal(h.sample('✻ Working… (4s · esc to interrupt)\n❯\n', 103000).state, 'working');
  const approval = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel · Tab to amend\n';
  assert.equal(h.sample(approval, 104500).state, 'input');
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].kind, 'input');

  // Staying at approval screen does not re-notify
  assert.equal(h.sample(approval, 130000).state, 'input');
  assert.equal(h.events.length, 1);

  // User opens app, approves with Enter, closes app
  h.sample(approval, 135000, { beingViewed: true });
  recordSubmit(h.s, '', 135500);
  h.s.lastViewedAt = 135800;
  assert.equal(h.sample('✻ Working… (2s · esc to interrupt)\n❯\n', 136500).state, 'working');
  assert.equal(h.sample('✻ Working… (4s · esc to interrupt)\n❯\n', 138000).state, 'working');
  assert.equal(h.sample('All passed.\n❯\n? for shortcuts\n', 139500).state, 'working');
  assert.equal(h.sample('All passed.\n❯\n? for shortcuts\n', 141600).state, 'idle');
  assert.equal(h.events.length, 2);
  assert.equal(h.events[1].kind, 'done');
});

test('Scenario K: user closes app while agent is still busy and agent finishes 1s later -> notifies done', () => {
  const h = makeHarness('antigravity', { created: 0 });
  h.sample(AGY_IDLE_SCREEN, 100000, { beingViewed: true });
  recordSubmit(h.s, 'Build project', 100500);

  // User watches start of turn, closes app at t=103000 while still busy
  h.sample(AGY_WORKING_SCREEN(1, '⠋'), 101000, { beingViewed: true });
  h.sample(AGY_WORKING_SCREEN(2, '⠙'), 102500, { beingViewed: true });
  h.s.lastViewedAt = 103000;

  // Agent finishes at t=104000 (after user left)
  assert.equal(h.sample(AGY_IDLE_SCREEN, 104000, { beingViewed: false }).state, 'working');
  assert.equal(h.sample(AGY_IDLE_SCREEN, 106100, { beingViewed: false }).state, 'idle');
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].kind, 'done');
});

test('Scenario L: UI slash command (/usage) with generic loading spinner into overlay does NOT notify', () => {
  const h = makeHarness('antigravity', { created: 0 });
  h.sample(AGY_IDLE_SCREEN, 100000, { beingViewed: true });
  trackTerminalInput(h.s, '/usage\r', 101000);
  h.s.lastViewedAt = 101100;

  // Even if an unknown CLI briefly showed a generic spinner while loading /usage
  h.sample('⠋ Please wait...\n', 101500);
  h.sample('⠙ Please wait...\n', 103000);
  h.sample(AGY_USAGE_SCREEN(10, 56), 104500);
  h.sample(AGY_USAGE_SCREEN(10, 56), 106600);
  assert.equal(h.events.length, 0);
});

test('Scenario M: single-sample brief busy flicker does NOT trigger done notification', () => {
  const h = makeHarness('antigravity', { created: 0 });
  h.sample(AGY_IDLE_SCREEN, 100000, { beingViewed: false });
  recordSubmit(h.s, 'Quick', 100500);
  h.sample(AGY_WORKING_SCREEN(1, '⠋'), 101000);
  h.sample(AGY_IDLE_SCREEN, 102500);
  h.sample(AGY_IDLE_SCREEN, 104600);
  assert.equal(h.events.length, 0);
});

test('publicSession strips all transient runtime tracking fields', () => {
  const pub = publicSession({
    id: 'abc',
    agent: 'antigravity',
    title: 'Test',
    lastInputAt: 1,
    lastOutput: 2,
    lastViewedAt: 3,
    lastRealSubmitAt: 4,
    lastUiCommandAt: 5,
    suppressOutputUntil: 6,
    inputBuf: '/usage'
  });
  assert.deepEqual(pub, { id: 'abc', agent: 'antigravity', title: 'Test' });
});
