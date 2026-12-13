#!/usr/bin/env php
<?php
/*
 * Copyright 2026 M. Bryce Hudson
 * SPDX-License-Identifier: Apache-2.0
 */

// harness-report -- what the measurement log says per model.
//
// Usage:
//   php tools/harness-report.php
//   php tools/harness-report.php --model qwen
//   php tools/harness-report.php --json
//   php tools/harness-report.php --reset
//
// The report answers the question the drills cannot: where do requests go?
// It prints calls, the share that failed to parse, tool calls that errored,
// retries and requests per completed turn, grouped by API family and model.
//
// This tool reads storage/learn/events.jsonl. It sends no model request and
// needs no key. A missing file is not an error: it means nothing has run yet.

require_once __DIR__ . '/../autoload.php';

$args = array_slice($argv, 1);
$model = '';
$json = false;
$reset = false;
for ($i = 0; $i < count($args); $i++) {
    $arg = $args[$i];
    if ($arg === '--json') { $json = true; continue; }
    if ($arg === '--reset') { $reset = true; continue; }
    if ($arg === '--model') {
        $model = (string)($args[++$i] ?? '');
        continue;
    }
    if (preg_match('/^--model=(.+)$/', $arg, $m)) {
        $model = (string)$m[1];
        continue;
    }
    if ($arg === '--help' || $arg === '-h') {
        echo "Usage: php tools/harness-report.php [--model NAME] [--json] [--reset]\n";
        exit(0);
    }
    fwrite(STDERR, "Unknown argument: {$arg}\n");
    exit(2);
}

if ($reset) {
    Src\Learn::reset();
    echo "learn log cleared\n";
    exit(0);
}

$report = Src\Learn::report(['model' => $model]);

if ($json) {
    echo json_encode($report, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n";
    exit(0);
}

echo "Harness measurement report\n";
echo str_repeat('-', 92) . "\n";
if (!$report['events']) {
    echo "No events yet. Run a drill or a turn, then look again.\n";
    echo "Log: " . Src\Learn::file() . "\n";
    exit(0);
}

$header = sprintf(
    "%-34s %6s %7s %8s %7s %8s %10s %8s",
    'model', 'calls', 'native', 'parse', 'toolerr', 'retries', 'tok in/out', 'req/turn'
);
echo $header . "\n";
echo str_repeat('-', 92) . "\n";
foreach ($report['models'] as $row) {
    $name = $row['model'];
    $family = $row['family'] ? $row['family'] . ' ' : '';
    if (strlen($family . $name) > 34) {
        $name = substr($name, 0, max(8, 33 - strlen($family))) . '…';
    }
    echo sprintf(
        "%-34s %6d %7d %7s %7s %8d %10s %8s\n",
        $family . $name,
        $row['calls'],
        $row['nativeCalls'],
        $row['parseFails'] . ($row['calls'] ? ' (' . round($row['parseFailRate'] * 100) . '%)' : ''),
        $row['toolError'] . (($row['toolOk'] + $row['toolError']) ? ' (' . round($row['toolErrorRate'] * 100) . '%)' : ''),
        $row['retries'],
        $row['promptTokens'] . '/' . $row['completionTokens'],
        $row['requestsPerTurn'] ?: '—'
    );
}
echo str_repeat('-', 92) . "\n";
if ($report['topFailure']) {
    $t = $report['topFailure'];
    echo "Biggest failure class: {$t['class']} ({$t['count']}) on {$t['model']}\n";
} else {
    echo "No parse or tool failures recorded.\n";
}
echo "Log: " . Src\Learn::file() . "\n";
