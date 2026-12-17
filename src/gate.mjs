/**
 * tRNA Memory — M5 Double Gate (E1 before unpack, E2 after unpack), pure functions.
 *
 * Zero external dependencies, zero disk IO.
 * E1: scope re-check, hard valid_until expiry, cooldown with same-turn retry
 *     idempotency, candidate-count budget.
 * E2: unpack validation, capsule/d_ref-set dedup, relative-time mismatch guard,
 *     and "skip whole capsule rather than truncate quotes" hard budgets.
 */

import { isGateAuthority } from './index.mjs';
import { DEFAULT_BUDGETS, estimateTokens, validTime, normalizeNowTs, getCapsuleDRefs } from './contracts.mjs';

const DAY_MS = 86400000;
const RENDER_OVERHEAD_TOKENS = 60;
const RELATIVE_TIME_RE = /最近|今天|昨晚|昨天|这两天|这周|下周|刚刚|此刻|现在/;

function parseTimestampMs(value) {
  if (!validTime(value, true)) return NaN;
  return Date.parse(normalizeNowTs(value));
}

function ownUsage(table, key) {
  return table && Object.hasOwn(table, key) ? table[key] : undefined;
}

// Public gates never infer authority from usage history or caller snapshots.
// The pipeline binds a pure per-capsule lookup after checking its private receipt.
function gatesForTurn(retryTime) {
  return { runGateE1: preGate.bind(null, retryTime), runGateE2: postGate.bind(null, retryTime) };
}
// Resolve authority only at call time, after both ESM modules have initialized.
export function bindRetryGates(authority, retryTime) {
  if (!isGateAuthority(authority)) throw new TypeError('private turn authority required');
  return gatesForTurn(retryTime);
}

export const { runGateE1, runGateE2 } = gatesForTurn(() => null);

function segmentGuard(segment, now, staleDays) {
  if (!segment?.events?.length) return null;
  const events = segment.events;
  const times = events.map(ev => parseTimestampMs(ev.ts));
  if (!Number.isFinite(now) || times.some(t => !Number.isFinite(t) || t > now)) return null;
  const first = times.reduce((a, b) => Math.min(a, b));
  const age = Math.round((now - first) / DAY_MS);
  return {
    active: age > staleDays, age_days: age,
    first_date: events[times.indexOf(first)].ts.slice(0, 10),
    has_relative_time: events.some(ev => RELATIVE_TIME_RE.test(ev.text)),
  };
}

/**
 * E1 — pre-unpack gate.
 *
 * @param {Array<object>} candidates matcher candidates ({ entry, capsule_id, ... })
 * @param {object} options
 * @returns {{ passed: Array<object>, rejected: Array<object> }}
 */
function preGate(retryTime,
  candidates,
  {
    scope,
    now_ts,
    usageMap = {},
    budgets = DEFAULT_BUDGETS,
    explicitRecall = false,
    cooldownMs = 0,
  } = {}
) {
  const list = Array.isArray(candidates) ? candidates : [];
  const passed = [];
  const rejected = [];
  const maxCandidates =
    Number.isSafeInteger(budgets?.e1MaxCandidates) && budgets.e1MaxCandidates >= 1
      ? budgets.e1MaxCandidates
      : DEFAULT_BUDGETS.e1MaxCandidates;
  const usageTable = usageMap && typeof usageMap === 'object' ? usageMap : {};

  for (const candidate of list) {
    const entry = candidate?.entry ?? candidate;
    const capsuleId = candidate?.capsule_id ?? entry?.capsule_id ?? null;

    // 1. Secondary scope guard.
    if (!entry || !scope || entry.scope !== scope) {
      rejected.push({ capsule_id: capsuleId, reason: 'scope_mismatch' });
      continue;
    }

    const usage = ownUsage(usageTable, entry.capsule_id ?? capsuleId);
    const original = retryTime(capsuleId);
    const nowMs = parseTimestampMs(original ?? now_ts);

    // 2. Hard expiry (valid_until date-only means end of that UTC day).
    if (getCapsuleDRefs(entry).some(ref => ref.status === 'tombstoned')) {
      rejected.push({ capsule_id: capsuleId, reason: 'd_ref_tombstoned' });
      continue;
    }
    if (!Number.isFinite(nowMs) || (entry.valid_until != null &&
        !Number.isFinite(parseTimestampMs(entry.valid_until)))) {
      rejected.push({ capsule_id: capsuleId, reason: 'invalid_time' });
      continue;
    }
    if (!explicitRecall && entry.valid_until != null && nowMs > parseTimestampMs(entry.valid_until)) {
      rejected.push({ capsule_id: capsuleId, reason: 'hard_expired', valid_until: entry.valid_until });
      continue;
    }

    const isTurnRetry = original != null;

    if (!isTurnRetry && cooldownMs > 0 && usage?.last_injected_at) {
      const lastMs = parseTimestampMs(usage.last_injected_at);
      if (!Number.isNaN(lastMs) && !Number.isNaN(nowMs) && nowMs - lastMs < cooldownMs) {
        rejected.push({
          capsule_id: capsuleId,
          reason: 'cooldown_active',
          last_injected_at: usage.last_injected_at,
          cooldown_remaining_ms: Math.max(0, cooldownMs - (nowMs - lastMs)),
        });
        continue;
      }
    }

    // 4. Candidate-count budget.
    if (passed.length >= maxCandidates) {
      rejected.push({
        capsule_id: capsuleId,
        reason: 'e1_budget_exceeded',
        max_candidates: maxCandidates,
      });
      continue;
    }

    passed.push({
      ...candidate,
      entry,
      capsule_id: capsuleId,
      is_turn_retry: isTurnRetry,
    });
  }

  return { passed, rejected };
}

/**
 * E2 — post-unpack gate.
 *
 * @param {Array<{candidate?: object, entry?: object, unpacked?: object}>} unpackedItems
 * @param {object} options
 * @returns {{ accepted: Array<object>, rejected: Array<object>, total_estimated_tokens: number }}
 */
function postGate(retryTime,
  unpackedItems,
  {
    now_ts,
    budgets = DEFAULT_BUDGETS,
    explicitRecall = false,
    staleUnspecifiedPolicy = 'tag',
  } = {}
) {
  const list = Array.isArray(unpackedItems) ? unpackedItems : [];
  const accepted = [];
  const rejected = [];
  let totalEstimatedTokens = 0;
  let segmentCount = 0;
  const seenRefs = new Set();

  const maxSegments =
    Number.isSafeInteger(budgets?.e2MaxInjectedSegments) && budgets.e2MaxInjectedSegments >= 0
      ? budgets.e2MaxInjectedSegments
      : DEFAULT_BUDGETS.e2MaxInjectedSegments;
  const maxTokens =
    typeof budgets?.e2MaxTokens === 'number' && Number.isFinite(budgets.e2MaxTokens)
      ? budgets.e2MaxTokens
      : DEFAULT_BUDGETS.e2MaxTokens;
  const staleDays =
    typeof budgets?.staleRelativeDays === 'number' && Number.isFinite(budgets.staleRelativeDays)
      ? budgets.staleRelativeDays
      : DEFAULT_BUDGETS.staleRelativeDays;

  for (const item of list) {
    const entry = item?.entry ?? item?.candidate?.entry ?? null;
    const candidate = item?.candidate ?? null;
    const unpacked = item?.unpacked ?? null;
    const capsuleId =
      item?.capsule_id ?? candidate?.capsule_id ?? entry?.capsule_id ?? unpacked?.capsule_id ?? null;

    const nowMs = parseTimestampMs(retryTime(capsuleId) ?? now_ts);

    // 1. Unpack must have succeeded and yielded at least one event.
    if (
      !unpacked ||
      unpacked.ok !== true ||
      !Array.isArray(unpacked.all_events) ||
      unpacked.all_events.length === 0
    ) {
      const code = unpacked?.code ?? 'unpack_failed';
      const rej = {
        capsule_id: capsuleId,
        reason: code,
        code,
      };
      if (unpacked?.d_ref_broken !== undefined) rej.d_ref_broken = unpacked.d_ref_broken;
      if (unpacked?.failed_d_ref !== undefined) rej.failed_d_ref = unpacked.failed_d_ref;
      rejected.push(rej);
      continue;
    }

    const segments = unpacked.segments?.length ? unpacked.segments :
      [{ d_ref: unpacked.d_ref ?? entry?.d_ref, events: unpacked.all_events }];
    if (segments.some(seg => seg?.d_ref?.status === 'tombstoned')) {
      rejected.push({ capsule_id: capsuleId, reason: 'd_ref_tombstoned' });
      continue;
    }
    const events = segments.flatMap(seg => seg.events);
    const refKeys = segments.map(({ d_ref: r }) => r && JSON.stringify([
      r.stream_id, r.archive_id, r.seq_start, r.seq_end, String(r.content_sha256).toLowerCase(),
    ]));
    if (refKeys.some(k => !k || seenRefs.has(k)) || new Set(refKeys).size !== segments.length) {
      rejected.push({ capsule_id: capsuleId, reason: 'duplicate_segment' });
      continue;
    }
    const guards = segments.map(seg => segmentGuard(seg, nowMs, staleDays));
    if (guards.some(g => !g)) {
      rejected.push({ capsule_id: capsuleId, reason: 'invalid_time' });
      continue;
    }
    const timeGuard = guards.reduce((a, b) => a.age_days < b.age_days ? a : b);
    const temporalScope = entry?.temporal_scope ?? 'unspecified';
    if (timeGuard.active && !explicitRecall && (temporalScope === 'short_term' ||
        (temporalScope === 'unspecified' && timeGuard.has_relative_time && staleUnspecifiedPolicy === 'skip'))) {
      rejected.push({ capsule_id: capsuleId, reason: 'stale_relative_time',
        ...timeGuard, temporal_scope: temporalScope });
      continue;
    }

    let estimated = RENDER_OVERHEAD_TOKENS;
    for (const ev of events) {
      estimated += estimateTokens(typeof ev?.text === 'string' ? ev.text : '');
    }

    if (segmentCount + segments.length > maxSegments) {
      rejected.push({
        capsule_id: capsuleId,
        reason: 'budget_exceeded',
        detail: 'max_segments',
        estimated_tokens: estimated,
        max_segments: maxSegments,
      });
      continue;
    }
    if (totalEstimatedTokens + estimated > maxTokens) {
      rejected.push({
        capsule_id: capsuleId,
        reason: 'budget_exceeded',
        detail: 'max_tokens',
        estimated_tokens: estimated,
        total_estimated_tokens: totalEstimatedTokens,
        max_tokens: maxTokens,
      });
      continue;
    }

    segmentCount += segments.length;
    for (const key of refKeys) seenRefs.add(key);
    totalEstimatedTokens += estimated;
    accepted.push({
      ...item,
      capsule_id: capsuleId,
      entry,
      candidate,
      unpacked,
      segment_guards: guards,
      time_guard: timeGuard,
      time_mismatch_guard: timeGuard.active,
      estimated_tokens: estimated,
    });
  }

  return { accepted, rejected, total_estimated_tokens: totalEstimatedTokens };
}
