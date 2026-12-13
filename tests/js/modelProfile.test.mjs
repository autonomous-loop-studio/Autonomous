/*
 * Copyright 2026 M. Bryce Hudson
 * SPDX-License-Identifier: Apache-2.0
 */

// Model-profile tests: the record that replaces a per-agent dialect label.
//
// Usage: node tests/js/modelProfile.test.mjs
//
// The profile is keyed by family + model + tool-set hash. Two agents on one
// model share it, a schema change invalidates its examples, and a preference
// needs two successful turns before it is believed.

import { readFileSync } from 'node:fs';
const version = /APP_VERSION\s*=\s*(\d+)/.exec(
  readFileSync(new URL('../../ui/js/store.js', import.meta.url), 'utf8'),
)?.[1];
const { store } = await import(`../../ui/js/store.js?v=${version}`);
const {
  schemaHashFor, profileKeyFor, recordModelCall, recordDialectOutcome,
  preferredDialectFor, recordNativeOutcome, nativeStateFor, recordToolOutcome,
  exemplarsFor, migrateLegacyDialect, getModelProfile, forgetModelProfile,
} = await import(`../../ui/js/modelProfile.js?v=${version}`);

let pass = 0, fail = 0;
const errors = [];
const ok = (cond, name) => { if (cond) pass++; else { fail++; errors.push('FAIL: ' + name); } };
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b),
  `${name} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);

console.log('modelProfile tests');
console.log('-'.repeat(60));

store.set('settings', {
  ...(store.get('settings') || {}),
  modelProfiles: {},
  toolDialectMap: {},
});

const H1 = schemaHashFor(['read_file', 'exec', 'write_file']);
const H2 = schemaHashFor(['read_file', 'exec']);
const FAM = 'ollama';
const MODEL = 'Qwen3-Test';

// --- the key ---------------------------------------------------------------
ok(H1 !== H2, 'different tool sets hash differently');
eq(schemaHashFor(['write_file', 'exec', 'read_file']), H1, 'tool order does not change the hash');
eq(profileKeyFor(FAM, MODEL, H1), 'ollama::qwen3-test::' + H1, 'the key is family + lowercase model + schema');
eq(getModelProfile(FAM, MODEL, H1), null, 'no history means no profile');

// --- calls ----------------------------------------------------------------
recordModelCall({ family: FAM, model: MODEL, schemaHash: H1, native: false, parseFail: true, promptTokens: 100, completionTokens: 10 });
recordModelCall({ family: FAM, model: MODEL, schemaHash: H1, native: false, promptTokens: 120, completionTokens: 20 });
const p1 = getModelProfile(FAM, MODEL, H1);
eq(p1.calls, 2, 'two calls counted');
eq(p1.parseFails, 1, 'one parse failure counted');
eq(p1.promptTokens, 220, 'tokens add up');
ok(p1.updatedAt > 0, 'the profile carries a last-seen time');

// --- a dialect needs proof -------------------------------------------------
eq(preferredDialectFor(FAM, MODEL, H1), '', 'one success is not enough to prefer a dialect');
recordDialectOutcome(FAM, MODEL, H1, 'json', true);
eq(preferredDialectFor(FAM, MODEL, H1), '', 'still one ok');
recordDialectOutcome(FAM, MODEL, H1, 'json', true);
eq(preferredDialectFor(FAM, MODEL, H1), 'json', 'two ok turns make it the default');
recordDialectOutcome(FAM, MODEL, H1, 'json', false);
recordDialectOutcome(FAM, MODEL, H1, 'json', false);
recordDialectOutcome(FAM, MODEL, H1, 'json', false);
eq(preferredDialectFor(FAM, MODEL, H1), '', 'repeated failures release the lock');
recordDialectOutcome(FAM, MODEL, H1, 'plain', true);
eq(preferredDialectFor(FAM, MODEL, H1), '', 'one unrelated plain success does not replace json');
recordDialectOutcome(FAM, MODEL, H1, 'plain', true);
eq(preferredDialectFor(FAM, MODEL, H1), 'plain', 'each shape earns its own lock');

// --- native is a capability, not a preference ------------------------------
eq(nativeStateFor(FAM, MODEL, H1), 'unknown', 'native starts unknown');
recordNativeOutcome(FAM, MODEL, H1, 'ignored');
eq(nativeStateFor(FAM, MODEL, H1), 'unknown', 'one ignored turn is not proof');
recordNativeOutcome(FAM, MODEL, H1, 'ignored');
eq(nativeStateFor(FAM, MODEL, H1), 'ignored', 'two ignored turns stop offering schemas');
recordNativeOutcome(FAM, MODEL, H1, 'works');
eq(nativeStateFor(FAM, MODEL, H1), 'works', 'a real native call wins');
recordNativeOutcome(FAM, MODEL, H1, 'rejected');
eq(nativeStateFor(FAM, MODEL, H1), 'works', 'one schema refusal does not undo a proven native call');
recordNativeOutcome(FAM, MODEL, H1, 'rejected');
eq(nativeStateFor(FAM, MODEL, H1), 'rejected', 'two refusals stop offering schemas');

// --- examples belong to the exact schema and dialect -----------------------
recordToolOutcome({
  family: FAM, model: MODEL, schemaHash: H1, dialect: 'json',
  tool: 'read_file', arg: { file_path: 'src/app.js', limit: 20 }, ok: true, teach: true,
});
const ex = exemplarsFor(FAM, MODEL, H1, 'json');
eq(ex.length, 1, 'one accepted call becomes one example');
eq(ex[0].tool, 'read_file', 'the example keeps the tool');
eq(ex[0].arg.file_path, 'src/app.js', 'and the real argument keys');
eq(exemplarsFor(FAM, MODEL, H1, 'native'), [], 'an example is not taught in another dialect');
eq(exemplarsFor(FAM, MODEL, H2, 'json'), [], 'a changed tool set drops the example');
recordToolOutcome({
  family: FAM, model: MODEL, schemaHash: H1, dialect: 'json',
  tool: 'exec', arg: { argv: ['echo', 'x'] }, ok: false, teach: true,
});
eq(exemplarsFor(FAM, MODEL, H1, 'json').length, 1, 'a failed call is never an example');
recordToolOutcome({
  family: FAM, model: MODEL, schemaHash: H1, dialect: 'json',
  tool: 'write_file', arg: { path: 'x', content: 'x'.repeat(2000) }, ok: true, teach: true,
});
const writeEx = exemplarsFor(FAM, MODEL, H1, 'json').find(e => e.tool === 'write_file');
ok(writeEx && String(writeEx.arg.content || '').length <= 81,
  'a huge value is clipped in the stored example, not copied whole');

// --- a profile is shared by model, not by agent ----------------------------
recordToolOutcome({
  family: FAM, model: MODEL, schemaHash: H1, dialect: 'json',
  tool: 'list_dir', arg: {}, ok: true, teach: true,
});
eq(exemplarsFor(FAM, MODEL, H1, 'json').length, 2, 'examples are capped at two by the prompt, four stored');
const sameModel = schemaHashFor(['read_file', 'exec', 'write_file']);
eq(preferredDialectFor(FAM, 'qwen3-test', sameModel), preferredDialectFor(FAM, MODEL, H1),
  'model ids are case-insensitive, so the same model shares one profile');

// --- forget ---------------------------------------------------------------
ok(forgetModelProfile(FAM, MODEL, H1), 'forget removes the profile');
eq(preferredDialectFor(FAM, MODEL, H1), '', 'and the next turn starts clean');

// --- migration ------------------------------------------------------------
store.set('settings', {
  ...(store.get('settings') || {}),
  modelProfiles: {},
  toolDialectMap: { 'agent-a::ollama::legacy-model': 'native' },
});
eq(preferredDialectFor(FAM, 'legacy-model', H2), '', 'nothing learned before migration');
ok(migrateLegacyDialect(FAM, 'legacy-model', H2, 'ollama', 'agent-b'),
  'a legacy per-agent memo seeds the shared profile');
eq(preferredDialectFor(FAM, 'legacy-model', H2), 'native', 'the migrated dialect is used');
ok(!migrateLegacyDialect(FAM, 'legacy-model', H2, 'ollama', 'agent-b'), 'migration runs once');

console.log('-'.repeat(60));
console.log(`${pass} passed, ${fail} failed`);
for (const e of errors) console.log('  ' + e);
process.exit(fail ? 1 : 0);
