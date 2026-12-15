import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readScreen } from '../server/core.mjs';
import { parseInteraction, buildAnswerPlan } from '../server/interaction.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCREENS = path.join(HERE, 'fixtures', 'screens');

function readFix(name) {
  return fs.readFileSync(path.join(SCREENS, name), 'utf8');
}

test('buildAnswerPlan returns conflict and zero steps when dialog sig changes', () => {
  const firstRaw = readFix('fake-approval.txt');
  const first = parseInteraction(firstRaw, readScreen(firstRaw), { id: 'toolu_1', tool: { kind: 'shell', status: 'pending' } });

  const changedRaw = readFix('fake-question.txt');
  const changed = parseInteraction(changedRaw, readScreen(changedRaw), { id: 'toolu_2', tool: { kind: 'question', status: 'pending', input: { questions: [] } } });

  const plan = buildAnswerPlan(changed, { sig: first.sig, option: '1' });
  assert.equal(plan.conflict, true);
  assert.equal(plan.interaction.sig, changed.sig);
  assert.equal(plan.steps, undefined);

  const missingPlan = buildAnswerPlan(null, { sig: first.sig, option: '1' });
  assert.equal(missingPlan.conflict, true);
  assert.equal(missingPlan.interaction, null);
});

test('buildAnswerPlan validates options and key allowlists strictly', () => {
  const appr = parseInteraction(readFix('fake-approval.txt'), readScreen(readFix('fake-approval.txt')), null);

  assert.equal(buildAnswerPlan(appr, { sig: appr.sig, option: '0' }).error, 400);
  assert.equal(buildAnswerPlan(appr, { sig: appr.sig, option: 'a' }).error, 400);
  assert.equal(buildAnswerPlan(appr, { sig: appr.sig, option: '9' }).error, 400);
  assert.equal(buildAnswerPlan(appr, { sig: appr.sig, keys: ['ctrl-c'] }).error, 400);
  assert.equal(buildAnswerPlan(appr, { sig: appr.sig }).error, 400);

  const okDigit = buildAnswerPlan(appr, { sig: appr.sig, option: '1' });
  assert.equal(okDigit.conflict, false);
  assert.deepEqual(okDigit.steps, [{ type: 'input', data: '1' }]);
  assert.equal(okDigit.label, 'Yes');
  assert.equal(okDigit.shouldLog, true);
});

test('buildAnswerPlan handles arrow-navigated trust/overlay, y/n dialogs, keys, and freeText', () => {
  const claudeTrust = parseInteraction(readFix('claude-trust-folder.txt'), readScreen(readFix('claude-trust-folder.txt')), null);
  const trustYes = buildAnswerPlan(claudeTrust, { sig: claudeTrust.sig, option: '2' });
  assert.equal(trustYes.conflict, false);
  assert.deepEqual(trustYes.steps, [
    { type: 'key', key: 'down' },
    { type: 'delay', ms: 45 },
    { type: 'key', key: 'enter' }
  ]);
  assert.equal(trustYes.label, 'Yes, I trust this folder');

  const grokTrust = parseInteraction(readFix('grok-trust-folder.txt'), readScreen(readFix('grok-trust-folder.txt')), null);
  assert.equal(buildAnswerPlan(grokTrust, { sig: grokTrust.sig, option: '1' }).error, 400);
  const grokYes = buildAnswerPlan(grokTrust, { sig: grokTrust.sig, option: 'y' });
  assert.deepEqual(grokYes.steps, [{ type: 'input', data: 'y' }]);

  const yn = parseInteraction('Deploy build? [y/n]', readScreen('Deploy build? [y/n]'), null);
  const ynNo = buildAnswerPlan(yn, { sig: yn.sig, option: 'n' });
  assert.deepEqual(ynNo.steps, [
    { type: 'input', data: 'n' },
    { type: 'delay', ms: 40 },
    { type: 'key', key: 'enter' }
  ]);

  const ov = parseInteraction(readFix('fake-overlay.txt'), readScreen(readFix('fake-overlay.txt')), null);
  const navOnly = buildAnswerPlan(ov, { sig: ov.sig, keys: ['down', 'space'] });
  assert.equal(navOnly.shouldLog, false);
  assert.deepEqual(navOnly.steps, [
    { type: 'key', key: 'down' },
    { type: 'delay', ms: 40 },
    { type: 'input', data: ' ' }
  ]);

  const freePlan = buildAnswerPlan(
    parseInteraction(readFix('claude-exit-plan.txt'), readScreen(readFix('claude-exit-plan.txt')), null),
    { sig: parseInteraction(readFix('claude-exit-plan.txt'), readScreen(readFix('claude-exit-plan.txt')), null).sig, option: '3', text: 'Use vanilla CSS' }
  );
  assert.equal(freePlan.steps.some(s => s.type === 'paste' && s.text === 'Use vanilla CSS'), true);
});
