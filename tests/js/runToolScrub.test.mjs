/*
 * Copyright 2026 M. Bryce Hudson
 * SPDX-License-Identifier: Apache-2.0
 */

// runTool scrub tests -- the runTool-level auto-rewrite of a wrong-pass
// drill file path to the pass in progress (approvals, reruns, direct calls).
//
// Usage: node tests/js/runToolScrub.test.mjs

import { readFileSync } from 'node:fs';
const version = /APP_VERSION\s*=\s*(\d+)/.exec(
  readFileSync(new URL('../../ui/js/store.js', import.meta.url), 'utf8'),
)?.[1];
if (!version) {
  console.error('runTool scrub tests\n' + '-'.repeat(60));
  console.error('Cannot read APP_VERSION from ui/js/store.js.');
  process.exit(1);
}

const { runTool, bindSandboxNow } =
  await import(`../../ui/js/tools.js?v=${version}`);
const { store } = await import(`../../ui/js/store.js?v=${version}`);
const trainingModule = await import(`../../ui/js/training.js?v=${version}`);
const { trainingFileNow } = trainingModule;

let pass = 0, fail = 0;
const errors = [];
const ok = (cond, name) => { if (cond) pass++; else { fail++; errors.push('FAIL: ' + name); } };
const eq = (a, b, name) => ok(a === b, `${name} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);

console.log('runTool scrub tests');
store.set('settings.autoApprove', true);
console.log('-'.repeat(60));

// --- training off: no scrub, path passes through untouched ------------------
{
  const prev = store.get('settings.trainingMode');
  store.set('settings.trainingMode', { active: false, startedAt: 0 });
  const captured = { path: null };
  const fakeApi = { sandbox: async (op, args) => { captured.path = args.path; return { bytes_written: 4, path: args.path }; } };
  bindSandboxNow(fakeApi);
  const out = await runTool('write_file', { path: 'training/foo-p2.txt', content: 'hi' }, 'hi', { agentId: 'agent_x', toolScope: ['write_file','read_file'] });
  ok(String(out).includes('wrote'), 'runTool runs the write');
  eq(captured.path, 'training/foo-p2.txt', 'training off leaves the path untouched');
  store.set('settings.trainingMode', prev);
}

// --- training on: wrong pass is rewritten to the current pass ---------------
{
  const prev = store.get('settings.trainingMode');
  store.set('settings.trainingMode', { active: true, startedAt: 7, difficulty: 'hard', pass: 1 });
  const agent = { id: 'agent_scrub_run' };
  store.set('agents', [agent]);
  const current = trainingFileNow(agent, 'hard');
  const wrong = current.replace(/-p1\.txt$/, '-p2.txt');
  const captured = { path: null };
  const fakeApi = { sandbox: async (op, args) => { captured.path = args.path; return { bytes_written: 4, path: args.path }; } };
  bindSandboxNow(fakeApi);
  const out = await runTool('write_file', { path: wrong, content: 'hi' }, 'hi', { agentId: agent.id, toolScope: ['write_file','read_file'] });
  ok(String(out).includes('wrote'), 'runTool runs the write');
  eq(captured.path, current, 'runTool rewrites the wrong pass to the current pass');
  store.set('settings.trainingMode', prev);
  store.set('agents', []);
}

// --- training on but no agent in ctx: no scrub, path passes through ---------
{
  const prev = store.get('settings.trainingMode');
  store.set('settings.trainingMode', { active: true, startedAt: 7, difficulty: 'hard', pass: 1 });
  const captured = { path: null };
  const fakeApi = { sandbox: async (op, args) => { captured.path = args.path; return { bytes_written: 4, path: args.path }; } };
  bindSandboxNow(fakeApi);
  const out = await runTool('write_file', { path: 'training/foo-p2.txt', content: 'hi' }, 'hi', { toolScope: ['write_file','read_file'] });
  ok(String(out).includes('wrote'), 'runTool runs the write');
  eq(captured.path, 'training/foo-p2.txt', 'no agent in ctx leaves the path untouched');
  store.set('settings.trainingMode', prev);
}

// --- edit_file is also scrubbed (sandbox str_replace) ---------------------
{
  const prev = store.get('settings.trainingMode');
  store.set('settings.trainingMode', { active: true, startedAt: 7, difficulty: 'hard', pass: 1 });
  const agent = { id: 'agent_scrub_edit' };
  store.set('agents', [agent]);
  const current = trainingFileNow(agent, 'hard');
  const wrong = current.replace(/-p1\.txt$/, '-p9.txt');
  const captured = { path: null };
  const fakeApi = { sandbox: async (op, args) => { captured.path = args.path; return { path: args.path, replaced: 1 }; } };
  bindSandboxNow(fakeApi);
  const out = await runTool('edit_file', { path: wrong, old_string: 'a', new_string: 'b' }, '', { agentId: agent.id, toolScope: ['edit_file','read_file'] });
  ok(String(out).includes('edited'), 'runTool runs the edit');
  eq(captured.path, current, 'runTool rewrites edit_file path to current pass');
  store.set('settings.trainingMode', prev);
  store.set('agents', []);
}

// --- a non-write tool is never scrubbed -------------------------------------
{
  const prev = store.get('settings.trainingMode');
  store.set('settings.trainingMode', { active: true, startedAt: 7, difficulty: 'hard', pass: 1 });
  const agent = { id: 'agent_scrub_nt' };
  store.set('agents', [agent]);
  const captured = { path: null };
  const fakeApi = { sandbox: async (op, args) => { captured.path = args.path; return { path: args.path, bytes: 2, content: 'hi' }; } };
  bindSandboxNow(fakeApi);
  await runTool('read_file', 'training/foo-p2.txt', '', { agentId: agent.id, toolScope: ['write_file','read_file'] });
  eq(captured.path, 'training/foo-p2.txt', 'read_file is not scrubbed');
  store.set('settings.trainingMode', prev);
  store.set('agents', []);
}

console.log('-'.repeat(60));
console.log(`${pass} passed, ${fail} failed`);
for (const e of errors) console.log('  ' + e);
process.exit(fail ? 1 : 0);
