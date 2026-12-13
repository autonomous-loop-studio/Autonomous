/*
 * Copyright 2026 M. Bryce Hudson
 * SPDX-License-Identifier: Apache-2.0
 */

// toolInstructions tests -- what the model is TOLD about calling tools.
//
// Usage: node tests/js/toolInstructions.test.mjs
//
// The narration nudge in chat.js (a second request saying "that reply contained
// no tool call") exists because a model sometimes describes a call instead of
// sending one. These assertions pin the instruction that is meant to stop that
// happening in the first place, and that the wrong/right example is written in
// the dialect the model is actually being taught.

import { toolInstructions, toolsForAgent } from '../../ui/js/tools.js';

let pass = 0, fail = 0;
const errors = [];
const ok = (cond, name) => { if (cond) pass++; else { fail++; errors.push('FAIL: ' + name); } };

console.log('toolInstructions tests');
console.log('-'.repeat(60));

// The ticked boxes are the whole list. A preset must not narrow it, because an
// agent with every box ticked used to lose show_find and show_url.
const tickedAgent = toolsForAgent({
  tools: ['read_file', 'write_file', 'list_dir', 'browser_open', 'window_open',
    'show_file', 'show_command', 'show_find', 'show_url'],
});
ok(tickedAgent.includes('read_file') && tickedAgent.includes('write_file'),
  'every ticked everyday tool is kept');
ok(tickedAgent.includes('browser_open') && tickedAgent.includes('window_open'),
  'a ticked optional feature tool is kept');
for (const t of ['show_file', 'show_command', 'show_find', 'show_url']) {
  ok(tickedAgent.includes(t), 'ticked show tool is kept: ' + t);
}
ok(['remember', 'recall', 'share', 'adopt'].every(t => tickedAgent.includes(t)),
  'memory tools ride along with the ticked list');

const presetAgent = toolsForAgent({
  tools: ['read_file', 'show_find', 'show_url'],
  toolPreset: 'core',
});
ok(presetAgent.includes('show_find') && presetAgent.includes('show_url'),
  'a stored core preset no longer narrows the list');
ok(!presetAgent.includes('write_file') && !presetAgent.includes('exec'),
  'an unticked tool stays out of the list');

const display = toolInstructions(['show_file', 'show_command', 'show_find', 'show_url'], '', 'json', { compact: true });
for (const t of ['show_file', 'show_command', 'show_find', 'show_url']) {
  ok(display.includes(t), 'compact prompt lists ' + t);
}
ok(/END YOUR TURN/.test(display), 'compact prompt keeps the display-tool rule');
ok(display.includes('WHICH TOOL - show or read?'),
  'compact prompt carries the show-or-read routing rule');
ok(/a web page\s+-> show_url/.test(display),
  'compact prompt maps a page request to show_url');

const json = toolInstructions(['list_agents', 'think'], '', 'json');
const plain = toolInstructions(['list_agents'], '', 'plain');
const anthropic = toolInstructions(['list_agents'], '', 'anthropic');
const native = toolInstructions(['list_agents'], '', 'native');
const nativeApi = toolInstructions(['list_agents'], '', 'native-api');
const nativeDisplay = toolInstructions(['show_url', 'fetch_url', 'list_agents'], '', 'native-api', { compact: true });

// --- narrating a call is named as a failure, not discouraged in passing -------
ok(/SAYING you will use a tool is not using it/.test(json),
  'json: narrating a call is named outright');
ok(/turn ends with that sentence as your answer/.test(json),
  'json: the consequence is stated');
ok(/There is no later step where the\s+harness acts on an intention/.test(json),
  'json: says the harness never acts on an intention');
ok(/never announce/.test(json), 'json: the announce rule is still present');

// --- a wrong/right pair, and in the dialect being taught ---------------------
ok(/Wrong:/.test(json) && /Right:/.test(json), 'json: a wrong/right pair is shown');
ok(json.includes('{"tool":"list_agents"}'), 'json: the right example is the json dialect');
ok(native.includes('<|tool_call|>{"tool":"list_agents"}<|/tool_call|>'),
  'native: the right example is the native dialect');
ok(anthropic.includes('<invoke name="list_agents">'),
  'anthropic: the right example is the xml dialect');
ok(plain.includes('{"tool":"list_agents"}'), 'plain: the right example stays bare json');

// --- an example can execute, so say so ---------------------------------------
ok(/is scanned for\s+calls/.test(json), 'json: warns that a described call can execute');

// --- native-schema mode gets the same rule, without a competing syntax -------
ok(/never announce|Never announce/.test(nativeApi), 'native-api: the announce rule is present');
ok(!/Wrong:/.test(nativeApi), 'native-api: no prompt-dialect example is mixed in');
ok(nativeDisplay.includes('WHICH TOOL - show or read?'),
  'native-api: the show-or-read rule travels with the schemas');
ok(/a web page\s+-> show_url/.test(nativeDisplay),
  'native-api: maps a page request to show_url');
ok(!nativeApi.includes('WHICH TOOL'), 'native-api: no routing block without a display tool');
ok((nativeApi.match(/<\|tool_call\|>/g) || []).length === 1 && /do not print/.test(nativeApi),
  'native-api: names the tag once, only to forbid it');

// --- think is called, not discussed ------------------------------------------
ok(/do not write about using it/.test(json), 'think: says to call it rather than describe it');

// --- nothing to teach, nothing said ------------------------------------------
ok(toolInstructions([], '', 'json') === '', 'no tools means no instructions');

console.log('-'.repeat(60));
console.log(`${pass} passed, ${fail} failed`);
for (const e of errors) console.log('  ' + e);
process.exit(fail ? 1 : 0);
