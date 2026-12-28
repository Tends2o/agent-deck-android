import fs from 'node:fs';
import path from 'node:path';
import { ApiError } from './core.mjs';
import { SUPPORTED_SERVER_LANGS, serverT } from './i18n-server.mjs';

export const SUPPORTED_LANGUAGES = Object.freeze(['auto', ...SUPPORTED_SERVER_LANGS]);

export const DICTATION_LANGUAGES = Object.freeze([
  'auto', 'en', 'de', 'es', 'fr', 'it', 'pt', 'tr', 'ja', 'zh',
  'nl', 'pl', 'ru', 'ko', 'ar', 'hi', 'uk', 'sv', 'cs', 'da', 'el', 'id', 'no'
]);

// Standard ist die Spracherkennung von Claude Code selbst. Eigene Cloud-Anbieter bleiben wählbar.
export const NATIVE_STT = 'claude-code';
/** Erkennung mit einem Modell auf diesem Gerät (server/local); es verlässt nichts das Handy. */
export const PHONE_STT = 'phone';

export const STT_PROVIDERS = Object.freeze({
  [NATIVE_STT]: Object.freeze({
    id: NATIVE_STT,
    label: 'Claude Code',
    cloud: false,
    defaultModel: '',
    endpoint: '',
    envVar: ''
  }),
  [PHONE_STT]: Object.freeze({ id: PHONE_STT, label: 'On this phone', cloud: false, defaultModel: '', endpoint: '', envVar: '' }),
  openrouter: Object.freeze({
    id: 'openrouter',
    label: 'OpenRouter',
    cloud: true,
    defaultModel: 'microsoft/mai-transcribe-2.5',
    models: Object.freeze([
      'microsoft/mai-transcribe-2.5',
      'microsoft/mai-transcribe-2',
      'openai/gpt-4o-mini-transcribe',
      'openai/whisper-large-v3-turbo'
    ]),
    endpoint: 'https://openrouter.ai/api/v1/audio/transcriptions',
    envVar: 'OPENROUTER_API_KEY'
  }),
  openai: Object.freeze({
    id: 'openai',
    label: 'OpenAI',
    cloud: true,
    defaultModel: 'whisper-1',
    models: Object.freeze(['whisper-1', 'gpt-4o-mini-transcribe', 'gpt-4o-transcribe']),
    endpoint: 'https://api.openai.com/v1/audio/transcriptions',
    envVar: 'OPENAI_API_KEY'
  }),
  groq: Object.freeze({
    id: 'groq',
    label: 'Groq',
    cloud: true,
    defaultModel: 'whisper-large-v3-turbo',
    models: Object.freeze(['whisper-large-v3-turbo', 'whisper-large-v3']),
    endpoint: 'https://api.groq.com/openai/v1/audio/transcriptions',
    envVar: 'GROQ_API_KEY'
  }),
  custom: Object.freeze({
    id: 'custom',
    label: 'Custom OpenAI-Compatible',
    cloud: true,
    defaultModel: 'whisper-1',
    endpoint: '',
    envVar: 'STT_API_KEY'
  })
});

export const CLAUDE_MODES = Object.freeze(['guarded', 'plan', 'edit', 'manual', 'local']);

export const AGENT_KEY_NAMES = Object.freeze([
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'XAI_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY'
]);

const AGENT_ENV_SCOPE = Object.freeze({
  claude: ['ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'],
  codex: ['OPENAI_API_KEY', 'OPENROUTER_API_KEY'],
  grok: ['XAI_API_KEY', 'OPENROUTER_API_KEY'],
  antigravity: ['GEMINI_API_KEY', 'OPENROUTER_API_KEY'],
  opencode: AGENT_KEY_NAMES,
  hermes: AGENT_KEY_NAMES,
  shell: AGENT_KEY_NAMES
});

export function maskSecret(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return s.slice(0, 4) + '…' + s.slice(-4);
}

export function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

export function validateEndpointUrl(raw, lang = 'en') {
  const s = String(raw || '').trim();
  if (!s) return '';
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new ApiError(400, serverT(lang, 'invalid_endpoint'));
  }
  const okScheme = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
  if (!okScheme || parsed.username || parsed.password) {
    throw new ApiError(400, serverT(lang, 'invalid_endpoint'));
  }
  return parsed.toString();
}

export function normalizeIsoLanguage(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'auto') return 'auto';
  const base = s.split(/[-_]/)[0];
  return DICTATION_LANGUAGES.includes(base) ? base : null;
}

function readJson(filePath, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  return fallback;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = filePath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

function sanitizeSecretValue(raw, lang = 'en') {
  if (raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new ApiError(400, serverT(lang, 'invalid_key'));
  const v = raw.trim();
  if (v.length > 512 || /[\r\n\0]/.test(v)) throw new ApiError(400, serverT(lang, 'invalid_key'));
  return v;
}

export function createSettingsStore(stateDir, envSource = process.env) {
  const settingsFile = path.join(stateDir, 'settings.json');
  const secretsFile = path.join(stateDir, 'secrets.json');

  const defaultSettings = () => ({
    language: 'auto',
    stt: {
      provider: NATIVE_STT,
      model: '',
      endpoint: '',
      language: 'auto',
      prompt: '',
      direct: true
    },
    // Neue Claude-Sitzungen: Leitung zur App, Berechtigungsmodus für den Schnellstart, Sicherheitsnetz.
    claude: { link: true, mode: 'local', guard: false },
    // Zweites Gehirn: Verzeichnis auf diesem Gerät; Hinweis für alle Agenten nur auf Wunsch.
    brain: { index: true, agents: false }
  });

  const defaultSecrets = () => ({
    sttKeys: {},
    agentKeys: {}
  });

  let settings = defaultSettings();
  let secrets = defaultSecrets();

  function load() {
    const rawSettings = readJson(settingsFile, null);
    if (rawSettings) {
      const def = defaultSettings();
      const rawStt = rawSettings.stt && typeof rawSettings.stt === 'object' ? rawSettings.stt : {};
      // Ältere Fassungen kannten hier die Android-Spracherkennung; sie ist durch Claude Code ersetzt.
      const provider = Object.hasOwn(STT_PROVIDERS, rawStt.provider) ? rawStt.provider : NATIVE_STT;
      settings = {
        language: SUPPORTED_LANGUAGES.includes(rawSettings.language) ? rawSettings.language : def.language,
        stt: {
          provider,
          model: typeof rawStt.model === 'string' ? rawStt.model.slice(0, 180) : '',
          endpoint: typeof rawStt.endpoint === 'string' ? rawStt.endpoint.slice(0, 500) : '',
          language: normalizeIsoLanguage(rawStt.language) || 'auto',
          prompt: typeof rawStt.prompt === 'string' ? rawStt.prompt.slice(0, 300) : '',
          direct: rawStt.direct !== false
        },
        claude: {
          link: rawSettings.claude?.link !== false,
          mode: CLAUDE_MODES.includes(rawSettings.claude?.mode) ? rawSettings.claude.mode : def.claude.mode,
          guard: rawSettings.claude?.guard === true
        },
        brain: { index: rawSettings.brain?.index !== false, agents: rawSettings.brain?.agents === true }
      };
      if (rawStt.provider && rawStt.provider !== provider) writeJsonAtomic(settingsFile, settings);
    }
    const rawSecrets = readJson(secretsFile, null);
    if (rawSecrets) {
      const sttKeys = {};
      if (rawSecrets.sttKeys && typeof rawSecrets.sttKeys === 'object') {
        for (const p of Object.keys(STT_PROVIDERS)) {
          if (!STT_PROVIDERS[p].cloud) continue;
          const v = rawSecrets.sttKeys[p];
          if (typeof v === 'string' && v.trim()) sttKeys[p] = v.trim();
        }
      }
      const agentKeys = {};
      if (rawSecrets.agentKeys && typeof rawSecrets.agentKeys === 'object') {
        for (const k of AGENT_KEY_NAMES) {
          const v = rawSecrets.agentKeys[k];
          if (typeof v === 'string' && v.trim()) agentKeys[k] = v.trim();
        }
      }
      secrets = { sttKeys, agentKeys };
    }
  }

  load();

  function effectiveSttKey(providerId) {
    const def = STT_PROVIDERS[providerId];
    if (!def || !def.cloud) return { key: '', source: 'none' };
    if (secrets.sttKeys[providerId]) return { key: secrets.sttKeys[providerId], source: 'saved' };
    if (def.envVar && envSource[def.envVar]) return { key: String(envSource[def.envVar]).trim(), source: 'env' };
    return { key: '', source: 'none' };
  }

  function isCloudReady(providerId = settings.stt.provider) {
    const def = STT_PROVIDERS[providerId];
    if (!def || !def.cloud) return false;
    const { key } = effectiveSttKey(providerId);
    if (providerId === 'custom') {
      if (!settings.stt.endpoint) return false;
      try {
        const u = new URL(settings.stt.endpoint);
        if (isLoopbackHost(u.hostname)) return true; // Self-hosted local Whisper may not require auth
      } catch {
        return false;
      }
      return !!key;
    }
    return !!key;
  }

  function getPublicSettings() {
    const providers = {};
    for (const [id, def] of Object.entries(STT_PROVIDERS)) {
      const eff = effectiveSttKey(id);
      providers[id] = {
        id,
        label: def.label,
        cloud: def.cloud,
        defaultModel: def.defaultModel,
        models: def.models ? [...def.models] : [],
        keyConfigured: !!eff.key,
        keySource: eff.source,
        keyHint: eff.key ? maskSecret(eff.key) : ''
      };
    }
    const agentKeys = {};
    for (const name of AGENT_KEY_NAMES) {
      const saved = secrets.agentKeys[name] || '';
      const fromEnv = !saved && envSource[name] ? String(envSource[name]).trim() : '';
      const val = saved || fromEnv;
      agentKeys[name] = {
        configured: !!val,
        source: saved ? 'saved' : fromEnv ? 'env' : 'none',
        hint: val ? maskSecret(val) : ''
      };
    }
    const activeProvider = settings.stt.provider;
    const activeDef = STT_PROVIDERS[activeProvider] || STT_PROVIDERS[NATIVE_STT];
    const activeEff = effectiveSttKey(activeProvider);
    return {
      language: settings.language,
      stt: {
        provider: activeProvider,
        model: settings.stt.model || activeDef.defaultModel,
        customModel: settings.stt.model,
        endpoint: settings.stt.endpoint,
        language: settings.stt.language,
        prompt: settings.stt.prompt,
        direct: settings.stt.direct !== false,
        cloudReady: isCloudReady(activeProvider),
        keyConfigured: !!activeEff.key,
        keyHint: activeEff.key ? maskSecret(activeEff.key) : '',
        providers
      },
      claude: { ...settings.claude },
      brain: { ...settings.brain },
      agentKeys
    };
  }

  function patchSettings(patch = {}, errLang) {
    const lang = errLang || settings.language || 'en';
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new ApiError(400, 'Invalid settings payload.');
    }
    let settingsDirty = false;
    let secretsDirty = false;

    if (patch.language !== undefined) {
      const nextLang = String(patch.language || '').trim().toLowerCase();
      if (!SUPPORTED_LANGUAGES.includes(nextLang)) {
        throw new ApiError(400, serverT(lang, 'invalid_language'));
      }
      settings.language = nextLang;
      settingsDirty = true;
    }

    if (patch.claude && typeof patch.claude === 'object' && !Array.isArray(patch.claude)) {
      const c = patch.claude;
      if (c.mode !== undefined) {
        if (!CLAUDE_MODES.includes(c.mode)) throw new ApiError(400, 'Unbekannter Berechtigungsmodus.');
        settings.claude.mode = c.mode;
      }
      if (typeof c.link === 'boolean') settings.claude.link = c.link;
      if (typeof c.guard === 'boolean') settings.claude.guard = c.guard;
      settingsDirty = true;
    }

    if (patch.brain && typeof patch.brain === 'object' && !Array.isArray(patch.brain)) {
      if (typeof patch.brain.index === 'boolean') settings.brain.index = patch.brain.index;
      if (typeof patch.brain.agents === 'boolean') settings.brain.agents = patch.brain.agents;
      settingsDirty = true;
    }

    if (patch.stt && typeof patch.stt === 'object' && !Array.isArray(patch.stt)) {
      const s = patch.stt;
      if (s.provider !== undefined) {
        if (!Object.hasOwn(STT_PROVIDERS, s.provider)) {
          throw new ApiError(400, serverT(lang, 'invalid_provider'));
        }
        settings.stt.provider = s.provider;
        settingsDirty = true;
      }
      if (s.model !== undefined) {
        const m = String(s.model || '').trim();
        if (m && (!/^[a-zA-Z0-9_./:@+\-]{1,180}$/.test(m) || m.startsWith('-'))) {
          throw new ApiError(400, serverT(lang, 'invalid_model'));
        }
        settings.stt.model = m;
        settingsDirty = true;
      }
      if (s.endpoint !== undefined) {
        settings.stt.endpoint = validateEndpointUrl(s.endpoint, lang);
        settingsDirty = true;
      }
      if (s.language !== undefined) {
        const dl = normalizeIsoLanguage(s.language);
        if (!dl) throw new ApiError(400, serverT(lang, 'invalid_language'));
        settings.stt.language = dl;
        settingsDirty = true;
      }
      if (s.prompt !== undefined) {
        settings.stt.prompt = String(s.prompt || '').replace(/[\0\r\n]+/g, ' ').trim().slice(0, 300);
        settingsDirty = true;
      }
      if (s.direct !== undefined) {
        settings.stt.direct = !!s.direct;
        settingsDirty = true;
      }
      if (s.apiKey !== undefined) {
        const targetProvider = Object.hasOwn(STT_PROVIDERS, s.keyProvider) ? s.keyProvider : settings.stt.provider;
        if (STT_PROVIDERS[targetProvider].cloud) {
          const clean = sanitizeSecretValue(s.apiKey, lang);
          if (clean) secrets.sttKeys[targetProvider] = clean;
          else delete secrets.sttKeys[targetProvider];
          secretsDirty = true;
        }
      }
      if (s.keys && typeof s.keys === 'object' && !Array.isArray(s.keys)) {
        for (const [prov, val] of Object.entries(s.keys)) {
          if (!Object.hasOwn(STT_PROVIDERS, prov) || !STT_PROVIDERS[prov].cloud) continue;
          const clean = sanitizeSecretValue(val, lang);
          if (clean) secrets.sttKeys[prov] = clean;
          else delete secrets.sttKeys[prov];
          secretsDirty = true;
        }
      }
    }

    if (patch.agentKeys && typeof patch.agentKeys === 'object' && !Array.isArray(patch.agentKeys)) {
      for (const [k, val] of Object.entries(patch.agentKeys)) {
        if (!AGENT_KEY_NAMES.includes(k)) continue;
        const clean = sanitizeSecretValue(val, lang);
        if (clean) secrets.agentKeys[k] = clean;
        else delete secrets.agentKeys[k];
        secretsDirty = true;
      }
    }

    if (settingsDirty) writeJsonAtomic(settingsFile, settings);
    if (secretsDirty) writeJsonAtomic(secretsFile, secrets);
    return getPublicSettings();
  }

  function resolveSttRuntime(langOverride) {
    const providerId = settings.stt.provider;
    const def = STT_PROVIDERS[providerId] || STT_PROVIDERS[NATIVE_STT];
    const endpoint = providerId === 'custom' ? settings.stt.endpoint : def.endpoint;
    const model = settings.stt.model || def.defaultModel;
    const eff = effectiveSttKey(providerId);
    let language = settings.stt.language || 'auto';
    if (langOverride) {
      const norm = normalizeIsoLanguage(langOverride);
      if (norm) language = norm;
    }
    let loopback = false;
    if (endpoint) {
      try { loopback = isLoopbackHost(new URL(endpoint).hostname); } catch {}
    }
    return {
      provider: providerId,
      label: def.label,
      cloud: def.cloud,
      endpoint,
      model,
      apiKey: eff.key,
      loopback,
      language,
      prompt: settings.stt.prompt || ''
    };
  }

  function getAgentEnv(agent) {
    const allowed = AGENT_ENV_SCOPE[agent] || [];
    const out = {};
    for (const k of allowed) {
      if (secrets.agentKeys[k]) out[k] = secrets.agentKeys[k];
    }
    return out;
  }

  function getLanguage() {
    return settings.language || 'auto';
  }

  /** Sprache fürs Diktat: eigene Wahl, sonst App-Sprache, sonst Systemsprache. */
  function dictationLanguage(systemLang = '') {
    for (const candidate of [settings.stt.language, settings.language, systemLang]) {
      const iso = normalizeIsoLanguage(candidate);
      if (iso && iso !== 'auto') return iso;
    }
    return 'en';
  }

  return {
    getLanguage,
    dictationLanguage,
    claude: () => settings.claude,
    brain: () => settings.brain,
    dictationDirect: () => settings.stt.direct !== false,
    dictationOnPhone: () => settings.stt.provider === PHONE_STT,
    getPublicSettings,
    patchSettings,
    resolveSttRuntime,
    getAgentEnv,
    isCloudReady
  };
}
