/*
 * Copyright 2026 M. Bryce Hudson
 * SPDX-License-Identifier: Apache-2.0
 */

// ============================================
// MODEL-PROFILE.JS — what one model actually did here
// ============================================
//
// A dialect label is a guess with one sample behind it. This module keeps the
// record a harness can act on:
//
//   * capability facts: did API tool schemas work, get ignored, or get refused?
//   * the text dialect that actually executed (2 ok before it is preferred)
//   * accepted argument shapes, and up to two real accepted calls as examples
//   * counts, so one lucky turn cannot lock a model forever
//
// The key is the model and the API shape and the tool schema, NOT the agent:
// two agents on one model share what was learned, and a copied agent starts
// warm. A schema change makes the key different, so old examples cannot leak
// into a tool set that no longer has those tools.
//
// Stored in settings.modelProfiles (localStorage, mirrored by persistence) so
// it survives a reload and syncs like every other setting.

import { store } from './store.js?v=515';
import { persistence } from './persistence.js?v=515';

const MAX_PROFILES = 60;
const MAX_EXEMPLARS = 4;
const MAX_EXEMPLAR_CHARS = 700;
const PREFER_OK = 2;

function settings() {
  return store.get('settings') || {};
}

function saveSettings(next) {
  store.set('settings', next);
  try { persistence.set('settings', next); } catch { /* best effort */ }
}

function modelName(model) {
  return String(model || '').trim();
}

/**
 * A short, stable id for the tool set a call was made with.
 *
 * Names only: descriptions and examples change the prompt, but a model's
 * accepted call shape depends on which tools exist. Sorting makes the hash
 * independent of the order the panel lists them in.
 */
export function schemaHashFor(toolNames) {
  const names = Array.from(new Set((Array.isArray(toolNames) ? toolNames : [])
    .map(t => String(t || '').trim()).filter(Boolean))).sort();
  const text = `v1|${names.join(',')}`;
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export function profileKeyFor(family, model, schemaHash) {
  const f = String(family || 'openai').trim().toLowerCase() || 'openai';
  const m = modelName(model);
  if (!m) return '';
  return `${f}::${m.toLowerCase()}::${String(schemaHash || 'noschema')}`;
}

function blankProfile(family, model, schemaHash) {
  return {
    family: String(family || 'openai').toLowerCase(),
    model: modelName(model),
    schemaHash: String(schemaHash || 'noschema'),
    updatedAt: Date.now(),
    calls: 0,
    parseFails: 0,
    nativeCalls: 0,
    toolOk: 0,
    toolError: 0,
    promptTokens: 0,
    completionTokens: 0,
    native: { state: 'unknown', works: 0, ignored: 0, rejected: 0 },
    forcedChoice: 'unknown',
    dialect: { name: '', ok: 0, fail: 0 },
    dialects: {},
    exemplars: [],
    argKeys: {},
  };
}

/** The stored profile, or null when this model+schema has no history yet. */
export function getModelProfile(family, model, schemaHash) {
  const key = profileKeyFor(family, model, schemaHash);
  if (!key) return null;
  const map = settings().modelProfiles || {};
  const row = map[key];
  return row && typeof row === 'object' ? row : null;
}

function updateProfile(family, model, schemaHash, mutate) {
  const key = profileKeyFor(family, model, schemaHash);
  if (!key) return null;
  const map = { ...(settings().modelProfiles || {}) };
  const row = map[key] && typeof map[key] === 'object'
    ? { ...blankProfile(family, model, schemaHash), ...map[key] }
    : blankProfile(family, model, schemaHash);
  mutate(row);
  row.updatedAt = Date.now();
  row.native = { ...blankProfile('', '', '').native, ...(row.native || {}) };
  row.dialect = { ...blankProfile('', '', '').dialect, ...(row.dialect || {}) };
  row.dialects = { ...(row.dialects || {}) };
  map[key] = row;
  // Bound the map here: updateProfile is the only writer, so pruning in an
  // unused helper left every new model/schema pair in settings forever.
  const keys = Object.keys(map);
  if (keys.length > MAX_PROFILES) {
    keys.sort((a, b) => Number(map[b].updatedAt || 0) - Number(map[a].updatedAt || 0));
    for (const k of keys.slice(MAX_PROFILES)) delete map[k];
  }
  saveSettings({ ...settings(), modelProfiles: map });
  return row;
}

/** One model call: counts, tokens, and whether the reply parsed. */
export function recordModelCall({ family, model, schemaHash, native = false, parseFail = false, retries = 0, promptTokens = 0, completionTokens = 0 }) {
  return updateProfile(family, model, schemaHash, (row) => {
    row.calls = (Number(row.calls) || 0) + 1;
    if (native) row.nativeCalls = (Number(row.nativeCalls) || 0) + 1;
    if (parseFail) row.parseFails = (Number(row.parseFails) || 0) + 1;
    row.retries = (Number(row.retries) || 0) + Math.max(0, Number(retries) || 0);
    row.promptTokens = (Number(row.promptTokens) || 0) + Math.max(0, Number(promptTokens) || 0);
    row.completionTokens = (Number(row.completionTokens) || 0) + Math.max(0, Number(completionTokens) || 0);
  });
}

/** What the API tool schemas did on this model. */
export function recordNativeOutcome(family, model, schemaHash, outcome) {
  const state = String(outcome || '').toLowerCase();
  if (!['works', 'ignored', 'rejected'].includes(state)) return null;
  return updateProfile(family, model, schemaHash, (row) => {
    row.native = row.native || { state: 'unknown', works: 0, ignored: 0, rejected: 0 };
    row.native[state] = (Number(row.native[state]) || 0) + 1;
    // Two refusals, not one: a single 400 can be a bad model id or a transient
    // upstream quirk. Native stays on after the first, so a later successful
    // native turn can still record "works" and reset the state.
    if (state === 'rejected' && row.native.rejected >= 2) row.native.state = 'rejected';
    if (state === 'ignored' && row.native.ignored >= 2) row.native.state = 'ignored';
    if (state === 'works') row.native.state = 'works';
  });
}

export function nativeStateFor(family, model, schemaHash) {
  const row = getModelProfile(family, model, schemaHash);
  return (row && row.native && row.native.state) || 'unknown';
}

/** Record a text dialect that executed. Two ok turns make it the default. */
export function recordDialectOutcome(family, model, schemaHash, dialect, ok) {
  const d = String(dialect || '').trim().toLowerCase();
  if (!d) return null;
  return updateProfile(family, model, schemaHash, (row) => {
    row.dialects = { ...(row.dialects || {}) };
    // Migrate a profile written before per-dialect counts existed: seed the
    // old winner, not only when the new outcome happens to be the same shape.
    if (row.dialect && row.dialect.name && !row.dialects[row.dialect.name]) {
      row.dialects[row.dialect.name] = { ok: Number(row.dialect.ok) || 0, fail: Number(row.dialect.fail) || 0 };
    }
    const one = row.dialects[d] || { ok: 0, fail: 0 };
    if (ok) one.ok = (Number(one.ok) || 0) + 1;
    else one.fail = (Number(one.fail) || 0) + 1;
    row.dialects[d] = one;
    // Each shape is judged on its own record. Counting all shapes together let
    // one unrelated `plain` success replace two proven `json` successes.
    let best = '';
    let bestOk = 0;
    for (const [name, s] of Object.entries(row.dialects)) {
      if (s.ok >= PREFER_OK && s.ok > s.fail && s.ok > bestOk) {
        best = name;
        bestOk = s.ok;
      }
    }
    row.dialect = {
      name: best,
      ok: best ? Number(row.dialects[best].ok) || 0 : 0,
      fail: best ? Number(row.dialects[best].fail) || 0 : 0,
    };
  });
}

/** Whether a forced tool_choice is accepted by this runner. */
export function recordForcedChoice(family, model, schemaHash, works) {
  return updateProfile(family, model, schemaHash, (row) => {
    row.forcedChoice = works ? 'works' : 'rejected';
  });
}

export function preferredDialectFor(family, model, schemaHash) {
  const row = getModelProfile(family, model, schemaHash);
  const d = row && row.dialect && row.dialect.name ? String(row.dialect.name) : '';
  return ['plain', 'json', 'native', 'anthropic'].includes(d) ? d : '';
}

/**
 * One accepted tool call. `ok` calls may become examples; failed calls only
 * count, because a shape that was refused must never be taught back.
 */
export function recordToolOutcome({ family, model, schemaHash, dialect = 'json', tool, arg, ok = true, teach = true }) {
  const name = String(tool || '').trim();
  if (!name) return null;
  return updateProfile(family, model, schemaHash, (row) => {
    if (ok) row.toolOk = (Number(row.toolOk) || 0) + 1;
    else row.toolError = (Number(row.toolError) || 0) + 1;
    if (!ok || !teach) return;
    const keys = arg && typeof arg === 'object' && !Array.isArray(arg) ? Object.keys(arg) : [];
    if (keys.length) {
      row.argKeys = row.argKeys || {};
      row.argKeys[name] = row.argKeys[name] || {};
      for (const key of keys.slice(0, 12)) {
        row.argKeys[name][key] = (Number(row.argKeys[name][key]) || 0) + 1;
      }
    }
    const clean = exampleArg(arg);
    if (clean === null) return;
    const list = Array.isArray(row.exemplars) ? row.exemplars.slice() : [];
    const shape = JSON.stringify([name, clean]);
    const exists = list.some(e => JSON.stringify([e.tool, e.arg]) === shape && e.dialect === dialect);
    if (exists) return;
    list.push({ tool: name, arg: clean, dialect: String(dialect || 'json'), schemaHash: String(schemaHash || ''), at: Date.now() });
    // Keep the newest few, and at most one per identical call shape.
    row.exemplars = list.slice(-MAX_EXEMPLARS);
  });
}

/** A small, copyable argument object: real keys, hints in place of big values. */
function exampleArg(arg) {
  if (!arg || typeof arg !== 'object') return null;
  const trim = (value, depth) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') {
      const s = value.replace(/\s+/g, ' ').trim();
      if (!s) return '';
      return s.length > 80 ? `${s.slice(0, 77)}…` : s;
    }
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (depth > 3) return null;
    if (Array.isArray(value)) return value.slice(0, 5).map(v => trim(v, depth + 1));
    if (typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).slice(0, 10)) {
        const v = trim(value[key], depth + 1);
        if (v !== null) out[key] = v;
      }
      return out;
    }
    return null;
  };
  const out = trim(arg, 0);
  if (!out || typeof out !== 'object' || Array.isArray(out)) return null;
  if (JSON.stringify(out).length > MAX_EXEMPLAR_CHARS) return null;
  return out;
}

/** The examples that belong to this exact schema and dialect, newest first. */
export function exemplarsFor(family, model, schemaHash, dialect, limit = 2) {
  const row = getModelProfile(family, model, schemaHash);
  if (!row || !Array.isArray(row.exemplars)) return [];
  const want = String(dialect || '').toLowerCase();
  return row.exemplars
    .filter(e => e && String(e.schemaHash || '') === String(schemaHash || '')
      && (!want || String(e.dialect || '').toLowerCase() === want))
    .sort((a, b) => Number(b.at || 0) - Number(a.at || 0))
    .slice(0, Math.max(0, limit))
    .map(e => ({ tool: e.tool, arg: e.arg }));
}

/**
 * Seed a profile from the old per-agent dialect map, once.
 *
 * The old key held one label per agent::provider::model. The profile is shared
 * by model, so the first match is enough: it is the same proof, filed where
 * every agent on that model can use it. The old map is left untouched so a
 * rollback still reads it.
 */
export function migrateLegacyDialect(family, model, schemaHash, provider = '', agentId = '') {
  const m = modelName(model).toLowerCase();
  const p = String(provider || '').trim().toLowerCase();
  if (!m) return false;
  const map = settings().toolDialectMap || {};
  const wantAgent = String(agentId || '');
  let found = '';
  for (const [key, dialect] of Object.entries(map)) {
    const parts = String(key).split('::');
    if (parts.length < 2) continue;
    const gotModel = parts[parts.length - 1].toLowerCase();
    if (gotModel !== m) continue;
    if (p && parts.length >= 2 && parts[parts.length - 2].toLowerCase() !== p) continue;
    if (['plain', 'json', 'native', 'anthropic'].includes(String(dialect))) { found = String(dialect); break; }
  }
  if (!found) return false;
  const existing = getModelProfile(family, model, schemaHash);
  if (existing) return false;
  updateProfile(family, model, schemaHash, (row) => {
    row.dialect = { name: found, ok: PREFER_OK, fail: 0 };
    row.migratedFrom = 'toolDialectMap';
  });
  return true;
}

/** Forget one model+schema. The old map is not touched. */
export function forgetModelProfile(family, model, schemaHash) {
  const key = profileKeyFor(family, model, schemaHash);
  if (!key) return false;
  const map = { ...(settings().modelProfiles || {}) };
  if (!(key in map)) return false;
  delete map[key];
  saveSettings({ ...settings(), modelProfiles: map });
  return true;
}

/** A short line for Config / logs. */
export function describeProfile(family, model, schemaHash) {
  const row = getModelProfile(family, model, schemaHash);
  if (!row) return 'no history yet';
  const parts = [`${row.calls || 0} calls`];
  if (row.dialect && row.dialect.name) parts.push(`text: ${row.dialect.name} (${row.dialect.ok || 0} ok)`);
  if (row.native && row.native.state !== 'unknown') parts.push(`native: ${row.native.state}`);
  if (row.forcedChoice && row.forcedChoice !== 'unknown') parts.push(`forced choice: ${row.forcedChoice}`);
  return parts.join(' · ');
}

/** Every stored profile for this model, whatever tool set it was learned on. */
export function profilesForModel(family, model) {
  const f = String(family || 'openai').trim().toLowerCase() || 'openai';
  const m = modelName(model).toLowerCase();
  if (!m) return [];
  const prefix = `${f}::${m}::`;
  return Object.entries(settings().modelProfiles || {})
    .filter(([key]) => key.startsWith(prefix))
    .map(([, row]) => row)
    .filter(row => row && typeof row === 'object');
}

/** One line across every tool set, for the agent editor. */
export function describeModel(family, model) {
  const rows = profilesForModel(family, model);
  if (!rows.length) return 'no history yet';
  const calls = rows.reduce((n, r) => n + (Number(r.calls) || 0), 0);
  const parts = [`${rows.length} tool set${rows.length === 1 ? '' : 's'}`, `${calls} calls`];
  const names = [...new Set(rows.map(r => r.dialect && r.dialect.name).filter(Boolean))];
  if (names.length) parts.push(`text: ${names.join('/')}`);
  const native = [...new Set(rows.map(r => r.native && r.native.state).filter(s => s && s !== 'unknown'))];
  if (native.length) parts.push(`native: ${native.join('/')}`);
  return parts.join(' · ');
}

/** Forget every tool-set profile for one model. */
export function forgetModelProfiles(family, model) {
  const f = String(family || 'openai').trim().toLowerCase() || 'openai';
  const m = modelName(model).toLowerCase();
  if (!m) return 0;
  const prefix = `${f}::${m}::`;
  const map = { ...(settings().modelProfiles || {}) };
  let removed = 0;
  for (const key of Object.keys(map)) {
    if (key.startsWith(prefix)) { delete map[key]; removed++; }
  }
  if (removed) saveSettings({ ...settings(), modelProfiles: map });
  return removed;
}

export { MAX_PROFILES, MAX_EXEMPLARS };
