<?php
/*
 * Copyright 2026 M. Bryce Hudson
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Measurement log tests.
 *
 * Usage: php tests/php/learn.test.php
 *
 * Writes to a private temp directory, never to the app's real storage. Proves
 * the log appends, clips what it does not understand, and that the report's
 * rates are arithmetic rather than adjectives.
 */

$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'learn-test-' . getmypid() . '-' . bin2hex(random_bytes(4));
mkdir($tmp, 0775, true);
putenv('ROUTER_LEARN_DIR=' . $tmp);
require_once __DIR__ . '/../../autoload.php';

use Src\Learn;

$pass = 0;
$fail = 0;
$errors = [];
function ok($cond, $name) {
    global $pass, $fail, $errors;
    if ($cond) { $pass++; } else { $fail++; $errors[] = "FAIL: $name"; }
}

echo "Learn log tests\n";
echo str_repeat('-', 60) . "\n";

$r = Learn::logMany([
    ['type' => 'model_call', 'model' => 'qwen-test', 'family' => 'ollama', 'native' => false, 'parseFail' => false, 'retries' => 0, 'promptTokens' => 100, 'completionTokens' => 20],
    ['type' => 'model_call', 'model' => 'qwen-test', 'family' => 'ollama', 'native' => false, 'parseFail' => true, 'retries' => 1, 'promptTokens' => 120, 'completionTokens' => 10],
    ['type' => 'tool_call', 'model' => 'qwen-test', 'family' => 'ollama', 'tool' => 'read_file', 'ok' => true],
    ['type' => 'tool_call', 'model' => 'qwen-test', 'family' => 'ollama', 'tool' => 'exec', 'ok' => false],
    ['type' => 'turn', 'model' => 'qwen-test', 'family' => 'ollama'],
    ['type' => 'nonsense', 'model' => 'qwen-test'],
    'not an event',
]);
ok($r['written'] === 5, 'five valid events written');
ok($r['dropped'] === 2, 'an unknown type and a scalar are dropped');
ok(is_file(Learn::file()), 'the JSONL file exists');

$raw = file_get_contents(Learn::file());
$lines = array_values(array_filter(explode("\n", trim($raw))));
ok(count($lines) === 5, 'one line per accepted event');
$first = json_decode($lines[0], true);
ok($first['type'] === 'model_call' && $first['ts'] > 0, 'an event carries its type and a timestamp');

$report = Learn::report();
ok($report['events'] === 5, 'the report counts every event');
ok(isset($report['models']['ollama::qwen-test']), 'the row is keyed by family and model');
$row = $report['models']['ollama::qwen-test'];
ok($row['calls'] === 2, 'two model calls');
ok($row['parseFails'] === 1, 'one parse failure');
ok($row['retries'] === 1, 'one retry');
ok($row['toolOk'] === 1 && $row['toolError'] === 1, 'tool outcomes are separated');
ok($row['turns'] === 1, 'one completed turn');
ok($row['requestsPerTurn'] === 2.0, 'requests per turn is calls / turns');
ok($row['parseFailRate'] === 0.5, 'parse failure rate is 1/2');
ok($row['promptTokens'] === 220 && $row['completionTokens'] === 30, 'token totals add up');
ok($report['topFailure'] && $report['topFailure']['class'] === 'format' && $report['topFailure']['count'] === 1,
    'the top failure names the format class');

$filtered = Learn::report(['model' => 'QWEN']);
ok($filtered['events'] === 5, 'the model filter is case-insensitive');
ok(Learn::report(['model' => 'nothing'] )['events'] === 0, 'a filter with no match is empty');

// Unknown fields are not stored: this is a measurement, not a dump.
Learn::logMany([['type' => 'tool_call', 'model' => 'm', 'secret' => 'do not store', 'tool' => 'x', 'ok' => true]]);
$last = json_decode(array_slice(array_values(array_filter(explode("\n", trim(file_get_contents(Learn::file()))))), -1)[0], true);
ok(!array_key_exists('secret', $last), 'unknown fields are dropped');

// The HTTP wrapper, not just the class. A missing leading backslash made
// Learn:: resolve to \Learn, so the route fataled while every class test passed.
require_once __DIR__ . '/../../api/learn.inc.php';
// header() warns after the test's own output in CLI; the body is what is under
// test, so keep the warnings out of the captured JSON.
$oldLevel = error_reporting(0);
ob_start();
handleLearn('POST', ['learn', 'event'], ['events' => [
    ['type' => 'model_call', 'model' => 'route-test', 'family' => 'openai'],
]]);
$routeOut = ob_get_clean();
error_reporting($oldLevel);
$routeJson = json_decode($routeOut, true);
ok(is_array($routeJson) && ($routeJson['success'] ?? false) === true && ($routeJson['written'] ?? 0) === 1,
    'the learn route writes an event');
$oldLevel = error_reporting(0);
ob_start();
handleLearn('GET', ['learn', 'report'], null);
$reportOut = json_decode(ob_get_clean(), true);
error_reporting($oldLevel);
ok(is_array($reportOut) && ($reportOut['events'] ?? 0) >= 1, 'the learn route serves the report');

Learn::reset();
ok(!is_file(Learn::file()), 'reset removes the log');

foreach (glob($tmp . DIRECTORY_SEPARATOR . '*') ?: [] as $path) { @unlink($path); }
@rmdir($tmp);

echo str_repeat('-', 60) . "\n";
echo "$pass passed, $fail failed\n";
foreach ($errors as $e) { echo "  $e\n"; }
exit($fail ? 1 : 0);
