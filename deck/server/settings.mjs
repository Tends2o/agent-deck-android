import fs from 'node:fs';
import path from 'node:path';
import { ApiError } from './core.mjs';
import { SUPPORTED_SERVER_LANGS, serverT } from './i18n-server.mjs';

export const SUPPORTED_LANGUAGES = Object.freeze(['auto', ...SUPPORTED_SERVER_LANGS]);

export const DICTATION_LANGUAGES = Object.freeze([
  'auto', 'en', 'de', 'es', 'fr', 'it', 'pt', 'tr', 'ja', 'zh',
  'nl', 'pl', 'ru', 'ko', 'ar', 'hi', 'uk', 'sv', 'cs'
]);

export const STT_PROVIDERS = Object.freeze({
  'android-local': Object.freeze({
    id: 'android-local',
    label: 'Android Local',
    cloud: false,
    defaultModel: '',
    endpoint: '',
    envVar: ''
  }),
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
      provider: envSource.OPENROUTER_API_KEY ? 'openrouter' : 'android-local',
      model: '',
      endpoint: '',
      language: 'auto',
      prompt: ''
    }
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
      const provider = Object.hasOwn(STT_PROVIDERS, rawStt.provider) ? rawStt.provider : 'android-local';
      settings = {
        language: SUPPORTED_LANGUAGES.includes(rawSettings.language) ? rawSettings.language : def.language,
        stt: {
          provider,
          model: typeof rawStt.model === 'string' ? rawStt.model.slice(0, 180) : '',
          endpoint: typeof rawStt.endpoint === 'string' ? rawStt.endpoint.slice(0, 500) : '',
          language: normalizeIsoLanguage(rawStt.language) || 'auto',
          prompt: typeof rawStt.prompt === 'string' ? rawStt.prompt.slice(0, 300) : ''
        }
      };
    }
    const rawSecrets = readJson(secretsFile, null);
    if (rawSecrets) {
      const sttKeys = {};
      if (rawSecrets.sttKeys && typeof rawSecrets.sttKeys === 'object') {
        for (const p of Object.keys(STT_PROVIDERS)) {
          if (p === 'android-local') continue;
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
    const activeDef = STT_PROVIDERS[activeProvider] || STT_PROVIDERS['android-local'];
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
        cloudReady: isCloudReady(activeProvider),
        keyConfigured: !!activeEff.key,
        keyHint: activeEff.key ? maskSecret(activeEff.key) : '',
        providers
      },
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
      if (s.apiKey !== undefined) {
        const targetProvider = Object.hasOwn(STT_PROVIDERS, s.keyProvider) ? s.keyProvider : settings.stt.provider;
        if (targetProvider !== 'android-local') {
          const clean = sanitizeSecretValue(s.apiKey, lang);
          if (clean) secrets.sttKeys[targetProvider] = clean;
          else delete secrets.sttKeys[targetProvider];
          secretsDirty = true;
        }
      }
      if (s.keys && typeof s.keys === 'object' && !Array.isArray(s.keys)) {
        for (const [prov, val] of Object.entries(s.keys)) {
          if (!Object.hasOwn(STT_PROVIDERS, prov) || prov === 'android-local') continue;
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
    const def = STT_PROVIDERS[providerId] || STT_PROVIDERS['android-local'];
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

  return {
    getLanguage,
    getPublicSettings,
    patchSettings,
    resolveSttRuntime,
    getAgentEnv,
    isCloudReady
  };
}
