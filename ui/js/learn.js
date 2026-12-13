/*
 * Copyright 2026 M. Bryce Hudson
 * SPDX-License-Identifier: Apache-2.0
 */

// ============================================
// LEARN.JS — the harness's own measurement log
// ============================================
//
// One row per model call and one per tool call, posted in small batches to
// POST /api/learn/event. The server appends them to storage/learn/events.jsonl
// and folds them into a report per model (tools/harness-report.php).
//
// This is deliberately fire-and-forget. Measurement must never change what the
// turn does: a failed post is dropped, not retried, and it never throws into the
// chat loop.

import { store } from './store.js?v=515';
import { api } from './api.js?v=515';

const BATCH_MAX = 25;
const FLUSH_MS = 3000;
let queue = [];
let timer = null;
let sending = false;

export function learnLogEnabled() {
  return (store.get('settings') || {}).learnLog !== false;
}

/** Queue one event. Unknown fields are dropped server-side. */
export function learnEvent(event) {
  if (!learnLogEnabled()) return;
  if (!event || typeof event !== 'object') return;
  try {
    queue.push({ ...event, ts: Math.floor(Date.now() / 1000) });
  } catch { return; }
  if (queue.length >= BATCH_MAX) { flushLearn(); return; }
  if (timer === null) {
    timer = setTimeout(() => { timer = null; flushLearn(); }, FLUSH_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
}

/** Send what is queued now. Safe to call from an error path. */
export async function flushLearn() {
  if (sending || !queue.length) return;
  const batch = queue.splice(0, BATCH_MAX);
  sending = true;
  try {
    await api.request('POST', '/learn/event', { events: batch });
  } catch {
    // A measurement that cannot be written is not a failed turn.
  } finally {
    sending = false;
    if (queue.length && timer === null) {
      timer = setTimeout(() => { timer = null; flushLearn(); }, FLUSH_MS);
    }
  }
}

/**
 * The stable model identity a report groups by. Provider is included because
 * the same model id can be paced and shaped differently behind two hosts.
 */
export function learnModelKey(provider, model) {
  const p = String(provider || '').trim().toLowerCase();
  const m = String(model || '').trim();
  return p ? `${p}::${m}` : m;
}
