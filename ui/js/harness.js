/*
 * Copyright 2026 M. Bryce Hudson
 * SPDX-License-Identifier: Apache-2.0
 */

// ============================================
// HARNESS.JS — one registry: which API each provider speaks, and which
// tool-call dialect each model answers best
// ============================================
//
// Providers are not one API with different URLs. Two things vary:
//
//   1. The REQUEST/RESPONSE shape ("family"), decided by the endpoint and the
//      provider id — not by the model. On OpenRouter a Claude model is still
//      called through the OpenAI-compatible endpoint; only the tool dialect
//      below differs.
//   2. The TOOL-CALL dialect the model emits, decided by provider + model id.
//
// The DATA (aliases, host matchers, tool patterns, context windows, default
// RPM) is GENERATED from src/Harness.php into harness.data.js — edit the PHP
// and run `php tools/gen-harness.php`. Only the logic lives here.

import {
  API_FAMILIES,
  PROVIDER_ALIASES,
  HOST_MATCHERS,
  TOOL_PATTERNS,
  CONTEXT_LIMITS,
  DEFAULT_RPM,
} from './harness.data.js?v=515';
import { store } from './store.js?v=515';
import { persistence } from './persistence.js?v=515';
import { preferredDialectFor, migrateLegacyDialect } from './modelProfile.js?v=515';

export { API_FAMILIES };

export const TOOL_PROTOCOLS = [
  {
    id: 'auto',
    label: 'Auto (provider default)',
    hint: 'Picks the dialect from the provider and model name.',
  },
  {
    id: 'json',
    label: 'JSON object',
    hint: 'Best for OpenAI-compatible APIs: OpenAI, OpenRouter, NVIDIA, Groq, DeepSeek, LM Studio, Gemini.',
  },
  {
    id: 'anthropic',
    label: 'Claude XML',
    hint: 'Best for Claude and GLM-style models: <function_calls><invoke><parameter>.',
  },
  {
    id: 'native',
    label: 'Native tags',
    hint: 'Best for Qwen, Hermes, and local templates: <|tool_call|>{"tool":…}<|/tool_call|>.',
  },
  {
    id: 'plain',
    label: 'Plain JSON only',
    hint: 'Strictest form, no wrapper or fence. Good for small local models that copy prose into the reply.',
  },
];

/**
 * The API SHAPES an agent can be pinned to. 'auto' is not a shape: it means
 * "keep detecting", which is what every agent did before this existed.
 *
 * Shape and dialect are different questions. Shape is how the bytes are
 * framed (and which auth header carries the key); dialect is how the model is
 * taught to ask for a tool. Pinning one never changes the other.
 */
export const HARNESS_CHOICES = [
  {
    id: 'auto',
    label: 'Auto — detect it',
    hint: 'Picks the shape from the endpoint host, then the provider, then the model. Right for almost every agent.',
  },
  {
    id: 'openai',
    label: 'OpenAI-compatible',
    hint: 'chat/completions + Bearer: OpenRouter, OpenAI, Groq, NVIDIA NIM, DeepSeek, Together, Mistral, and every /v1 shim.',
  },
  {
    id: 'anthropic',
    label: 'Anthropic Messages',
    hint: 'x-api-key + anthropic-version, top-level system, max_tokens required. api.anthropic.com, or a proxy that mirrors it.',
  },
  {
    id: 'google',
    label: 'Google generateContent',
    hint: '?key= with contents/parts and a generationConfig. generativelanguage.googleapis.com or Vertex AI.',
  },
  {
    id: 'ollama',
    label: 'Ollama (native)',
    hint: "Ollama's own /api/chat on :11434. Its /v1 shim is OpenAI-compatible, not this.",
  },
];

const HARNESS_BY_ID = new Map(HARNESS_CHOICES.map(h => [h.id, h]));
/** Every id that names a real shape ('auto' excluded). */
const HARNESS_IDS = new Set(HARNESS_CHOICES.map(h => h.id).filter(id => id !== 'auto'));

/** Display label for a shape id; anything unknown reads as auto. */
export function harnessLabel(id) {
  return HARNESS_BY_ID.get(String(id || '').trim().toLowerCase())?.label
    || HARNESS_CHOICES[0].label;
}

/** The one-line description of a shape, for hints and tooltips. */
export function harnessHintFor(id) {
  return HARNESS_BY_ID.get(String(id || '').trim().toLowerCase())?.hint || '';
}

/**
 * The agent's pinned API shape, or '' when it should be detected.
 *
 * Stored as agent.harness. Unknown or stale values are treated as auto, so a
 * saved choice can never break a call.
 */
export function harnessOverride(agent) {
  const chosen = String(agent?.harness || '').trim().toLowerCase();
  return HARNESS_IDS.has(chosen) ? chosen : '';
}

const BY_ID = new Map(TOOL_PROTOCOLS.map(p => [p.id, p]));
const PROTOCOL_RE = TOOL_PATTERNS.map(([re, protocol]) => [new RegExp(re, 'i'), protocol]);

function hostOf(endpoint) {
  try { return new URL(String(endpoint || ''), 'http://placeholder').host.toLowerCase(); }
  catch { return ''; }
}
function pathOf(endpoint) {
  try { return new URL(String(endpoint || ''), 'http://placeholder').pathname.toLowerCase(); }
  catch { return ''; }
}
function isOllamaPath(path) {
  if (!path || path.includes('/v1')) return false;
  return /\/api\/(chat|generate|tags|embed)/.test(path);
}

/**
 * Which API family does this spec speak? Endpoint host wins, then provider id,
 * then (only for agents whose shape is implied by the model) the model name.
 * @param {{provider?:string,endpoint?:string,model?:string}} spec
 * @returns {'openai'|'anthropic'|'google'|'ollama'}
 */
export function detectFamily(spec = {}) {
  // 0. An explicit per-agent harness wins. The operator said which shape this
  //    endpoint speaks, and no host, provider or model heuristic may overrule
  //    that -- pinning one is the whole point.
  const forced = harnessOverride(spec);
  if (forced) return forced;

  const endpoint = String(spec.endpoint || '');
  const provider = String(spec.provider || '').trim().toLowerCase();
  const model = String(spec.model || '').trim().toLowerCase();
  const host = hostOf(endpoint);
  const path = pathOf(endpoint);

  // 1. Endpoint host — where the bytes actually go.
  if (host) {
    for (const [needle, family] of HOST_MATCHERS) {
      if (host.includes(needle)) return family;
    }
  }
  // Ollama native API, and the /v1 shim which must stay OpenAI-shaped.
  if (isOllamaPath(path)) return 'ollama';
  if (endpoint.includes(':11434') && !path.includes('/v1')) return 'ollama';
  // An explicit OpenAI chat/completions (or Responses) path is the OpenAI
  // shape whatever the provider is called.
  if (/\/chat\/completions$/.test(path) || /\/completions$/.test(path) || path.includes('/responses')) {
    return 'openai';
  }

  // 2. Provider id.
  if (PROVIDER_ALIASES[provider]) return PROVIDER_ALIASES[provider];

  // 3. Model id, only when nothing above committed.
  if (!provider || provider === 'auto' || provider === 'custom') {
    if (/(^|[/_:])claude/.test(model)) return 'anthropic';
    if (/gemini|gemma/.test(model)) return 'google';
  }

  return 'openai';
}

/**
 * The full descriptor for a spec: family id + its capabilities + the tool
 * dialect the model should be taught.
 */
export function harnessFor(spec = {}) {
  const id = detectFamily(spec);
  const family = API_FAMILIES[id] || API_FAMILIES.openai;
  const toolProtocol = autoProtocol(spec.provider, spec.model, id);
  return { ...family, id, toolProtocol };
}

export function protocolLabel(id) {
  return BY_ID.get(String(id || '').toLowerCase())?.label || 'JSON object';
}

export function protocolHint(id) {
  return BY_ID.get(String(id || '').toLowerCase())?.hint || '';
}

function providerId(provider) {
  return String(provider || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
}

/**
 * Automatic tool-dialect mapping. Order matters: a model name is more specific
 * than the provider, and OpenRouter fronts all of them under one provider id.
 *
 * @param {string} provider
 * @param {string} model
 * @param {string} [familyId] the detected API family id (optional)
 */
export function autoProtocol(provider, model, familyId) {
  const p = providerId(provider);
  const m = String(model || '').trim().toLowerCase();
  const fam = familyId || detectFamily({ provider, model });

  // The API family already implies the dialect for Claude.
  if (fam === 'anthropic' || p === 'anthropic') return 'anthropic';

  // Model-name rules from the generated table (Claude, Qwen/GLM/Hermes/…).
  for (const [re, protocol] of PROTOCOL_RE) {
    if (re.test(m)) return protocol;
  }

  return 'json';
}

/**
 * The dialect this agent should be taught. An explicit choice wins; otherwise
 * fall back to the provider/model mapping. Unknown ids are treated as auto so
 * a stale saved value can never break a call.
 *
 * @param {object} agent the agent row (provider, model, endpoint, toolProtocol)
 * @param {string} [provider] override provider id (defaults to agent.provider)
 * @param {string} [resolvedEndpoint] the fully-resolved request endpoint
 *   (agent override + provider endpoint + {model} substitution). When given
 *   it is used for family detection, because the raw agent.endpoint is empty
 *   for most agents and would miss provider-level paths (e.g. an Ollama host
 *   configured on a custom provider row).
 */
export function toolProtocolFor(agent, provider, resolvedEndpoint, schemaHash = '') {
  const chosen = String(agent?.toolProtocol || '').trim().toLowerCase();
  if (chosen && chosen !== 'auto' && BY_ID.has(chosen)) return chosen;
  const endpoint = resolvedEndpoint || agent?.endpoint || '';
  const providerId = provider || agent?.provider;
  const family = detectFamily({
    provider: providerId, endpoint, model: agent?.model,
  });
  // The API family already implies the dialect for Claude: a stale memo from
  // another shape (e.g. the same model id via an OpenAI-compatible relay)
  // must not override it.
  if (family === 'anthropic') return 'anthropic';
  // The model profile is the shared record: same API family, same model, same
  // tool set. It beats the old per-agent memo because two agents on one model
  // are the same problem, not two. The old map is migrated once, on first use.
  if (schemaHash) {
    migrateLegacyDialect(family, agent?.model, schemaHash, providerId, agent?.id);
    const fromProfile = preferredDialectFor(family, agent?.model, schemaHash);
    if (fromProfile && BY_ID.has(fromProfile)) { bumpTelemetry('memoHits'); return fromProfile; }
  }
  // Legacy memo, kept for callers that have no tool set in hand (the server's
  // own description path, older exports, and the tests). It is no longer the
  // first choice for a live turn.
  const memo = learnedDialect(providerId, agent?.model, agent?.id);
  if (memo && BY_ID.has(memo)) { bumpTelemetry('memoHits'); return memo; }
  bumpTelemetry('memoMisses');
  return autoProtocol(providerId, agent?.model, family);
}

// --- Learned tool dialect (Config → Harness / Dialect) ---

function dialectMemoEnabled() {
  return (store.get('settings') || {}).toolDialectMemo !== false;
}

/** Negative memo: deprioritize a dialect after repeated parse fails. ON by default. */
export function dialectNegMemoEnabled() {
  return (store.get('settings') || {}).dialectNegMemo !== false;
}

/** Cold-start hint: name another agent's dialect without applying it. ON by default. */
export function dialectColdHintEnabled() {
  return (store.get('settings') || {}).dialectColdHint !== false;
}

/** Durable lock: { on, need, evict }. OFF by default — single-ok locks. */
export function dialectDurableSettings() {
  const raw = (store.get('settings') || {}).dialectDurable || {};
  const need = Math.max(2, Math.min(9, Math.floor(Number(raw.need) || 2)));
  const evict = Math.max(2, Math.min(9, Math.floor(Number(raw.evict) || 3)));
  return { on: raw.on === true, need, evict };
}

/** Drill-verdict gate: only remember training turns that semantically pass. OFF by default. */
export function dialectDrillGateEnabled() {
  return (store.get('settings') || {}).dialectDrillGate === true;
}

/** Clone inherit: copying an agent copies its memo entries. OFF by default. */
export function dialectCloneInheritEnabled() {
  return (store.get('settings') || {}).dialectCloneInherit === true;
}

/** Telemetry: count memo hits/misses/remembers. ON by default. */
export function dialectTelemetryEnabled() {
  return (store.get('settings') || {}).dialectTelemetry !== false;
}

function bumpTelemetry(key) {
  if (!dialectTelemetryEnabled()) return;
  try {
    const s = store.get('settings') || {};
    const stats = { memoHits: 0, memoMisses: 0, remembers: 0, ...(s.dialectTelemetryStats || {}) };
    if (key in stats) stats[key] = (Number(stats[key]) || 0) + 1;
    store.set('settings.dialectTelemetryStats', stats);
  } catch { /* counting never breaks a turn */ }
}

/** The provider+model slot, the harness-wide memory the app had before. */
function providerMemoKey(provider, model) {
  const p = String(provider || '').trim().toLowerCase();
  const m = String(model || '').trim().toLowerCase();
  return (p || m) ? `${p}::${m}` : '';
}

/**
 * The memo key: the AGENT first, then the provider+model it was learned on.
 *
 * Strictly per agent: one agent's syntax never answers for another, because
 * the tool set and prompt that made a syntax work are theirs. A lookup
 * without an agent uses the provider slot, so the remembered syntax is
 * still available to a caller that only knows the model. Legacy shared
 * entries already stored stay listed until forgotten, but are never
 * consulted for an agent turn and never rewritten by one.
 */
function dialectMemoKey(provider, model, agentId) {
  const p = providerMemoKey(provider, model);
  if (!p) return '';
  const a = String(agentId || '').trim();
  return a ? `${a}::${p}` : p;
}

/** The dialect this agent executed (no cross-agent fallback). */
export function learnedDialect(provider, model, agentId) {
  if (!dialectMemoEnabled()) return '';
  const map = (store.get('settings') || {}).toolDialectMap || {};
  const key = agentId
    ? dialectMemoKey(provider, model, agentId)
    : providerMemoKey(provider, model);
  const memo = key ? map[key] : '';
  return memo && BY_ID.has(memo) ? memo : '';
}

/**
 * Remember that `dialect` produced calls that EXECUTED successfully. Call this
 * only after the tool results come back ok -- a reply that merely parsed (wrong
 * args, bad path, denied) must not be remembered, or one fluke parse poisons
 * every future turn.
 *
 * Strictly per agent: an agentId writes only its own slot, never the shared
 * provider+model slot, so one agent's success cannot rewrite another's
 * starting dialect. A write without an agentId keeps the shared slot for
 * callers that only know the model.
 */
export function rememberDialect(provider, model, dialect, agentId) {
  if (!dialectMemoEnabled()) return;
  const d = String(dialect || '').trim().toLowerCase();
  if (!BY_ID.has(d)) return;
  const key = agentId
    ? dialectMemoKey(provider, model, agentId)
    : providerMemoKey(provider, model);
  if (!key) return;
  const settings = store.get('settings') || {};
  // Durable lock (Harness / Dialect, OFF by default): the same dialect must
  // prove itself `need` consecutive times before it is stored. Streaks are
  // per memo key + dialect, so alternating dialects never accumulate.
  const durable = dialectDurableSettings();
  if (durable.on && key) {
    const streakKey = `${key}::${d}`;
    const streaks = { ...((settings.dialectMemoStreaks) || {}) };
    const n = (Number(streaks[streakKey]) || 0) + 1;
    if (n < durable.need) {
      streaks[streakKey] = n;
      store.set('settings.dialectMemoStreaks', streaks);
      try { persistence.set('settings', store.get('settings')); } catch { /* best effort */ }
      return;
    }
    delete streaks[streakKey];
    store.set('settings.dialectMemoStreaks', streaks);
  }
  const map = { ...(settings.toolDialectMap || {}) };
  if (map[key] === d) { bumpTelemetry('remembers'); return; }
  map[key] = d;
  // A stored success clears that key's failure counters and negative memo.
  const fails = { ...((store.get('settings') || {}).dialectMemoFails || {}) };
  let failsTouched = false;
  for (const k of Object.keys(fails)) {
    if (k === key || k.startsWith(key + '::')) { delete fails[k]; failsTouched = true; }
  }
  const neg = { ...((store.get('settings') || {}).toolDialectNegMap || {}) };
  let negTouched = false;
  for (const k of Object.keys(neg)) {
    if (k === key || k.startsWith(key + '::')) { delete neg[k]; negTouched = true; }
  }
  store.set('settings.toolDialectMap', map);
  if (failsTouched) store.set('settings.dialectMemoFails', fails);
  if (negTouched) store.set('settings.toolDialectNegMap', neg);
  bumpTelemetry('remembers');
  try { persistence.set('settings', store.get('settings')); } catch { /* best effort */ }
}

/**
 * Record that `dialect` FAILED to parse for this agent. After `evict`
 * consecutive fails the stored memo for that key is dropped, so a stale
 * memo cannot pin an agent to a dead syntax. Never writes a memo.
 */
export function recordDialectFail(provider, model, dialect, agentId) {
  if (!dialectNegMemoEnabled()) return '';
  const d = String(dialect || '').trim().toLowerCase();
  if (!BY_ID.has(d)) return '';
  const key = agentId
    ? dialectMemoKey(provider, model, agentId)
    : providerMemoKey(provider, model);
  if (!key) return '';
  const settings = store.get('settings') || {};
  const neg = { ...((settings.toolDialectNegMap) || {}) };
  const negKey = `${key}::${d}`;
  neg[negKey] = (Number(neg[negKey]) || 0) + 1;
  store.set('settings.toolDialectNegMap', neg);
  const fails = { ...((settings.dialectMemoFails) || {}) };
  fails[key] = (Number(fails[key]) || 0) + 1;
  store.set('settings.dialectMemoFails', fails);
  try { persistence.set('settings', store.get('settings')); } catch { /* best effort */ }
  const { evict } = dialectDurableSettings();
  // Auto-evict only runs when the durable block is switched on; the negative
  // memo above already deprioritizes the dialect while it is off.
  if (dialectDurableSettings().on && (Number(fails[key]) || 0) >= evict) {
    return forgetDialect(provider, model, agentId);
  }
  return '';
}

/** How many times `dialect` has failed for this memo key (negative memo). */
export function dialectFailCount(provider, model, dialect, agentId) {
  if (!dialectNegMemoEnabled()) return 0;
  const d = String(dialect || '').trim().toLowerCase();
  const key = agentId
    ? dialectMemoKey(provider, model, agentId)
    : providerMemoKey(provider, model);
  if (!key || !d) return 0;
  const neg = (store.get('settings') || {}).toolDialectNegMap || {};
  return Number(neg[`${key}::${d}`]) || 0;
}

/**
 * Cold-start hint: another agent's dialect on the same provider+model, for
 * display only. Never consulted by toolProtocolFor and never written — the
 * new agent still starts from the heuristic and must earn its own memo.
 */
export function coldStartHintFor(provider, model, agentId) {
  if (!dialectColdHintEnabled()) return '';
  if (learnedDialect(provider, model, agentId)) return '';
  const slot = providerMemoKey(provider, model);
  if (!slot) return '';
  const map = (store.get('settings') || {}).toolDialectMap || {};
  for (const [key, dialect] of Object.entries(map)) {
    const d = String(dialect || '').toLowerCase();
    if (!BY_ID.has(d)) continue;
    const parts = String(key).split('::');
    if (parts.length < 3) continue;
    const rest = parts.slice(1).join('::');
    if (rest !== slot) continue;
    if (agentId && parts[0] === String(agentId)) continue;
    return d;
  }
  return '';
}

/** Copy one agent's memo entries onto a new agent id. No-op unless enabled. */
export function copyDialectMemo(srcAgentId, dstAgentId) {
  const src = String(srcAgentId || '').trim();
  const dst = String(dstAgentId || '').trim();
  if (!src || !dst || src === dst) return 0;
  if (!dialectCloneInheritEnabled()) return 0;
  const settings = store.get('settings') || {};
  const map = { ...(settings.toolDialectMap || {}) };
  let n = 0;
  for (const [key, dialect] of Object.entries(map)) {
    const parts = String(key).split('::');
    if (parts.length < 3 || parts[0] !== src) continue;
    const next = [dst, ...parts.slice(1)].join('::');
    if (!(next in map)) { map[next] = dialect; n++; }
  }
  if (!n) return 0;
  store.set('settings.toolDialectMap', map);
  try { persistence.set('settings', store.get('settings')); } catch { /* best effort */ }
  return n;
}

/**
 * Drop the remembered dialect for this agent (or the shared slot when no
 * agent is given), and return the dialect that was removed ('' when none).
 *
 * Strictly per agent: forgetting one agent never clears another agent's
 * entry, nor the shared slot other callers may still read.
 *
 * Deliberately NOT gated by the Harness switch: turning the memo off must not
 * strand entries the operator can no longer clear. Forgetting is always
 * allowed, and the return value lets the caller say whether anything was
 * actually dropped.
 */
export function forgetDialect(provider, model, agentId) {
  const key = agentId
    ? dialectMemoKey(provider, model, agentId)
    : providerMemoKey(provider, model);
  if (!key) return '';
  const settings = store.get('settings') || {};
  const map = { ...(settings.toolDialectMap || {}) };
  if (!(key in map)) return '';
  const removed = map[key] || '';
  if (!removed) return '';
  delete map[key];
  store.set('settings.toolDialectMap', map);
  try { persistence.set('settings', store.get('settings')); } catch { /* best effort */ }
  return removed;
}

/**
 * Where the resolved memo came from: 'agent' when this agent earned its own
 * entry, 'shared' for a model-level lookup without an agent, '' when nothing
 * is remembered (or the memo is switched off).
 */
export function memoProvenance(provider, model, agentId) {
  if (!dialectMemoEnabled()) return '';
  const map = (store.get('settings') || {}).toolDialectMap || {};
  if (agentId) {
    const own = dialectMemoKey(provider, model, agentId);
    return own && map[own] && BY_ID.has(map[own]) ? 'agent' : '';
  }
  const shared = providerMemoKey(provider, model);
  return shared && map[shared] && BY_ID.has(map[shared]) ? 'shared' : '';
}

/**
 * Every stored memo as `{ key, agentId, provider, model, dialect, kind }`.
 *
 * `kind` is 'agent' for a per-agent entry and 'shared' for a provider+model
 * slot. Callers group by `agentId`: the agent id is the stable handle —
 * provider and model strings can be retyped, relayed or aliased, but an
 * agent id never changes out from under its memo. Shapes this module never
 * writes are skipped, never deleted.
 *
 * Deliberately NOT gated by the Harness switch: a switched-off memo is still
 * stored, still listed, and still forgettable.
 */
export function listDialectMemos() {
  const map = (store.get('settings') || {}).toolDialectMap || {};
  const out = [];
  for (const [key, dialect] of Object.entries(map)) {
    const d = String(dialect || '').toLowerCase();
    if (!BY_ID.has(d)) continue;
    const parts = String(key).split('::');
    if (parts.length >= 3) {
      out.push({
        key,
        agentId: parts[0],
        provider: parts[1],
        model: parts.slice(2).join('::'),
        dialect: d,
        kind: 'agent',
      });
    } else if (parts.length === 2) {
      out.push({ key, agentId: '', provider: parts[0], model: parts[1], dialect: d, kind: 'shared' });
    }
  }
  return out;
}

const LEARNED_CONTEXT_KEY = 'settings.contextLimits';

/**
 * A context window this app was TOLD by the runner, or null.
 *
 * The static table guesses the size from the model NAME, and a name cannot know
 * how the model was loaded: an 8k LM Studio session serving `nemotron-...`
 * matched the table's 131072, was handed 8,836 tokens, and refused with 400
 * "exceeds the available context size" on every turn. What the runner says wins
 * over what the name suggests.
 */
function hostKey(endpoint) {
  try { return String(new URL(String(endpoint)).host || '').toLowerCase(); } catch { return ''; }
}

export function learnedContextLimit(model, endpoint) {
  const key = String(model || '').toLowerCase();
  if (!key) return null;
  try {
    const map = store.get(LEARNED_CONTEXT_KEY) || {};
    const host = hostKey(endpoint);
    // Host+model first: the SAME model on a big cloud provider must not inherit
    // the 8k an LM Studio session reported. Model-only entries are the older
    // shape and still answer when no host was given or none was recorded.
    const scoped = host ? map[`${host}|${key}`] : undefined;
    const raw = scoped !== undefined ? scoped : map[key];
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

/**
 * Remember a real window for this model, so the budgets stop guessing.
 *
 * Scoped by the endpoint's host when one is known: a runner's load settings are
 * a property of THAT runner, not of the model's name.
 */
export function rememberContextLimit(model, limit, endpoint) {
  const key = String(model || '').toLowerCase();
  const n = Number(limit);
  if (!key || !Number.isFinite(n) || n < 256) return;
  try {
    const host = hostKey(endpoint);
    const slot = host ? `${host}|${key}` : key;
    const map = { ...(store.get(LEARNED_CONTEXT_KEY) || {}) };
    if (map[slot] === n) return;
    map[slot] = n;
    store.set(LEARNED_CONTEXT_KEY, map);
    persistence.set('settings', store.get('settings'));
  } catch { /* a budget hint is never worth breaking a turn over */ }
}

/** Known context window for a model id, or null. Host-scoped when given. */
export function contextLimitFor(model, endpoint) {
  const learned = learnedContextLimit(model, endpoint);
  if (learned) return learned;
  const m = String(model || '').toLowerCase();
  for (const [sub, limit] of CONTEXT_LIMITS) {
    if (m.includes(sub)) return limit;
  }
  return null;
}

/**
 * The free-tier requests/minute for an endpoint host, or 20 when unknown.
 * 0 means "no pacing" (a local runner). Used by the rate governor only when
 * the operator has not set an explicit global limit.
 */
export function defaultRpmFor(endpoint) {
  const host = hostOf(endpoint);
  // A runner on this machine or the LAN has no quota to respect. Only
  // localhost/127.0.0.1 used to match, so an LM Studio box at 192.168.x.x was
  // paced at the generic 20/min and a local model that answers in 300ms
  // behaved like a throttled free tier.
  if (isLocalHost(host)) return 0;
  for (const [needle, rpm] of DEFAULT_RPM) {
    if (needle && host.includes(String(needle).toLowerCase())) return Number(rpm) || 0;
  }
  return 20;
}

/** Loopback, private, link-local or single-label: this box or the LAN. */
export function isLocalHost(host) {
  const h = String(host || '').toLowerCase().trim().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0') return true;
  if (h.endsWith('.local')) return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  // A single-label name ("workstation", "nas") can only be a LAN box.
  return !h.includes('.') && !/^[0-9.]+$/.test(h);
}

/** A one-line "what did we detect" string for hints and diagnostics. */
export function describeHarness(spec = {}) {
  const h = harnessFor(spec);
  return `${h.label} · ${protocolLabel(h.toolProtocol).replace(/ \(.*\)$/, '')}`;
}

/**
 * Text out of a body that keeps its answer in an `output` list instead of one
 * of the vendor shapes, e.g. {output:[{type:'message', content:'…'}], stats:{…}}.
 *
 * Some local runners answer like this. Nothing recognised the shape, so the
 * reply fell through to the raw-body fallback and the whole JSON envelope was
 * shown in chat as the agent's message.
 *
 * @param {object} data   decoded body
 * @param {string[]} kinds block types to read; empty reads every block
 * @returns {string|null} the text, or null when there is no output list
 */
export function outputText(data, kinds = ['message', 'output_text', 'text']) {
  const blocks = data && Array.isArray(data.output) ? data.output : null;
  if (!blocks) return null;
  const pieces = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const type = String(block.type ?? 'message');
    if (kinds && kinds.length && !kinds.includes(type)) continue;
    let text = block.content ?? block.text ?? '';
    if (Array.isArray(text)) {
      // Inside one block the fragments are a single stream of text.
      text = text.map(part => {
        if (typeof part === 'string') return part;
        return part && typeof part.text === 'string' ? part.text : '';
      }).join('');
    }
    if (typeof text === 'string' && text !== '') pieces.push(text);
  }
  // Separate blocks are separate thoughts; keep the break the author wrote.
  return pieces.length ? pieces.join('\n\n') : null;
}

/** Token counts from that envelope's `stats` block, or null. */
export function outputUsage(data) {
  const s = data && data.stats && typeof data.stats === 'object' ? data.stats : null;
  if (!s) return null;
  const p = Number(s.input_tokens);
  const c = Number(s.total_output_tokens ?? s.output_tokens);
  if (!Number.isFinite(p) && !Number.isFinite(c)) return null;
  const prompt = Number.isFinite(p) ? p : 0;
  const completion = Number.isFinite(c) ? c : 0;
  return { prompt, completion, total: prompt + completion };
}
