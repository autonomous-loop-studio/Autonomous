<?php
/*
 * Copyright 2026 M. Bryce Hudson
 * SPDX-License-Identifier: Apache-2.0
 */

// ============================================================
// Learn — the harness's own event log and report
// ============================================================
//
// A harness that cannot say WHY a turn failed cannot get better. This class
// appends one JSON object per line for every model call and every tool call,
// and folds that file into a small report per model.
//
// Storage is append-only JSONL under storage/learn/, which is inside the
// already-denied storage/ tree (§16), so it is never web served. The directory
// is capped by rotation: when events.jsonl reaches MAX_FILE_BYTES it becomes
// events.1.jsonl and a fresh file starts. A long-running install therefore
// keeps the two newest files, not an unbounded log.
//
// Nothing here is trusted as input: every event is size-capped, strings are
// clipped, and only known scalar types survive. A model cannot write to this
// file directly; only the API route does.

namespace Src;

class Learn {
    /** One event larger than this is clipped/rejected. */
    const MAX_EVENT_BYTES = 16384;
    /** Rotate before the file gets large enough to slow a read. */
    const MAX_FILE_BYTES = 8 * 1024 * 1024;
    /** Newest lines the report reads. */
    const MAX_READ_LINES = 20000;

    /** Directory override for tests; production uses storage/learn. */
    public static function dir() {
        $override = getenv('ROUTER_LEARN_DIR');
        if (is_string($override) && trim($override) !== '') {
            return rtrim(trim($override), "/\\");
        }
        return dirname(__DIR__) . DIRECTORY_SEPARATOR . 'storage' . DIRECTORY_SEPARATOR . 'learn';
    }

    public static function file() {
        return self::dir() . DIRECTORY_SEPARATOR . 'events.jsonl';
    }

    private static function ensureDir() {
        $dir = self::dir();
        if (is_dir($dir)) return true;
        return @mkdir($dir, 0775, true) || is_dir($dir);
    }

    /**
     * Append a batch. A batch is capped so one broken client cannot write a
     * whole megabyte in a single request.
     *
     * @param array $events list of event arrays
     * @return array{written:int,dropped:int}
     */
    public static function logMany($events) {
        $list = is_array($events) ? $events : [];
        if (isset($list['type'])) $list = [$list];          // one event, not a list
        $list = array_slice($list, 0, 100);
        if (!self::ensureDir()) return ['written' => 0, 'dropped' => count($list)];
        $path = self::file();
        self::rotateIfNeeded($path);
        $written = 0;
        $dropped = 0;
        foreach ($list as $event) {
            $clean = self::clean($event);
            if ($clean === null) { $dropped++; continue; }
            $line = json_encode($clean, JSON_UNESCAPED_SLASHES);
            if ($line === false || strlen($line) + 1 > self::MAX_EVENT_BYTES) { $dropped++; continue; }
            if (@file_put_contents($path, $line . "\n", FILE_APPEND | LOCK_EX) === false) {
                $dropped++;
                continue;
            }
            $written++;
        }
        return ['written' => $written, 'dropped' => $dropped];
    }

    private static function rotateIfNeeded($path) {
        if (!is_file($path)) return;
        $size = @filesize($path);
        if ($size === false || $size < self::MAX_FILE_BYTES) return;
        $old = dirname($path) . DIRECTORY_SEPARATOR . 'events.1.jsonl';
        @rename($path, $old);
    }

    /**
     * Keep the shapes a report understands and clip every string. Unknown keys
     * are dropped on purpose: this file is a measurement, not a general dump.
     */
    private static function clean($event) {
        if (!is_array($event)) return null;
        $type = (string)($event['type'] ?? '');
        if (!in_array($type, ['model_call', 'tool_call', 'turn'], true)) return null;
        $out = ['type' => $type, 'ts' => time()];
        $text = function ($value, $max = 160) {
            if (!is_scalar($value)) return '';
            $s = trim((string)$value);
            return strlen($s) > $max ? substr($s, 0, $max) : $s;
        };
        foreach (['agentId', 'agentName', 'provider', 'model', 'family', 'dialect', 'tool'] as $key) {
            if (isset($event[$key])) $out[$key] = $text($event[$key], $key === 'agentName' ? 80 : 160);
        }
        foreach (['schemaHash', 'failure', 'difficulty'] as $key) {
            if (isset($event[$key])) $out[$key] = $text($event[$key], 80);
        }
        foreach (['native', 'ok', 'parseFail', 'drill'] as $key) {
            if (array_key_exists($key, $event)) $out[$key] = (bool)$event[$key];
        }
        foreach (['step', 'retries', 'toolCalls', 'toolOk', 'toolError', 'promptTokens', 'completionTokens', 'durationMs', 'contentChars'] as $key) {
            if (array_key_exists($key, $event)) {
                $n = (int)$event[$key];
                $out[$key] = max(0, min($n, 100000000));
            }
        }
        return $out;
    }

    /** The newest usable events, oldest first. */
    public static function readAll() {
        $path = self::file();
        if (!is_file($path)) return [];
        $lines = @file($path, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
        if (!is_array($lines)) return [];
        if (count($lines) > self::MAX_READ_LINES) {
            $lines = array_slice($lines, -self::MAX_READ_LINES);
        }
        $out = [];
        foreach ($lines as $line) {
            $row = json_decode($line, true);
            if (is_array($row) && isset($row['type'])) $out[] = $row;
        }
        return $out;
    }

    /**
     * Fold the log into per-model rows. `model` filters by substring so a
     * terminal can ask for one family ("qwen") without exact ids.
     *
     * @return array{events:int,models:array<string,array<string,mixed>>,topFailure:?array}
     */
    public static function report($filter = []) {
        $models = [];
        $events = self::readAll();
        $needle = strtolower(trim((string)($filter['model'] ?? '')));
        $count = 0;
        foreach ($events as $e) {
            $model = (string)($e['model'] ?? '');
            if ($model === '') continue;
            if ($needle !== '' && strpos(strtolower($model), $needle) === false) continue;
            $family = (string)($e['family'] ?? '');
            $key = ($family !== '' ? $family . '::' : '') . $model;
            if (!isset($models[$key])) {
                $models[$key] = [
                    'model' => $model,
                    'family' => $family,
                    'calls' => 0,
                    'nativeCalls' => 0,
                    'textCalls' => 0,
                    'parseFails' => 0,
                    'retries' => 0,
                    'toolCalls' => 0,
                    'toolOk' => 0,
                    'toolError' => 0,
                    'promptTokens' => 0,
                    'completionTokens' => 0,
                    'turns' => 0,
                    'drillTurns' => 0,
                    'lastSeen' => 0,
                ];
            }
            $row = &$models[$key];
            $count++;
            $row['lastSeen'] = max((int)$row['lastSeen'], (int)($e['ts'] ?? 0));
            if (($e['type'] ?? '') === 'model_call') {
                $row['calls']++;
                if (!empty($e['native'])) $row['nativeCalls']++; else $row['textCalls']++;
                if (!empty($e['parseFail'])) $row['parseFails']++;
                $row['retries'] += (int)($e['retries'] ?? 0);
                $row['promptTokens'] += (int)($e['promptTokens'] ?? 0);
                $row['completionTokens'] += (int)($e['completionTokens'] ?? 0);
                if (!empty($e['toolCalls'])) $row['toolCalls'] += (int)$e['toolCalls'];
                if (!empty($e['drill'])) $row['drillTurns']++;
            } elseif (($e['type'] ?? '') === 'tool_call') {
                if (!empty($e['ok'])) $row['toolOk']++; else $row['toolError']++;
            } elseif (($e['type'] ?? '') === 'turn') {
                $row['turns']++;
            }
            unset($row);
        }

        foreach ($models as $key => &$row) {
            $row['toolCalls'] = max($row['toolCalls'], $row['toolOk'] + $row['toolError']);
            $row['parseFailRate'] = $row['calls'] ? round($row['parseFails'] / $row['calls'], 3) : 0;
            $row['toolErrorRate'] = ($row['toolOk'] + $row['toolError'])
                ? round($row['toolError'] / ($row['toolOk'] + $row['toolError']), 3) : 0;
            $row['requestsPerTurn'] = $row['turns'] ? round($row['calls'] / $row['turns'], 2) : 0;
        }
        unset($row);
        uasort($models, function ($a, $b) {
            return $b['calls'] <=> $a['calls'];
        });

        $top = null;
        foreach ($models as $key => $row) {
            foreach (['parseFails' => 'format', 'toolError' => 'tool error'] as $field => $label) {
                $n = (int)$row[$field];
                if ($n > 0 && ($top === null || $n > $top['count'])) {
                    $top = ['class' => $label, 'count' => $n, 'model' => $row['model'], 'key' => $key];
                }
            }
        }
        return ['events' => $count, 'models' => $models, 'topFailure' => $top];
    }

    /** Empty the log. Used by the report tool's --reset, never by a turn. */
    public static function reset() {
        $path = self::file();
        if (is_file($path)) @unlink($path);
        $old = dirname($path) . DIRECTORY_SEPARATOR . 'events.1.jsonl';
        if (is_file($old)) @unlink($old);
    }
}
