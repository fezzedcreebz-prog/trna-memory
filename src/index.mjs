/**
 * tRNA Memory — End-to-End Turn Pipeline & Host Adapter Entrypoint (Phase 1 / T4)
 *
 * Orchestrates the frozen 7-step red spine:
 *   1. User input -> 2. Hot match (C) -> 3. Pre-gate (E1) ->
 *   4. Fail-closed Cold unpack (D) -> 5. Post-gate (E2) ->
 *   6. Evidence bundle & block render (G) -> 7. Metadata-only shadow log & usage commit
 *
 * Guarantees:
 *   - Switch `off` returns empty immediately with zero cold disk IO and zero side effects.
 *   - Switch `shadow` runs full pipeline, logs metadata-only diagnostics, returns `injectText: ""`.
 *   - Switch `active` returns independent `<!-- trna-memory ... -->` block outside stm-buffer's 400-token cap.
 *   - One shared 200ms deadline propagates across every stage; any failure degrades safely
 *     with `injectText: ""` AND records a visible diagnostic error.
 *
 * Pure Node.js ESM (>= 20). Zero external dependencies.
 */

import { types } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import {
  DEFAULT_BUDGETS,
  validTime, normalizeNowTs,
  ERROR_CODES,
  SWITCH_MODES,
} from './contracts.mjs';
import {
  loadManifest,
  saveManifestAtomic,
  registerArchive,
  rebuildManifestFromL2Tombstones,
} from './archive-manifest.mjs';
import { unpackCapsuleCold, unpackDRef, readColdEventsFile } from './cold-unpack.mjs';
import {
  usageTurnKey, loadL2Assets,
  verifiedHotIndex,
  commitUsageEvents,
  saveL2AssetsAtomic,
  loadHotIndex,
  saveHotIndexAtomic,
  rebuildHotIndexFromL2,
  recordCapsuleUsage,
  upsertManualCapsule,
  addL2Tombstone,
  linkObEvidence,
  invalidateTombstonedEntries,
} from './hot-index.mjs';
import {
  loadWatermark,
  saveWatermarkAtomic,
  sealColdSegment,
  scanNewColdEvents,
  commitIndexedCapsules,
} from './incremental-indexer.mjs';
import { matchHotEntries } from './matcher.mjs';
import { bindRetryGates, runGateE1, runGateE2 } from './gate.mjs';
import { mergeMemoryBundle, renderTrnaBlock, sanitizeReadonlyText, canonicalDRefKey } from './renderer.mjs';
import {
  shadowErrorCode,
  buildShadowRecord,
  appendShadowRecord,
  readShadowRecords,
  getShadowHealth,
  buildDiagnosticsSnapshot,
} from './shadow-observer.mjs';

/**
 * Safely compose tRNA's independent block adjacent to (and strictly OUTSIDE)
 * stm-buffer's 400-token header block so stm-buffer never clips tRNA quotes.
 */
export function composeWithStmHeader(stmHeaderMarkdown = '', trnaInjectText = '') {
  const stm = typeof stmHeaderMarkdown === 'string' ? stmHeaderMarkdown : '';
  const trna = typeof trnaInjectText === 'string' ? trnaInjectText : '';
  if (!trna) return stm;
  if (!stm) return trna;
  const separator = /(?:\r?\n){2}$/.test(stm) ? '' : stm.endsWith('\n') ? '\n' : '\n\n';
  return stm + separator + trna;
}

// The host keeps the original receipt until successful delivery. A discarded
// receipt releases the snapshot too. No caller-supplied file paths are trusted.
// Only this pipeline can supply the identity. The predicate reveals no token.
const gateAuthority = Symbol('verified turn');
export function isGateAuthority(value) { return value === gateAuthority; }

const deliveries = new WeakMap();
const issuedRetries = new WeakMap();
const RETRY_TTL_MS = 300_000;
const textHash = text => createHash('sha256').update(text, 'utf16le').digest('hex');

// Recover the candidate's insertion number from the bounded FIFO. A reused
// turn ID receives a new number even when its spelling is identical.
function candidateNumber(rec, id) {
  const list = rec?.last_candidate_turn_ids;
  const index = list?.indexOf(id) ?? -1;
  return index < 0 ? null : rec.candidate_count - list.length + index + 1;
}

function verifyRetry(receipt, scope, turnId, text, now, usage) {
  const state = issuedRetries.get(receipt);
  if (!state || state.closed || !turnId || receipt.turn_id !== turnId ||
      receipt.scope !== scope || typeof text !== 'string' ||
      !validTime(now) || !validTime(receipt.now_ts)) return null;
  const age = Date.parse(now) - Date.parse(receipt.now_ts);
  if (age < 0 || age > RETRY_TTL_MS || receipt.text_hash !== textHash(text)) return null;
  const ids = new Set();
  for (const id of receipt.allowed_capsule_ids) {
    const rec = usage?.[id];
    if (usage && (candidateNumber(rec, turnId) !== state.numbers.get(id) ||
        rec?.last_injected_turn_ids?.includes(turnId))) state.numbers.delete(id);
    if (!state.numbers.has(id) || (!usage && state.requiresLedger)) continue;
    ids.add(id);
  }
  return ids.size ? { state, ids } : null;
}

function completeBatch(ids, expected) {
  if (types.isProxy(ids) || !Array.isArray(ids) || ids.length !== expected.length) return false;
  const snapshot = [];
  for (let i = 0; i < expected.length; i++) {
    const id = Object.getOwnPropertyDescriptor(ids, i)?.value;
    if (typeof id !== 'string') return false;
    snapshot.push(id);
  }
  const unique = new Set(snapshot);
  return unique.size === expected.length && expected.every(id => unique.has(id));
}

/**
 * After composeWithStmHeader and successful delivery, call
 * ackInjected({ pendingDelivery, hotIndex }) and retain the returned hotIndex
 * for memory-only replay. Disk-backed acknowledgements rebase under lock.
 */
export function ackInjected(options = {}) {
  try {
    const { pendingDelivery, hotIndex } = options;
    if (!deliveries.has(pendingDelivery)) return { ok: false, code: 'invalid_delivery' };
    for (const key of ['capsule_ids', 'capsuleIds', 'ack_capsule_ids', 'ackCapsuleIds',
      'injected_capsule_ids', 'injectedCapsuleIds', 'delivered_capsule_ids', 'deliveredCapsuleIds']) {
      const descriptor = Object.getOwnPropertyDescriptor(options, key);
      if (!descriptor) continue;
      if (!completeBatch(descriptor.value, pendingDelivery.capsule_ids)) {
        return { ok: false, code: 'partial_ack_not_supported' };
      }
    }
    return acknowledge(pendingDelivery, hotIndex);
  } catch {
    return { ok: false, code: 'unexpected_error' };
  }
}

function acknowledge(pendingDelivery, hotIndex) {
  const context = deliveries.get(pendingDelivery);
  if (!context) return { ok: false, code: 'invalid_delivery' };
  const { capsule_ids, now_ts } = pendingDelivery;
  const turn_id = context.usageKey;
  if (context.state.closed && !context.acknowledged) return { ok: false, code: 'invalid_delivery' };
  const events = context.acknowledged ? [] : capsule_ids.map(capsule_id => ({
    type: 'injected', capsule_id, turn_id, now_ts,
  }));
  try {
    // The original turn result still holds the pre-ack ledger. Prefer any
    // newer caller ledger even after the turn falls out of its history.
    let next = context.beforeAck?.has(hotIndex) ? context.base : hotIndex ?? context.base;
    if (context.hotIndexPath) {
      next = commitUsageEvents({ ...context, events });
    } else {
      if (!context.acknowledged) context.beforeAck = new WeakSet([context.base, next]);
      for (const event of events) {
        next = recordCapsuleUsage(next, event.capsule_id, event.type, event);
      }
    }
    context.base = next;
    context.acknowledged = true;
    context.state.closed = true;
    return { ok: true, hotIndex: next };
  } catch (err) {
    return { ok: false, code: shadowErrorCode(err?.code) };
  }
}

function turnLimit(value) {
  return Number.isFinite(value) && value > 0 ? Math.min(value, 200) : 200;
}

// A single exit guard covers off, failed loads, empty E1, exceptions and
// successful renders, including time spent inside synchronous filesystem calls.
const TURN_FIELDS = [
  'scope', 'text', 'turn_id', 'now_ts', 'retrySnapshot', 'explicitRecall', 'cooldownMs',
  'staleUnspecifiedPolicy', 'obItems', 'manifestPath', 'l2Path', 'hotIndexPath',
  'manifest', 'l2Assets', 'hotIndex', 'persistUsage', 'deferShadowLog',
  'timeoutMs', 'allowedRoots',
];

export function runTrnaTurn(input = {}) {
  const startMs = performance.now();
  let shadowLogPath;
  try {
    shadowLogPath = input.shadowLogPath;
    const mode = input.mode;
    const options = Object.assign(Object.create(null), { mode });
    if (mode === undefined || mode === 'active' || mode === 'shadow') {
      options.shadowLogPath = shadowLogPath;
      for (const key of TURN_FIELDS) options[key] = input[key];
      options.now_ts = normalizeNowTs(options.now_ts);
      options.usageKey = usageTurnKey(options.turn_id);
      options.turn_id = options.usageKey.id;
      const budgets = input.budgets;
      const limits = Object.create(null);
      for (const key of [...Object.keys(DEFAULT_BUDGETS), 'timeoutMs', 'maxLineBytes']) {
        const value = budgets?.[key];
        if (value !== undefined) limits[key] = value;
      }
      options.budgets = Object.freeze(limits);
      // Reject caller-defined accessors without invoking untrusted code.
      if (options.retrySnapshot && Object.getOwnPropertyDescriptor(options.retrySnapshot, 'turn_id')?.get) {
        throw new TypeError('invalid retry accessor');
      }
      if (options.scope === undefined || !issuedRetries.has(options.retrySnapshot)) options.retrySnapshot = null;
    }
    return runSnapshot(Object.freeze(options), startMs);
  } catch {
    // Never inspect the exception or read caller fields during recovery.
    const code = 'unexpected_error';
    if (typeof shadowLogPath === 'string' && shadowLogPath.trim()) {
      try {
        appendShadowRecord(shadowLogPath, { mode: 'off', degraded: true,
          errors: [{ code, stage: 'pipeline_catch', capsule_id: null }] }, new Set());
      } catch { /* Logging must never prevent safe fallback. */ }
    }
    return { ok: false, code, mode: 'off', degraded: true, timed_out: false,
      injectText: '', artifactMarkdown: '', pendingDelivery: null,
      diagnostics: { errors: [{ code, stage: 'pipeline_catch', capsule_id: null }],
        unpack_errors: [], elapsed_ms: performance.now() - startMs } };
  }
}

function runSnapshot(options, startMs) {
  const deadlineMs = startMs + Math.min(turnLimit(options.timeoutMs),
    turnLimit(options.budgets?.turnTimeoutMs), turnLimit(options.budgets?.timeoutMs));
  const deferred = {};
  const result = executeTurn(options, startMs, deadlineMs, deferred);
  if (deferred.flushShadowLog) result.flushShadowLog = deferred.flushShadowLog;
  result.pendingDelivery ??= null;
  result.diagnostics.budget_dropped_count ??= 0;
  const endMs = performance.now();
  result.diagnostics.elapsed_ms = Number((endMs - startMs).toFixed(2));
  if (!result.timed_out && endMs < deadlineMs) return result;

  const { diagnostics, shadow_record } = result;
  const timeout = { code: ERROR_CODES.TURN_TIMEOUT, stage: 'pipeline_catch', capsule_id: null };
  if (!diagnostics.errors.some(e => e.code === timeout.code)) diagnostics.errors.push(timeout);
  if (deferred.input) {
    deferred.input.timed_out = deferred.input.degraded = true;
    deferred.input.elapsed_ms = diagnostics.elapsed_ms;
    deferred.input.errors = [...diagnostics.errors];
  }
  diagnostics.errors.push({ ...timeout, code: 'timeout_exceeded' });
  if (shadow_record) {
    shadow_record.timed_out = shadow_record.degraded = true;
    shadow_record.elapsed_ms = diagnostics.elapsed_ms;
    if (!shadow_record.errors.some(e => e.code === timeout.code)) shadow_record.errors.push(timeout);
  }
  return {
    ok: false, mode: result.mode, code: timeout.code, timed_out: true, degraded: true,
    injectText: '', artifactMarkdown: '', pendingDelivery: null, diagnostics, shadow_record,
    ...(result.flushShadowLog && { flushShadowLog: result.flushShadowLog }),
  };
}

function executeTurn({
  mode = 'shadow',
  scope = 's1',
  text = '',
  now_ts = new Date().toISOString(),
  turn_id = null, usageKey,
  retrySnapshot = null,
  explicitRecall = false,
  cooldownMs = 0,
  staleUnspecifiedPolicy = 'tag',
  budgets = DEFAULT_BUDGETS,
  obItems = [],
  // File paths (optional if caller passes preloaded in-memory objects for offline replay)
  allowedRoots,
  manifestPath = null,
  l2Path = null,
  hotIndexPath = null,
  shadowLogPath = null,
  // Optional in-memory objects (used when paths are omitted)
  manifest: providedManifest = null,
  l2Assets: providedL2 = null,
  hotIndex: providedHotIndex = null,
  persistUsage = true,
  deferShadowLog = false,
}, startMs, deadlineMs, deferred) {
  const expired = () => performance.now() >= deadlineMs;
  const safeMode = SWITCH_MODES.includes(mode) ? mode : 'off';

  // 0. Master switch OFF: immediate zero-IO, zero-side-effect exit.
  if (safeMode === 'off') {
    return {
      ok: true,
      mode: 'off',
      injectText: '',
      artifactMarkdown: '',
      degraded: false,
      timed_out: false,
      skipped_reason: 'switch_off',
      diagnostics: { errors: [], elapsed_ms: Number((performance.now() - startMs).toFixed(2)) },
    };
  }

  const effectiveBudgets = { ...DEFAULT_BUDGETS, ...(budgets ?? {}) };
  effectiveBudgets.turnTimeoutMs = deadlineMs - startMs;

  const errors = [];
  const unpackErrors = [];

  let allowed = new Set();
  let filtered = 0;

  function logTurn(fields) {
    try {
      const input = { ...fields, ts: now_ts, turn_id, scope, mode: safeMode,
        cross_scope_filtered_count: filtered, errors, unpack_errors: unpackErrors };
      if (shadowLogPath && (deferShadowLog || expired())) {
        // Let the host flush once after the response, even for an expired turn.
        deferred.input = input;
        let saved;
        deferred.flushShadowLog = () => {
          if (!saved) saved = appendShadowRecord(shadowLogPath, input, allowed);
          return saved;
        };
      } else if (shadowLogPath) {
        try {
          return appendShadowRecord(shadowLogPath, input, allowed);
        } catch {
          errors.push({ code: 'shadow_write_failed', stage: 'shadow_write', capsule_id: null });
        }
      }
      return buildShadowRecord(input, allowed);
    } catch {
      // Last resort: do not inspect caller-controlled fields again.
      return { mode: safeMode, degraded: true, errors: [{ code: 'unexpected_error', stage: 'pipeline_catch' }] };
    }
  }

  const failSafeReturn = (code, stage, extra = {}) => {
    code = shadowErrorCode(code);
    errors.push({ code, stage, capsule_id: extra.capsule_id ?? null });
    const elapsedMs = performance.now() - startMs;
    const shadowRec = logTurn({
      matched_capsule_ids: extra.matched_capsule_ids ?? [],
      e1_passed_ids: extra.e1_passed_ids ?? [],
      e1_rejected: extra.e1_rejected ?? [],
      e2_accepted_ids: extra.e2_accepted_ids ?? [],
      e2_rejected: extra.e2_rejected ?? [],
      injected_count: 0,
      estimated_tokens: 0,
      elapsed_ms: elapsedMs,
      timed_out: Boolean(extra.timed_out),
      degraded: true,
    });
    return {
      ok: false,
      mode: safeMode,
      code,
      injectText: '',
      artifactMarkdown: '',
      degraded: true,
      timed_out: Boolean(extra.timed_out),
      shadow_record: shadowRec,
      diagnostics: {
        errors,
        unpack_errors: unpackErrors,
        elapsed_ms: Number(elapsedMs.toFixed(2)),
      },
    };
  };

  try {
    if (expired()) return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'load_state', { timed_out: true });
    // 1. Load & verify L2 (irreplaceable tombstones), L3 hot index, and archive manifest.
    let l2Assets = providedL2;
    if (l2Path || !l2Assets) {
      if (!l2Path) {
        return failSafeReturn(ERROR_CODES.TOMBSTONE_STATE_UNKNOWN, 'load_l2');
      }
      const l2Res = loadL2Assets(l2Path);
      if (!l2Res.ok) {
        return failSafeReturn(l2Res.code ?? 'l2_corrupt', 'load_l2');
      }
      l2Assets = l2Res.assets;
    }

    let manifest = providedManifest;
    if (!manifest) {
      if (!manifestPath) {
        return failSafeReturn(ERROR_CODES.ARCHIVE_NOT_FOUND, 'load_manifest');
      }
      const mRes = loadManifest(manifestPath);
      if (!mRes.ok) {
        return failSafeReturn(mRes.code ?? 'manifest_corrupt', 'load_manifest');
      }
      manifest = mRes.manifest;
    }

    let cached = providedHotIndex;
    if (hotIndexPath) {
      const loaded = loadHotIndex(hotIndexPath);
      if (!loaded.ok) return failSafeReturn(loaded.code, 'load_hot_index');
      if (loaded.existed) cached = loaded.hotIndex;
    }
    const hotIndex = verifiedHotIndex(l2Assets, manifest, cached);

    if (expired()) {
      return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'load_state', { timed_out: true });
    }

    // Always strip any newly-tombstoned entries in memory before matching (Discipline #1).
    const cleanHot = invalidateTombstonedEntries(
      hotIndex,
      manifest,
      l2Assets.tombstones
    ).hotIndex;

    // 2. Stage C — Deterministic hot-layer matching (zero cold IO).
    const matchRes = matchHotEntries(cleanHot.entries, { text, scope });
    filtered = matchRes.cross_scope_filtered_count;
    if (typeof scope === 'string' && scope.trim()) {
      allowed = new Set(cleanHot.entries.filter(e => e.scope === scope).map(e => e.capsule_id));
    }
    const matchedIds = matchRes.candidates.map((c) => c.capsule_id);

    if (expired()) {
      return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'match_c', {
        timed_out: true,
        matched_capsule_ids: matchedIds,
      });
    }

    // 3. Stage E1 — Pre-unpack gate (scope, hard expiry, cooldown + retry idempotency, <=5 cap).
    const retry = verifyRetry(retrySnapshot, scope, turn_id, text, now_ts,
      cached ? cleanHot.usage : null);
    const gates = retry
      ? bindRetryGates(gateAuthority, id => retry.ids.has(id) ? retrySnapshot.now_ts : null)
      : { runGateE1, runGateE2 };
    const e1Res = gates.runGateE1(matchRes.candidates, {
      scope,
      now_ts, usageMap: cleanHot.usage,
      budgets: effectiveBudgets,
      explicitRecall,
      cooldownMs,
    });
    const e1PassedIds = e1Res.passed.map((c) => c.capsule_id);

    if (expired()) return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'match_c', { timed_out: true });

    const deliveryId = typeof turn_id === 'string' && turn_id.trim() ? turn_id : randomUUID();
    let nextHotIndex = cleanHot;
    // Fast path: nothing passed E1 -> never touch cold disk.
    if (e1Res.passed.length === 0) {
      const elapsedMs = performance.now() - startMs;
      const shadowRec = logTurn({
        matched_capsule_ids: matchedIds,
        e1_passed_ids: [],
        e1_rejected: [...matchRes.rejected, ...e1Res.rejected],
        e2_accepted_ids: [],
        e2_rejected: [],
        injected_count: 0,
        estimated_tokens: 0,
        elapsed_ms: elapsedMs,
        timed_out: false,
        degraded: false,
      });
      return {
        ok: true,
        mode: safeMode,
        injectText: '',
        artifactMarkdown: '',
        degraded: false,
        timed_out: false,
        hotIndex: nextHotIndex,
        match: matchRes,
        e1: e1Res,
        e2: { accepted: [], rejected: [], total_estimated_tokens: 0 },
        bundle: { groups: [], summary_stats: { trna_count: 0, ob_count: 0, merged_same_origin_count: 0 } },
        shadow_record: shadowRec,
        diagnostics: { errors, unpack_errors: [], elapsed_ms: Number(elapsedMs.toFixed(2)) },
      };
    }

    // 4. Stage D — Fail-closed cold unpack with shared deadline & L2 tombstones.
    const unpackedItems = [];
    for (const cand of e1Res.passed) {
      if (expired()) {
        return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'cold_unpack', {
          timed_out: true,
          matched_capsule_ids: matchedIds,
          e1_passed_ids: e1PassedIds,
          e1_rejected: e1Res.rejected,
        });
      }
      const unpacked = unpackCapsuleCold(manifest, cand.entry, {
        l2Assets,
        deadlineMs,
        maxBytes: effectiveBudgets.maxColdScanBytes,
        maxLineBytes: effectiveBudgets.maxLineBytes, allowedRoots,
      });
      if (expired()) return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'cold_unpack', { timed_out: true });
      if (!unpacked.ok) {
        if (unpacked.timed_out || unpacked.code === ERROR_CODES.TURN_TIMEOUT) {
          return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'cold_unpack', {
            timed_out: true,
            capsule_id: cand.capsule_id,
            matched_capsule_ids: matchedIds,
            e1_passed_ids: e1PassedIds,
            e1_rejected: e1Res.rejected,
          });
        }
        const event_id = unpackErrors.length + 1;
        unpackErrors.push({
          event_id,
          capsule_id: cand.capsule_id,
          code: unpacked.code,
          d_ref_broken: Boolean(unpacked.d_ref_broken),
        });
        errors.push({
          event_id,
          code: unpacked.code,
          stage: 'cold_unpack',
          capsule_id: cand.capsule_id,
        });
      }
      unpackedItems.push({
        capsule_id: cand.capsule_id,
        candidate: cand,
        entry: cand.entry,
        unpacked,
      });
    }

    if (expired()) {
      return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'post_unpack', {
        timed_out: true,
        matched_capsule_ids: matchedIds,
        e1_passed_ids: e1PassedIds,
        e1_rejected: e1Res.rejected,
      });
    }

    // 5. Stage E2 — Post-unpack gate (integrity, dedup, relative-time guard, hard budget).
    const e2Res = gates.runGateE2(unpackedItems, {
      now_ts,
      budgets: effectiveBudgets,
      explicitRecall,
      staleUnspecifiedPolicy,
    });
    const e2AcceptedIds = e2Res.accepted.map((a) => a.capsule_id);

    if (expired()) return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'post_unpack', { timed_out: true });

    // 6. Stage G — Merge & render independent read-only evidence block.
    const bundle = mergeMemoryBundle({
      scope,
      trnaItems: e2Res.accepted,
      obItems, expired,
    });
    if (bundle.timed_out) return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'render_g', { timed_out: true });
    const rendered = renderTrnaBlock(bundle, {
      scope, expired, maxTokens: effectiveBudgets.e2MaxTokens,
      mode: safeMode,
      now_ts,
    });

    if (rendered.timed_out || expired()) {
      return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'render_g', {
        timed_out: true,
        matched_capsule_ids: matchedIds,
        e1_passed_ids: e1PassedIds,
        e1_rejected: e1Res.rejected,
        e2_accepted_ids: e2AcceptedIds,
        e2_rejected: e2Res.rejected,
      });
    }

    // 7. Persist candidates only. A render is not proof of delivery.
    const retained = new Set(rendered.rendered_capsule_ids);
    const dropped = new Set(e2Res.rejected.filter(r => r.reason === 'budget_exceeded')
      .map(r => r.capsule_id));
    for (const id of e2AcceptedIds) if (!retained.has(id)) dropped.add(id);
    if (deliveryId !== turn_id) usageKey = usageTurnKey(deliveryId);
    const usageEvents = e1PassedIds.filter(id => !dropped.has(id))
      .map(capsule_id => ({ capsule_id, type: 'candidate', turn_id: usageKey, now_ts }));
    const storage = { hotIndexPath: persistUsage ? hotIndexPath : null, l2Path, l2Assets, manifest };
    if (storage.hotIndexPath) {
      if (expired()) return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'render_g', { timed_out: true });
      nextHotIndex = commitUsageEvents({
        ...storage, base: cleanHot, events: usageEvents, deadlineMs,
      });
      if (expired()) return failSafeReturn(ERROR_CODES.TURN_TIMEOUT, 'render_g', { timed_out: true });
    } else {
      for (const event of usageEvents) {
        nextHotIndex = recordCapsuleUsage(nextHotIndex, event.capsule_id, event.type, event);
      }
    }

    let receipt = null, pendingDelivery = null;
    if (safeMode === 'active' && rendered.injectText && rendered.rendered_capsule_ids.length) {
      pendingDelivery = Object.freeze({
        turn_id: deliveryId, scope, now_ts,
        capsule_ids: Object.freeze([...new Set(rendered.rendered_capsule_ids)]),
      });
      const state = retry?.state ?? {
        closed: false, requiresLedger: Boolean(storage.hotIndexPath || providedHotIndex),
        numbers: new Map(pendingDelivery.capsule_ids.map(id =>
          [id, candidateNumber(nextHotIndex.usage[id], deliveryId)])),
      };
      // A retry may narrow the original set, never expand it or renew the TTL.
      const allowedIds = pendingDelivery.capsule_ids.filter(id => !retry || retry.ids.has(id));
      if (allowedIds.length && typeof text === 'string' && validTime(now_ts)) {
        receipt = Object.freeze({ turn_id: deliveryId, scope, now_ts: retry ? retrySnapshot.now_ts : now_ts,
          text_hash: textHash(text), allowed_capsule_ids: Object.freeze(allowedIds) });
        issuedRetries.set(receipt, state);
      }
      deliveries.set(pendingDelivery, { ...storage, base: nextHotIndex, state, usageKey });
    }

    const elapsedMs = performance.now() - startMs;
    const shadowRec = logTurn({
      matched_capsule_ids: matchedIds,
      e1_passed_ids: e1PassedIds,
      e1_rejected: [...matchRes.rejected, ...e1Res.rejected],
      e2_accepted_ids: e2AcceptedIds,
      e2_rejected: e2Res.rejected,
      injected_count: 0,
      estimated_tokens: rendered.estimated_tokens,
      elapsed_ms: elapsedMs,
      timed_out: false,
      degraded: unpackErrors.length > 0 && e2AcceptedIds.length === 0,
    });

    return {
      ok: true,
      mode: safeMode,
      injectText: rendered.injectText,
      pendingDelivery,
      retrySnapshot: receipt,
      artifactMarkdown: rendered.artifactMarkdown,
      degraded: unpackErrors.length > 0 && e2AcceptedIds.length === 0,
      timed_out: false,
      hotIndex: nextHotIndex,
      match: matchRes,
      e1: e1Res,
      e2: e2Res,
      bundle,
      rendered,
      shadow_record: shadowRec,
      diagnostics: {
        budget_dropped_count: dropped.size,
        invalid_ob_dropped_count: bundle.summary_stats.invalid_ob_dropped_count ?? 0,
        ob_truncated_count: bundle.summary_stats.ob_truncated_count ?? 0,
        errors,
        unpack_errors: unpackErrors,
        elapsed_ms: Number(elapsedMs.toFixed(2)),
      },
    };
  } catch (err) {
    let code = 'unexpected_error';
    try {
      code = shadowErrorCode(err?.code ?? code);
    } catch { /* An exception may itself have a throwing code getter. */ }
    return failSafeReturn(code, 'pipeline_catch', { timed_out: code === ERROR_CODES.TURN_TIMEOUT });
  }
}

export {
  DEFAULT_BUDGETS,
  ERROR_CODES,
  SWITCH_MODES,
  loadManifest,
  saveManifestAtomic,
  registerArchive,
  rebuildManifestFromL2Tombstones,
  unpackCapsuleCold,
  unpackDRef,
  readColdEventsFile,
  loadL2Assets,
  verifiedHotIndex,
  commitUsageEvents,
  saveL2AssetsAtomic,
  loadHotIndex,
  saveHotIndexAtomic,
  rebuildHotIndexFromL2,
  recordCapsuleUsage,
  upsertManualCapsule,
  addL2Tombstone,
  linkObEvidence,
  invalidateTombstonedEntries,
  loadWatermark,
  saveWatermarkAtomic,
  sealColdSegment,
  scanNewColdEvents,
  commitIndexedCapsules,
  matchHotEntries,
  runGateE1,
  runGateE2,
  mergeMemoryBundle,
  renderTrnaBlock,
  sanitizeReadonlyText,
  canonicalDRefKey,
  buildShadowRecord,
  appendShadowRecord,
  readShadowRecords,
  getShadowHealth,
  buildDiagnosticsSnapshot,
};
