/**
 * tRNA Memory — M7 Shadow Observer & Visible Diagnostics (Phase 1)
 *
 * Engineering Disciplines:
 *   - #2: Shadow logs NEVER copy raw dialogue text (metadata, IDs, reason codes only).
 *   - #6: Every failure degrades safely AND leaves a visible diagnostic record.
 *
 * Pure Node.js ESM (>= 20). Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ERROR_CODES, SCHEMA_VERSION, SWITCH_MODES, validTime } from './contracts.mjs';

const codes = new Set([...Object.values(ERROR_CODES), 'l2_corrupt', 'manifest_corrupt',
  'hot_index_corrupt', 'hot_index_invalid', 'storage_busy', 'stale_snapshot',
  'unpack_failed', 'unexpected_error', 'shadow_write_failed', 'unknown_error']);
const stages = new Set(['load_l2', 'load_manifest', 'load_hot_index', 'load_state', 'match_c',
  'cold_unpack', 'post_unpack', 'render_g', 'pipeline_catch', 'shadow_write']);
const reasons = new Set([...codes, 'exclude_matched', 'below_min_hits', 'invalid_time',
  'hard_expired', 'cooldown_active', 'e1_budget_exceeded', 'duplicate_segment',
  'stale_relative_time', 'budget_exceeded']);
const list = value => Array.isArray(value) ? value : [];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
export const shadowErrorCode = value => codes.has(value) ? value : 'unknown_error';

// Always produce plain arrays. Never invoke input-owned map, filter or toJSON.
function project(values, select) {
  const out = [];
  if (!Array.isArray(values)) return out;
  const length = count(values.length);
  for (let i = 0; i < length; i++) {
    const item = select(values[i]);
    if (item != null) out.push(item);
  }
  return out;
}

function digest(value) {
  if (typeof value !== 'string' || !value || value.length > 256) return null;
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

// Authorization is supplied separately by the pipeline, never taken from a log payload.
export function buildShadowRecord(input = {}, allowed = new Set()) {
  const r = input ?? {};
  const id = v => typeof v === 'string' && v.length <= 128 && /^[\p{L}\p{N}_.:@-]+$/u.test(v)
    && allowed.has(v) ? v : null;
  const { ts: timestamp, mode, elapsed_ms } = r;
  const ids = values => project(values, id);
  const rejected = values => project(values, e => {
    const reason = e?.reason;
    if (reason === 'scope_mismatch') return null;
    return { capsule_id: id(e?.capsule_id), reason: reasons.has(reason) ? reason : 'unknown' };
  });
  const ts = validTime(timestamp) ? timestamp : new Date().toISOString();
  const event = ({ capsule_id, code, event_id } = {}) => ({
    capsule_id: id(capsule_id),
    code: shadowErrorCode(code),
    ...(count(event_id) ? { event_id } : {}),
  });
  return {
    schema_version: SCHEMA_VERSION, ts,
    turn_id: digest(r.turn_id), scope: digest(r.scope),
    mode: SWITCH_MODES.includes(mode) ? mode : 'shadow',
    cross_scope_filtered_count: count(r.cross_scope_filtered_count),
    matched_capsule_ids: ids(r.matched_capsule_ids),
    e1_passed_ids: ids(r.e1_passed_ids),
    e1_rejected: rejected(r.e1_rejected),
    unpack_errors: project(r.unpack_errors, e => ({ ...event(e ?? {}), d_ref_broken: e?.d_ref_broken === true })),
    e2_accepted_ids: ids(r.e2_accepted_ids),
    e2_rejected: rejected(r.e2_rejected),
    injected_count: count(r.injected_count),
    estimated_tokens: count(r.estimated_tokens),
    elapsed_ms: Number.isFinite(elapsed_ms) && elapsed_ms >= 0 ? Number(elapsed_ms.toFixed(2)) : 0,
    timed_out: r.timed_out === true,
    degraded: r.degraded === true,
    errors: project(r.errors, e => {
      const stage = e?.stage;
      return { ...event(e ?? {}), stage: stages.has(stage) ? stage : 'unknown' };
    }),
  };
}

let writeFailures = 0;
export function getShadowHealth() {
  return { shadow_write_failed: writeFailures };
}

export function appendShadowRecord(shadowLogPath, record, allowed) {
  const safe = buildShadowRecord(record, allowed);
  try {
    fs.mkdirSync(path.dirname(shadowLogPath), { recursive: true });
    fs.appendFileSync(shadowLogPath, JSON.stringify(safe) + '\n', 'utf8');
  } catch {
    writeFailures++;
    throw new Error('shadow_write_failed');
  }
  return safe;
}

/**
 * Read shadow log JSONL records for diagnostics & grey-test review.
 */
export function readShadowRecords(shadowLogPath) {
  let raw;
  try {
    raw = fs.readFileSync(shadowLogPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // Tolerate torn tail line in shadow log
    }
  }
  return records;
}

/**
 * Aggregate visible diagnostics across shadow log records.
 */
export function buildDiagnosticsSnapshot(records = []) {
  const errorCounts = {};
  const rejectionCounts = {};
  let totalTurns = 0;
  let injectedTurns = 0;
  let degradedTurns = 0;
  let timeoutTurns = 0;

  for (const rec of list(records)) {
    if (!rec || typeof rec !== 'object') continue;
    totalTurns += 1;
    if (count(rec.injected_count) > 0) injectedTurns += 1;
    if (rec.degraded) degradedTurns += 1;
    if (rec.timed_out) timeoutTurns += 1;
    // Event IDs are local to a turn. Older records use stage, capsule and code.
    const seen = new Set();
    function addError(err, stage) {
      const code = shadowErrorCode(err?.code);
      const capsule = typeof err?.capsule_id === 'string' ? err.capsule_id : null;
      const key = count(err?.event_id) || JSON.stringify([stage, capsule, code]);
      if (seen.has(key)) return;
      seen.add(key);
      errorCounts[code] = (errorCounts[code] ?? 0) + 1;
    }
    for (const err of list(rec.errors)) addError(err, stages.has(err?.stage) ? err.stage : 'cold_unpack');
    for (const err of list(rec.unpack_errors)) addError(err, 'cold_unpack');
    for (const rej of [...list(rec.e1_rejected), ...list(rec.e2_rejected)]) {
      const reason = reasons.has(rej?.reason) ? rej.reason : 'unknown';
      rejectionCounts[reason] = (rejectionCounts[reason] ?? 0) + 1;
    }
  }

  return {
    total_turns: totalTurns,
    injected_turns: injectedTurns,
    degraded_turns: degradedTurns,
    timeout_turns: timeoutTurns,
    error_counts: errorCounts,
    rejection_counts: rejectionCounts,
  };
}
