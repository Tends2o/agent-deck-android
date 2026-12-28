import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { AGENTS, agentArgs, safePath } from '../server/core.mjs';
import { createSettingsStore, STT_PROVIDERS } from '../server/settings.mjs';
import { SUPPORTED_SERVER_LANGS, serverT } from '../server/i18n-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DECK_ROOT = path.resolve(HERE, '..');
const PROJECT_ROOT = path.resolve(DECK_ROOT, '..');

function extractPlaceholders(str) {
  return [...String(str).matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
}

test('Web UI i18n.js has complete key and placeholder parity across all 10 languages', () => {
  const src = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/i18n.js'), 'utf8');
  const sandbox = { window: {}, localStorage: { getItem: () => null, setItem: () => {} }, navigator: { language: 'en-US' } };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);

  const i18n = sandbox.window.DeckI18n;
  assert.ok(i18n, 'DeckI18n should be exposed');
  assert.equal(i18n.LANGUAGES.length, 10);

  const expectedLangs = ['en', 'de', 'es', 'fr', 'it', 'pt', 'tr', 'ja', 'zh', 'ru'];
  assert.deepEqual(Array.from(i18n.LANGUAGES, l => l.code), expectedLangs);

  const baseKeys = Object.keys(i18n.DICT.en).sort();
  assert.ok(baseKeys.length > 150, 'Expected comprehensive dictionary');

  for (const code of expectedLangs) {
    const dict = i18n.DICT[code];
    assert.ok(dict, `Missing language dictionary: ${code}`);
    const keys = Object.keys(dict).sort();
    assert.deepEqual(keys, baseKeys, `Key mismatch for language: ${code}`);
    for (const k of baseKeys) {
      assert.equal(typeof dict[k], 'string');
      assert.ok(dict[k].length > 0, `Empty translation for ${code}.${k}`);
      assert.deepEqual(
        extractPlaceholders(dict[k]),
        extractPlaceholders(i18n.DICT.en[k]),
        `Placeholder mismatch for ${code}.${k}`
      );
    }
  }

  i18n.setLang('de');
  assert.equal(i18n.getEffectiveLang(), 'de');
  assert.equal(i18n.t('active_count', { count: 3 }), '3 aktiv');
  assert.equal(i18n.getDictationBcp47('ja'), 'ja-JP');
  assert.equal(i18n.getDictationBcp47('auto'), 'de-DE');

  i18n.setLang('ru');
  assert.equal(i18n.getEffectiveLang(), 'ru');
  assert.equal(i18n.getLocale(), 'ru-RU');
  assert.equal(i18n.getDictationBcp47('auto'), 'ru-RU');
  assert.equal(i18n.t('settings_title'), 'Настройки');
});

test('Server i18n-server.mjs supports all 10 languages without missing keys', () => {
  const keys = [
    'waiting_input', 'status_question', 'detail_approval',
    'agent_done', 'status_ready', 'detail_done',
    'agent_ended', 'status_ended', 'detail_ended',
    'test_headline', 'test_detail', 'stt_local_only',
    'stt_no_key', 'stt_bad_endpoint', 'stt_http_error',
    'invalid_provider', 'invalid_language', 'invalid_model',
    'invalid_endpoint', 'invalid_key', 'recording_too_long', 'wav_expected'
  ];
  assert.equal(SUPPORTED_SERVER_LANGS.length, 10);
  for (const lang of SUPPORTED_SERVER_LANGS) {
    for (const k of keys) {
      const rendered = serverT(lang, k, { name: 'Claude', provider: 'Groq', status: 500 });
      assert.ok(rendered && rendered !== k, `Missing server translation ${lang}.${k}`);
      assert.ok(!rendered.includes('{'), `Unreplaced placeholder in ${lang}.${k}: ${rendered}`);
    }
  }
});

test('Android DeckStrings.java covers all 10 languages with identical key sets', () => {
  const javaPath = path.join(PROJECT_ROOT, 'android/src/main/java/de/privat/agentendeck/local/DeckStrings.java');
  const src = fs.readFileSync(javaPath, 'utf8');
  const langs = ['en', 'de', 'es', 'fr', 'it', 'pt', 'tr', 'ja', 'zh', 'ru'];
  const keySets = {};
  for (const lang of langs) {
    const m = src.match(new RegExp(`put\\("${lang}", new String\\[\\]\\{([\\s\\S]*?)\\}\\);`));
    assert.ok(m, `Missing put("${lang}", ...) block in DeckStrings.java`);
    const pairs = [...m[1].matchAll(/"((?:[^"\\]|\\.)*)"\s*,\s*"((?:[^"\\]|\\.)*)"/g)];
    keySets[lang] = pairs.map(p => p[1]).sort();
  }
  const base = keySets.en;
  assert.ok(base.length >= 60, `Expected >= 60 native keys, got ${base.length}`);
  for (const lang of langs) {
    assert.deepEqual(keySets[lang], base, `DeckStrings.java key mismatch for ${lang}`);
  }
});

test('settings.mjs stores secrets safely (0600), masks API keys, validates endpoints, and scopes agent env', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agdeck-settings-'));
  try {
    const store = createSettingsStore(tmp, {});
    const init = store.getPublicSettings();
    assert.equal(init.language, 'auto');
    assert.equal(init.stt.provider, 'claude-code');
    assert.equal(init.stt.direct, true);
    assert.equal(init.stt.cloudReady, false);
    assert.equal(init.stt.providers.openrouter.defaultModel, 'microsoft/mai-transcribe-2.5');
    assert.equal(STT_PROVIDERS.openrouter.defaultModel, 'microsoft/mai-transcribe-2.5');

    // Wer noch die alte Android-Erkennung gespeichert hat, landet bei Claude Code.
    fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({ stt: { provider: 'android-local', language: 'de' } }));
    const migrated = createSettingsStore(tmp, {}).getPublicSettings();
    assert.deepEqual([migrated.stt.provider, migrated.stt.language], ['claude-code', 'de']);

    // Configure Russian UI + OpenRouter MAI-Transcribe 2.5
    const afterOr = store.patchSettings({
      language: 'ru',
      stt: { provider: 'openrouter', language: 'ru', model: 'microsoft/mai-transcribe-2.5', apiKey: 'sk-or-v1-test-1234567890' }
    });
    assert.equal(afterOr.language, 'ru');
    assert.equal(afterOr.stt.provider, 'openrouter');
    assert.equal(afterOr.stt.model, 'microsoft/mai-transcribe-2.5');
    assert.equal(afterOr.stt.cloudReady, true);

    // Configure Groq STT key
    const afterGroq = store.patchSettings({
      language: 'es',
      stt: { provider: 'groq', language: 'es', model: 'whisper-large-v3-turbo', apiKey: 'gsk_example_secret_1234567890' }
    });
    assert.equal(afterGroq.language, 'es');
    assert.equal(afterGroq.stt.provider, 'groq');
    assert.equal(afterGroq.stt.cloudReady, true);
    assert.equal(afterGroq.stt.keyConfigured, true);
    assert.equal(afterGroq.stt.keyHint, 'gsk_…7890');
    assert.ok(!JSON.stringify(afterGroq).includes('example_secret'), 'Raw STT secret must never appear in public settings');

    // Verify 0600 permissions
    const secMode = fs.statSync(path.join(tmp, 'secrets.json')).mode & 0o777;
    assert.equal(secMode, 0o600);

    // Endpoint validation
    assert.throws(() => store.patchSettings({ stt: { endpoint: 'http://example.com/audio' } }));
    assert.throws(() => store.patchSettings({ stt: { endpoint: 'file:///etc/passwd' } }));
    assert.throws(() => store.patchSettings({ stt: { endpoint: 'https://user:pass@example.com/v1' } }));
    const afterCustom = store.patchSettings({
      stt: { provider: 'custom', endpoint: 'http://127.0.0.1:8080/v1/audio/transcriptions', model: 'whisper-1' }
    });
    assert.equal(afterCustom.stt.cloudReady, true, 'Loopback custom Whisper works even without key');

    // Agent API keys scoping
    const afterKeys = store.patchSettings({
      agentKeys: {
        ANTHROPIC_API_KEY: 'sk-ant-test-9999',
        OPENAI_API_KEY: 'sk-openai-test-8888'
      }
    });
    assert.ok(!JSON.stringify(afterKeys).includes('sk-ant-test'), 'Raw agent secret must never appear in public settings');
    assert.equal(afterKeys.agentKeys.ANTHROPIC_API_KEY.configured, true);
    assert.deepEqual(Object.keys(store.getAgentEnv('claude')), ['ANTHROPIC_API_KEY']);
    assert.deepEqual(Object.keys(store.getAgentEnv('codex')), ['OPENAI_API_KEY']);
    assert.deepEqual(Object.keys(store.getAgentEnv('grok')), []);
    assert.deepEqual(Object.keys(store.getAgentEnv('opencode')).sort(), ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
    assert.deepEqual(Object.keys(store.getAgentEnv('hermes')).sort(), ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);

    // Clear key
    const cleared = store.patchSettings({ agentKeys: { ANTHROPIC_API_KEY: '' } });
    assert.equal(cleared.agentKeys.ANTHROPIC_API_KEY.configured, false);
    assert.deepEqual(store.getAgentEnv('claude'), {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('core.mjs safePath blocks secrets.json and local-token while allowing uploads', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agdeck-safe-'));
  try {
    const ad = path.join(tmp, '.agent-deck');
    const uploads = path.join(ad, 'uploads', 'sess1');
    fs.mkdirSync(uploads, { recursive: true });
    const sec = path.join(ad, 'secrets.json');
    const tok = path.join(ad, 'local-token');
    const set = path.join(ad, 'settings.json');
    const img = path.join(uploads, 'photo.jpg');
    for (const f of [sec, tok, set, img]) fs.writeFileSync(f, 'x');

    assert.throws(() => safePath(sec, [tmp]), /403|nicht/);
    assert.throws(() => safePath(tok, [tmp]), /403|nicht/);
    assert.throws(() => safePath(set, [tmp]), /403|nicht/);
    assert.equal(safePath(img, [tmp]), fs.realpathSync(img));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('core.mjs registers OpenCode and Hermes agents with valid CLI arguments', () => {
  assert.ok(AGENTS.opencode, 'opencode agent must be registered');
  assert.ok(AGENTS.hermes, 'hermes agent must be registered');
  assert.equal(AGENTS.opencode.alias, 'oc');
  assert.equal(AGENTS.hermes.alias, 'hm');
  assert.deepEqual(agentArgs('opencode', { mode: 'local', model: 'anthropic/claude-sonnet-4' }), ['--auto', '--model', 'anthropic/claude-sonnet-4']);
  assert.deepEqual(agentArgs('opencode', { mode: 'manual', nativeId: 'sess-123' }), ['-s', 'sess-123']);
  assert.deepEqual(agentArgs('hermes', { mode: 'local', effort: 'high' }), ['--tui', '--yolo', '--reasoning', 'high']);
  assert.deepEqual(agentArgs('hermes', { mode: 'manual', nativeId: 'h-42', model: 'nous/hermes-4' }), ['--tui', '--resume', 'h-42', '--model', 'nous/hermes-4']);
});
