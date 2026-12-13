/*
 * Copyright 2026 M. Bryce Hudson
 * SPDX-License-Identifier: Apache-2.0
 */

// Blind-drill tests: the measurement drill must not hand over the answer.
//
// Usage: node tests/js/blindDrill.test.mjs
//
// The guided drills name the tool and print the exact call. A clean pass there
// proves the model can copy. Blind mode exists to test the other skill, so
// these assertions are about what the prompt does NOT contain as much as what
// it does.

import { readFileSync } from 'node:fs';
const version = /APP_VERSION\s*=\s*(\d+)/.exec(
  readFileSync(new URL('../../ui/js/store.js', import.meta.url), 'utf8'),
)?.[1];
const { store } = await import(`../../ui/js/store.js?v=${version}`);
const {
  trainingDifficulty, trainingTasksFor, trainingChecksFor, trainingBlockFor,
  trainingTaskExample, trainingForcedChoiceEnabled, trainingDifficultyLabel,
  TRAINING_TASKS_BLIND, DRILL_CHECKS_BLIND, drillVerdict, trainingFileFor,
} = await import(`../../ui/js/training.js?v=${version}`);

let pass = 0, fail = 0;
const errors = [];
const ok = (cond, name) => { if (cond) pass++; else { fail++; errors.push('FAIL: ' + name); } };
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b),
  `${name} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);

console.log('blindDrill tests');
console.log('-'.repeat(60));

const agent = { id: 'blind-test', name: 'Blind Test', provider: 'ollama', model: 'qwen' };

// --- the table -------------------------------------------------------------
eq(trainingDifficulty({ difficulty: 'blind' }), 'blind', 'blind is a real difficulty');
eq(trainingDifficultyLabel('blind'), 'Blind', 'and it has a human label');
eq(trainingTasksFor('blind').length, 10, 'ten outcome-only steps');
eq(trainingChecksFor('blind').length, TRAINING_TASKS_BLIND.length, 'one check per step');
eq(DRILL_CHECKS_BLIND.length, TRAINING_TASKS_BLIND.length, 'the check table is aligned');

// --- the prompt ------------------------------------------------------------
store.set('settings', {
  ...(store.get('settings') || {}),
  trainingMode: { active: true, difficulty: 'blind', pass: 1 },
});
store.set('trainingVerdicts', {});
const block = trainingBlockFor(agent);
ok(block.includes('BLIND drill'), 'the block names the mode');
ok(!/Exact call:/i.test(block), 'no exact call is printed');
ok(!/\bwrite_file:/i.test(block), 'no step is prefixed with a tool name');
ok(!/next is step \d+ \([a-z_]+\)/i.test(block), 'the position line names no tool');
ok(block.includes('drill 2 passed'), 'the steps still describe the work');
ok(block.includes('Choose the tool yourself'), 'the rule says the choice is the model\'s');
ok(block.includes('YOUR FILE FOR THIS PASS'), 'the pass file is still named');
ok(!block.includes('{"tool"'), 'no copyable call object is in the step list');
ok(block.includes('Choose the tool yourself'), 'the choice rule is stated even before a step is recorded');

// A guided drill still carries its card: the blind mode did not remove it.
store.set('settings', {
  ...(store.get('settings') || {}),
  trainingMode: { active: true, difficulty: 'hard', pass: 1 },
});
// A guided card is printed for the recorded position: a fresh pass has no
// position yet, so seed one before asking for the prompt.
store.set('trainingVerdicts', { [agent.id]: { step: 0, failures: 0, complete: false } });
const guided = trainingBlockFor(agent);
ok(/Exact call:/i.test(guided), 'the guided drill still gives the exact call');

// --- the card and the force ------------------------------------------------
eq(trainingTaskExample(TRAINING_TASKS_BLIND[1], agent, 'blind'), '',
  'blind mode returns no example card');
eq(trainingForcedChoiceEnabled({ difficulty: 'blind' }), false,
  'blind mode does not force the awaited tool');
eq(trainingForcedChoiceEnabled({ difficulty: 'hard' }), true,
  'guided mode still forces it');

// --- grading --------------------------------------------------------------
// A clean blind pass, in the order the table asks for. The verdict grades the
// artefacts, so a model that chose each tool itself passes.
const file = trainingFileFor(agent, 'blind', 1);
const call = (tool, arg, result) => ({ tool, arg, status: 'ok', result, ms: 1 });
const history = [
  call('think', { note: 'start' }, 'ok'),
  call('write_file', { path: file, content: 'training' }, `wrote ${file}`),
  call('read_file', { path: file }, `1 training`),
  call('edit_file', { path: file, old_string: 'training', new_string: 'training\ndrill 2 passed' }, 'replaced 1'),
  call('grep_code', { pattern: 'drill 2 passed' }, `${file}:2:drill 2 passed`),
  call('list_dir', { path: 'training' }, `${file} 24 bytes`),
  call('glob_files', { pattern: 'training/*' }, file),
  call('exec', { argv: ['echo', 'training'] }, 'training'),
  call('show_file', { path: file }, `1 training\n2 drill 2 passed`),
  call('todo_write', { todos: [] }, 'complete'),
];
const verdict = drillVerdict(history, (n) => trainingFileFor(agent, 'blind', n), 'blind');
ok(verdict.complete, 'the blind pass completes on the right artefacts');
ok(verdict.clean, 'and it is clean');
ok(verdict.step === 10, 'all ten steps advanced');

console.log('-'.repeat(60));
console.log(`${pass} passed, ${fail} failed`);
for (const e of errors) console.log('  ' + e);
process.exit(fail ? 1 : 0);
