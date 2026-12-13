<?php
/*
 * Copyright 2026 M. Bryce Hudson
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The harness's measurement route.
 *
 * POST /api/learn/event   { events: [ {...}, ... ] }   (or one event)
 * GET  /api/learn/report?model=<substring>
 *
 * Both sit behind the same token gate as every other route, and neither can
 * touch anything but storage/learn/. The log is append-only from the app's
 * point of view; a report is a read.
 */
function handleLearn($method, $segments, $body) {
    $action = strtolower((string)($segments[1] ?? ''));

    if ($action === 'event') {
        if ($method !== 'POST') {
            http_response_code(405);
            header('Content-Type: application/json');
            echo json_encode(['error' => 'POST only']);
            return;
        }
        $events = [];
        if (is_array($body) && isset($body['events']) && is_array($body['events'])) {
            $events = $body['events'];
        } elseif (is_array($body) && isset($body['type'])) {
            $events = [$body];
        }
        $result = \Src\Learn::logMany($events);
        header('Content-Type: application/json');
        header('Cache-Control: no-store');
        echo json_encode(['success' => true] + $result);
        return;
    }

    if ($action === 'report') {
        if ($method !== 'GET') {
            http_response_code(405);
            header('Content-Type: application/json');
            echo json_encode(['error' => 'GET only']);
            return;
        }
        header('Content-Type: application/json');
        header('Cache-Control: no-store');
        echo json_encode(\Src\Learn::report(['model' => (string)($_GET['model'] ?? '')]), JSON_UNESCAPED_SLASHES);
        return;
    }

    http_response_code(404);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'unknown learn action']);
}
