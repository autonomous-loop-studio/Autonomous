#!/usr/bin/env node
/*
 * Copyright 2026 M. Bryce Hudson
 * SPDX-License-Identifier: Apache-2.0
 */

// eval-run -- a repeatable scorecard for the harness.
//
// Usage:
//   node tools/eval-run.mjs --model qwen3:8b --endpoint http://127.0.0.1:11434/v1/chat/completions
//   node tools/eval-run.mjs --model openai/gpt-4o-mini --key-env OPENROUTER_KEY --modes blind,hard
//   node tools/eval-run.mjs --base http://127.0.0.1:8080/router --model m --runs 3
//
// This runs the app's OWN drill runner, one mode at a time, and folds each
// run's summary into storage/evals/<timestamp>.json. It is the before/after
// instrument: run it before a harness change and after, on the same model and
// key, and compare clean pass rate, requests and tokens.
//
// `--modes blind` is the measurement that matters. Blind gives no tool name and
// no exact call (10 outcome-only steps), so a clean pass means the model chose
// the tools and built the arguments itself. `hard` is the guided tutorial; it
// is useful as a ceiling, not as a score of real ability.
//
// The model, endpoint and key are passed straight to drill-run.mjs. Nothing is
// printed except the model id and the score; the key is never echoed.
//
// Exit codes: 0 every requested run produced a scorecard, 1 a run crashed
// without one, 2 a configuration problem.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const argv = process.argv.slice(2);

function flag(name, fallback = '') {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const next = argv[i + 1];
  return next && !next.startsWith('--') ? next : 'true';
}
const has = name => argv.includes(`--${name}`);

if (has('help') || has('h')) {
  console.log(`Usage: node tools/eval-run.mjs --model MODEL [options]

  --model NAME          model id (required)
  --endpoint URL        OpenAI-compatible chat/completions endpoint
  --provider ID         provider row to read from storage/models.json
  --base URL            the running app (default: drill-run auto-detects)
  --key-env NAME        env var holding the key (default DRILL_API_KEY)
  --key-file PATH       file holding the key
  --modes LIST          comma list, default "blind" (blind,hard,easy,...)
  --runs N              repeat the whole suite N times (default 1)
  --timeout SEC         per request (default 180)
  --max-turns N         per pass (default 24)
  --out PATH            scorecard path (default storage/evals/<ts>.json)
  --json                print the scorecard as JSON

Runs the app's own drill runner. A failed pass is a result, not an error:
only a run that produces no scorecard at all exits 1.`);
  process.exit(0);
}

const model = String(flag('model', '')).trim();
if (!model) {
  console.error('eval-run: --model is required (a model id, e.g. qwen3:8b)');
  process.exit(2);
}
const modes = String(flag('modes', 'blind')).split(',').map(s => s.trim()).filter(Boolean);
if (!modes.length) {
  console.error('eval-run: --modes is empty');
  process.exit(2);
}
const runs = Math.max(1, Math.min(20, Number(flag('runs', '1')) || 1));
const timeout = Math.max(5, Math.floor(Number(flag('timeout', '180')) || 180));
const maxTurns = Math.max(1, Math.floor(Number(flag('max-turns', '24')) || 24));

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
// Both paths resolve against the repo, not the shell's cwd. The child runs
// with cwd: root, so a relative --out from another directory wrote where the
// parent could never read it.
const outPath = resolve(root, String(flag('out', '')).trim() || join('storage', 'evals', `${stamp}.json`));
const tmpDir = join(root, 'storage', 'evals', '.run');
try { mkdirSync(tmpDir, { recursive: true }); } catch { /* the runner will say so */ }

const scorecard = {
  kind: 'harness-eval',
  startedAt: new Date().toISOString(),
  model,
  endpoint: String(flag('endpoint', '')).trim(),
  provider: String(flag('provider', '')).trim(),
  modes,
  runs,
  results: [],
};

let crashed = false;
for (let run = 1; run <= runs; run++) {
  for (const mode of modes) {
    const summary = join(tmpDir, `${stamp}-${run}-${mode}.json`);
    const args = [
      join(root, 'drill-run.mjs'),
      '--mode', mode,
      '--model', model,
      '--timeout', String(timeout),
      '--max-turns', String(maxTurns),
      '--pass', '1',
      '--summary', summary,
    ];
    for (const name of ['endpoint', 'provider', 'base', 'key-env', 'key-file']) {
      const value = String(flag(name, '')).trim();
      if (value) args.push(`--${name}`, value);
    }
    if (has('no-transcript')) args.push('--no-transcript');

    process.stdout.write(`\n[run ${run}/${runs}] ${mode} · ${model}\n`);
    const res = spawnSync(process.execPath, args, {
      cwd: root,
      stdio: 'inherit',
      env: process.env,
    });
    const got = existsSync(summary) ? JSON.parse(readFileSync(summary, 'utf8')) : null;
    try { rmSync(summary, { force: true }); } catch { /* a leftover summary is harmless */ }
    if (!got) {
      crashed = true;
      scorecard.results.push({ run, mode, error: `drill-run exited ${res.status} without a summary` });
      continue;
    }
    scorecard.results.push({ run, mode, ...got });
  }
}

const byMode = {};
for (const r of scorecard.results) {
  if (r.error) continue;
  const b = byMode[r.mode] || (byMode[r.mode] = {
    runs: 0, clean: 0, complete: 0, requests: 0, calls: 0,
    promptTokens: 0, completionTokens: 0, durationMs: 0,
  });
  b.runs++;
  if (r.clean) b.clean++;
  if (r.complete) b.complete++;
  b.requests += Number(r.requests || 0);
  b.calls += Number(r.calls || 0);
  b.promptTokens += Number(r.promptTokens || 0);
  b.completionTokens += Number(r.completionTokens || 0);
  b.durationMs += Number(r.durationMs || 0);
}
for (const b of Object.values(byMode)) {
  b.cleanRate = b.runs ? Math.round((b.clean / b.runs) * 100) / 100 : 0;
  b.requestsPerRun = b.runs ? Math.round((b.requests / b.runs) * 100) / 100 : 0;
}
scorecard.byMode = byMode;
scorecard.finishedAt = new Date().toISOString();

try {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(scorecard, null, 2));
} catch (e) {
  console.error(`eval-run: could not write ${outPath}: ${e.message}`);
}

if (has('json')) {
  console.log(JSON.stringify(scorecard, null, 2));
} else {
  console.log('\n' + '='.repeat(72));
  console.log('Harness eval · ' + model);
  console.log('-'.repeat(72));
  if (!Object.keys(byMode).length) {
    console.log('No scorecards were produced.');
  } else {
    console.log('mode      runs  clean  complete  requests/run  tokens in/out');
    for (const [mode, b] of Object.entries(byMode)) {
      console.log(
        `${mode.padEnd(9)} ${String(b.runs).padStart(4)}  ${String(b.clean).padStart(5)}  `
        + `${String(b.complete).padStart(8)}  ${String(b.requestsPerRun).padStart(12)}  `
        + `${b.promptTokens}/${b.completionTokens}`
      );
    }
  }
  console.log('-'.repeat(72));
  console.log(`scorecard: ${outPath}`);
  if (crashed) console.log('one or more runs produced no scorecard (see above)');
}
process.exit(crashed ? 1 : 0);
