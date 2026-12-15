import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readScreen } from '../server/core.mjs';
import { parseInteraction, parseVoiceState, cleanScreenLines } from '../server/interaction.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCREENS = path.join(HERE, 'fixtures', 'screens');

function readFix(name) {
  return fs.readFileSync(path.join(SCREENS, name), 'utf8');
}

test('parseInteraction returns null for idle screens and regular numbered prose', () => {
  for (const name of ['claude-idle.txt', 'fake-idle.txt', 'codex-idle.txt', 'antigravity-idle.txt']) {
    const raw = readFix(name);
    const rs = readScreen(raw);
    assert.equal(parseInteraction(raw, rs, null), null, `Expected null for ${name}`);
  }

  const prose = [
    'Here is a summary:',
    '1. First check dependencies.',
    '2. Run tests and inspect output.',
    '3. Deploy carefully.',
    '❯ ',
    '  ? for shortcuts'
  ].join('\n');
  assert.equal(parseInteraction(prose, readScreen(prose), null), null);
});

test('parseInteraction parses Fake Agent fixtures', () => {
  const apprRaw = readFix('fake-approval.txt');
  const appr = parseInteraction(apprRaw, readScreen(apprRaw), { id: 'toolu_bash_1', tool: { kind: 'shell', name: 'Bash', status: 'pending' } });
  assert.equal(appr.kind, 'approval');
  assert.equal(appr.title, 'Do you want to proceed?');
  assert.equal(appr.options.length, 3);
  assert.equal(appr.options[0].selected, true);
  assert.equal(appr.options[2].freeText, true);
  assert.equal(appr.toolCallId, 'toolu_bash_1');
  assert.match(appr.sig, /^[a-f0-9]{40}$/);

  const qRaw = readFix('fake-question.txt');
  const qTool = {
    id: 'toolu_q_1',
    tool: {
      kind: 'question',
      name: 'AskUserQuestion',
      status: 'pending',
      input: {
        questions: [{
          question: 'Welches Farbschema?',
          header: 'Theme',
          options: [
            { label: 'Dunkel', description: 'Klassisch dunkel' },
            { label: 'AMOLED', description: 'Tiefes Schwarz' },
            { label: 'Hell', description: 'Tageslicht' }
          ]
        }]
      }
    }
  };
  const quest = parseInteraction(qRaw, readScreen(qRaw), qTool);
  assert.equal(quest.kind, 'question');
  assert.equal(quest.title, 'Welches Farbschema?');
  assert.equal(quest.options.length, 3);
  assert.equal(quest.options[1].description, 'Tiefes Schwarz');
  assert.equal(quest.toolCallId, 'toolu_q_1');

  const pRaw = readFix('fake-plan.txt');
  const pTool = {
    id: 'toolu_p_1',
    tool: { kind: 'plan', name: 'ExitPlanMode', status: 'pending', input: { plan: '# Plan\n1. Do stuff' } }
  };
  const plan = parseInteraction(pRaw, readScreen(pRaw), pTool);
  assert.equal(plan.kind, 'plan');
  assert.equal(plan.plan, '# Plan\n1. Do stuff');
  assert.equal(plan.toolCallId, 'toolu_p_1');

  const oRaw = readFix('fake-overlay.txt');
  const ov = parseInteraction(oRaw, readScreen(oRaw), null);
  assert.equal(ov.kind, 'overlay');
  assert.equal(ov.title, 'Select model');
  assert.equal(ov.options.length, 3);
  assert.equal(ov.navMode, 'arrows');
});

test('parseInteraction parses real Claude Bash, Edit, ExitPlanMode, AskUserQuestion, Trust, and /model fixtures', () => {
  const bashRaw = readFix('claude-bash-approval.txt');
  const bash = parseInteraction(bashRaw, readScreen(bashRaw), { id: 'toolu_real_bash', tool: { kind: 'shell', status: 'pending' } });
  assert.equal(bash.kind, 'approval');
  assert.equal(bash.title, 'Do you want to proceed?');
  assert.equal(bash.options.length, 4);
  assert.equal(bash.options[0].label, 'Yes');
  assert.equal(bash.options[0].selected, true);
  assert.equal(bash.toolCallId, 'toolu_real_bash');

  const editRaw = readFix('claude-edit-approval.txt');
  const edit = parseInteraction(editRaw, readScreen(editRaw), { id: 'toolu_real_edit', tool: { kind: 'edit', status: 'pending' } });
  assert.equal(edit.kind, 'approval');
  assert.match(edit.title, /Do you want to make this edit/);
  assert.equal(edit.options.length, 3);
  assert.match(edit.options[1].label, /this session \(shift\+tab\)$/);
  assert.equal(edit.toolCallId, 'toolu_real_edit');

  const planRaw = readFix('claude-exit-plan.txt');
  const plan = parseInteraction(planRaw, readScreen(planRaw), { id: 'toolu_real_plan', tool: { kind: 'plan', status: 'pending', input: {} } });
  assert.equal(plan.kind, 'plan');
  assert.equal(plan.options.length, 3);
  assert.equal(plan.options[0].label, 'Yes, and use auto mode');
  assert.equal(plan.options[2].freeText, true);
  assert.match(plan.plan || '', /Add a comment to hello\.txt/);

  const q1Raw = readFix('claude-ask-question-single.txt');
  const q1 = parseInteraction(q1Raw, readScreen(q1Raw), { id: 'toolu_q1', tool: { kind: 'question', status: 'pending', input: { questions: [] } } });
  assert.equal(q1.kind, 'question');
  assert.equal(q1.title, 'Choose color theme?');
  assert.equal(q1.options.length, 4);
  assert.equal(q1.options[0].label, 'Dark');
  assert.equal(q1.options[0].description, 'Dark UI');
  assert.equal(q1.options[2].freeText, true);

  const mq1Raw = readFix('claude-ask-question-multi-q1.txt');
  const mq1 = parseInteraction(mq1Raw, readScreen(mq1Raw), { id: 'toolu_mq', tool: { kind: 'question', status: 'pending', input: { questions: [{ header: 'Mode', question: 'Which mode?', multiSelect: false, options: [] }, { header: 'Flags', question: 'Pick flags?', multiSelect: true, options: [] }] } } });
  assert.equal(mq1.kind, 'question');
  assert.equal(mq1.title, 'Which mode?');
  assert.equal(mq1.questions.length, 2);

  const mq2Raw = readFix('claude-ask-question-multi-q2.txt');
  const mq2 = parseInteraction(mq2Raw, readScreen(mq2Raw), { id: 'toolu_mq', tool: { kind: 'question', status: 'pending', input: { questions: [{ header: 'Flags', question: 'Pick flags?', multiSelect: true, options: [] }] } } });
  assert.equal(mq2.kind, 'question');
  assert.equal(mq2.title, 'Pick flags?');
  assert.equal(mq2.multiSelect, true);
  assert.equal(mq2.hasSubmitRow, true);
  assert.equal(mq2.options[0].label, 'Verbose');
  assert.equal(mq2.options[0].checked, false);

  const trustRaw = readFix('claude-trust-folder.txt');
  const trust = parseInteraction(trustRaw, readScreen(trustRaw), null);
  assert.equal(trust.kind, 'trust');
  assert.equal(trust.navMode, 'arrows');
  assert.equal(trust.selected, 0);
  assert.equal(trust.options.length, 2);
  assert.equal(trust.options[0].label, 'No, exit');
  assert.equal(trust.options[1].label, 'Yes, I trust this folder');

  const modelRaw = readFix('claude-model-overlay.txt');
  const modelOv = parseInteraction(modelRaw, readScreen(modelRaw), null);
  assert.equal(modelOv.kind, 'overlay');
  assert.equal(modelOv.title, 'Select model');
  assert.equal(modelOv.options.length, 5);
  assert.equal(modelOv.navMode, 'arrows');
});

test('parseInteraction parses Codex, Grok, Antigravity, OpenCode, and (y/n) dialogs', () => {
  const codexOv = parseInteraction(readFix('codex-model-overlay.txt'), readScreen(readFix('codex-model-overlay.txt')), null);
  assert.equal(codexOv.kind, 'overlay');
  assert.equal(codexOv.options.length, 8);
  assert.equal(codexOv.options[0].selected, true);

  const grokTrust = parseInteraction(readFix('grok-trust-folder.txt'), readScreen(readFix('grok-trust-folder.txt')), null);
  assert.equal(grokTrust.kind, 'trust');
  assert.equal(grokTrust.navMode, 'yn');
  assert.deepEqual(grokTrust.options.map(o => o.key), ['y', 'n']);

  const agyTrust = parseInteraction(readFix('antigravity-trust-folder.txt'), readScreen(readFix('antigravity-trust-folder.txt')), null);
  assert.equal(agyTrust.kind, 'trust');
  assert.equal(agyTrust.navMode, 'arrows');
  assert.equal(agyTrust.options[0].label, 'Yes, I trust this folder');

  const ocOv = parseInteraction(readFix('opencode-model-overlay.txt'), readScreen(readFix('opencode-model-overlay.txt')), null);
  assert.equal(ocOv.kind, 'overlay');

  const ynRaw = 'Overwrite existing file backup.sql? (y/n)';
  const yn = parseInteraction(ynRaw, readScreen(ynRaw), null);
  assert.equal(yn.kind, 'yesno');
  assert.equal(yn.navMode, 'yn');
  assert.deepEqual(yn.options.map(o => o.key), ['y', 'n']);

  assert.ok(cleanScreenLines(ynRaw).length === 1);
});

test('parseInteraction suppresses false overlay cards for Antigravity voice/live status screens', () => {
  const agyRecording = [
    '───────────────────────────────────────────────────────',
    '> ',
    '───────────────────────────────────────────────────────',
    '? for shortcuts     auto  · Orchestrator · Gemini 4 Neon',
    '●  Recording  00:02    enter or f5 to insert · esc to discard'
  ].join('\n');
  assert.equal(parseInteraction(agyRecording, readScreen(agyRecording), null), null);

  const agyFinishing = [
    '> ',
    'Finishing up...  enter or f5 to insert what you have · esc to discard'
  ].join('\n');
  assert.equal(parseInteraction(agyFinishing, readScreen(agyFinishing), null), null);

  const agyConnecting = [
    '> ',
    'Connecting...  esc to cancel'
  ].join('\n');
  assert.equal(parseInteraction(agyConnecting, readScreen(agyConnecting), null), null);

  const agyLiveVoice = [
    '> ',
    'Live voice · f7 to stop · esc to cancel'
  ].join('\n');
  assert.equal(parseInteraction(agyLiveVoice, readScreen(agyLiveVoice), null), null);

  // Real /model overlay still returns kind: 'overlay'
  const modelRaw = readFix('claude-model-overlay.txt');
  const modelOv = parseInteraction(modelRaw, readScreen(modelRaw), null);
  assert.equal(modelOv.kind, 'overlay');
});

test('parseVoiceState detects Antigravity F6 Live phases, F5 dictation, playback errors, and ignores ended/idle screens', () => {
  const conn = 'Connecting...  esc to cancel\n';
  const cState = parseVoiceState(conn);
  assert.equal(cState?.active, true);
  assert.equal(cState?.mode, 'connecting');
  assert.equal(cState?.phase, 'connecting');

  // Real Antigravity CLI 1.5.31 Live status bar (with normal ? for shortcuts footer below)
  const agyStarting = '>\n● Live 00:00 · starting · f6 mute · esc hang up\n? for shortcuts   Gemini 4 Neon\n';
  const sState = parseVoiceState(agyStarting);
  assert.equal(sState?.active, true);
  assert.equal(sState?.mode, 'live');
  assert.equal(sState?.phase, 'connecting');

  const agyListening = '>\n● Live 00:03 · listening · f6 mute · esc hang up\n? for shortcuts   Gemini 4 Neon\n';
  const lState = parseVoiceState(agyListening);
  assert.equal(lState?.active, true);
  assert.equal(lState?.mode, 'live');
  assert.equal(lState?.phase, 'listening');
  assert.equal(lState?.muted, false);

  const agyMuted = '>\n● Live 00:04 · muted · f6 unmute · esc hang up\n? for shortcuts   Gemini 4 Neon\n';
  const mState = parseVoiceState(agyMuted);
  assert.equal(mState?.active, true);
  assert.equal(mState?.mode, 'live');
  assert.equal(mState?.phase, 'muted');
  assert.equal(mState?.muted, true);

  const speak = '● Live 00:08 · speaking · f6 mute · esc hang up\n? for shortcuts\n';
  assert.equal(parseVoiceState(speak)?.phase, 'speaking');

  const stoppedClean = 'Started voice chat\nHello there\nStopped voice chat · 00:05\n> \n? for shortcuts\n';
  assert.equal(parseVoiceState(stoppedClean), null);

  const stoppedErr = '> /voice\n  ⎿ 🎤 Stopped voice chat · 00:13: playback failed: pw-cat exited unexpectedly: Host is down\n> \n? for shortcuts\n';
  const errState = parseVoiceState(stoppedErr);
  assert.equal(errState?.active, false);
  assert.equal(errState?.phase, 'error');
  assert.match(errState?.error || '', /playback failed/i);

  const dict = '●  Recording  00:04    enter or f5 to insert · esc to discard\n? for shortcuts\n';
  const dState = parseVoiceState(dict);
  assert.equal(dState?.active, true);
  assert.equal(dState?.mode, 'dictating');
  assert.equal(dState?.phase, 'recording');

  assert.equal(parseVoiceState(readFix('antigravity-idle.txt')), null);
  assert.equal(parseVoiceState(readFix('claude-idle.txt')), null);
});
