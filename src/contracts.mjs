/**
 * tRNA Memory — Frozen Phase 0 Contracts & Invariants (v0.4 + T1 Audit Hardening)
 *
 * Zero external dependencies, pure Node.js ESM (>= 20).
 * Every module (M1–M7) imports canonical constants, validators, and hash helpers
 * from here to prevent schema drift across tasks.
 */

import crypto from 'node:crypto';

export function validTime(value, allowDate = false) {
  if (typeof value !== 'string') return false;
  const date = value.slice(0, 10);
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date) return false;
  if (allowDate && date === value) return true;
  return /^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value.slice(10))
    && Number.isFinite(Date.parse(value));
}

export function normalizeNowTs(value) {
  return typeof value === 'string' && value.length === 10 && validTime(value, true)
    ? value + 'T23:59:59.999Z' : value;
}

export function onlyFields(record, fields) {
  return isPlainObject(record) && Object.keys(record).every(key => fields.includes(key));
}

export function normalizeTurnId(id) {
  if (typeof id !== 'string') return id;
  if (Buffer.byteLength(id) > 128) return 'sha256:' + crypto.createHash('sha256').update(id).digest('hex');
  // Escape the escape prefix too, so raw IDs cannot impersonate either namespace.
  return /^(sha256:|raw:)/.test(id) ? 'raw:' + id : id;
}

export function archiveKey(streamId, archiveId) {
  if (![streamId, archiveId].every(id => typeof id === 'string' && id.trim())) {
    throw new TypeError('invalid archive identifiers');
  }
  return JSON.stringify([streamId, archiveId]);
}

// Legacy keys have no escaping. Never guess which separator was intended.
export function migrateArchiveKey(key) {
  let pair;
  try { pair = JSON.parse(key); } catch {
    if (key.indexOf('::') < 0 || key.indexOf('::') !== key.lastIndexOf('::')) {
      throw new TypeError('ambiguous or invalid legacy archive key');
    }
    pair = key.split('::');
  }
  if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError('invalid archive key');
  return archiveKey(...pair);
}

export const SCHEMA_VERSION = 1;

export const SWITCH_MODES = Object.freeze(['off', 'shadow', 'active']);

export const TEMPORAL_SCOPES = Object.freeze(['long_term', 'short_term', 'unspecified']);

export const D_REF_STATUSES = Object.freeze(['active', 'tombstoned', 'corrupt']);

export const DEFAULT_BUDGETS = Object.freeze({
  e1MaxCandidates: 5,
  e2MaxInjectedSegments: 3,
  e2MaxTokens: 1200,
  turnTimeoutMs: 200,
  staleRelativeDays: 14,
  maxColdScanBytes: 16 * 1024 * 1024,
});

export const ERROR_CODES = Object.freeze({
  ARCHIVE_NOT_FOUND: 'archive_not_found',
  FILE_MISSING: 'file_missing',
  D_REF_BROKEN: 'd_ref_broken',
  D_REF_TOMBSTONED: 'd_ref_tombstoned',
  TOMBSTONE_STATE_UNKNOWN: 'tombstone_state_unknown',
  D_REF_HASH_MISMATCH: 'd_ref_hash_mismatch',
  D_REF_SEQ_OUT_OF_RANGE: 'd_ref_seq_out_of_range',
  D_REF_CORRUPT_LINE: 'd_ref_corrupt_line',
  D_REF_INVALID: 'd_ref_invalid',
  HOT_ENTRY_RAW_TEXT_FORBIDDEN: 'hot_entry_raw_text_forbidden',
  HOT_ENTRY_INVALID: 'hot_entry_invalid',
  TURN_TIMEOUT: 'turn_timeout',
  COLD_SCAN_LIMIT_EXCEEDED: 'cold_scan_limit_exceeded',
});

/**
 * Forbidden raw-text field names anywhere inside a hot_entry tree (Discipline #2).
 */
export const FORBIDDEN_HOT_FIELDS = Object.freeze([
  'text',
  'raw_text',
  'rawText',
  'content',
  'body',
  'transcript',
  'excerpt',
  'snippet',
  'quote',
  'quotes',
  'messages',
  'turns',
]);

export const ALLOWED_D_REF_FIELDS = Object.freeze([
  'stream_id',
  'archive_id',
  'seq_start',
  'seq_end',
  'content_sha256',
  'status',
]);

export const ALLOWED_HOT_ENTRY_FIELDS = Object.freeze([
  'capsule_id',
  'scope',
  'keys',
  'aliases',
  'min_hits',
  'exclude',
  'temporal_scope',
  'valid_until',
  'd_ref',
  'linked_d_refs',
]);

export const ALLOWED_TOMBSTONE_FIELDS = Object.freeze([
  'stream_id',
  'archive_id',
  'seq_start',
  'seq_end',
  'reason',
  'deleted_at',
]);

export const ALLOWED_USAGE_FIELDS = Object.freeze([
  'candidate_count',
  'injected_count',
  'confirmed_count',
  'last_injected_at',
  'last_injected_turn_ids',
  'last_candidate_turn_ids',
  'last_confirmed_turn_ids',
]);

export const MAX_DEDUP_TURN_IDS = 100;

const FORBIDDEN_HOT_FIELD_SET = new Set(FORBIDDEN_HOT_FIELDS);
const ALLOWED_D_REF_FIELD_SET = new Set(ALLOWED_D_REF_FIELDS);
const ALLOWED_HOT_ENTRY_FIELD_SET = new Set(ALLOWED_HOT_ENTRY_FIELDS);
const ALLOWED_TOMBSTONE_FIELD_SET = new Set(ALLOWED_TOMBSTONE_FIELDS);
const ALLOWED_USAGE_FIELD_SET = new Set(ALLOWED_USAGE_FIELDS);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate and project one cold event into its canonical, hash-protected fields.
 * Rejects non-contract types (e.g. object/array masquerading as text/role/ts).
 */
export function projectCanonicalEvent(ev) {
  if (!isPlainObject(ev)) {
    return { ok: false, error: 'event must be a plain object' };
  }
  if (!Number.isSafeInteger(ev.seq) || ev.seq < 1) {
    return { ok: false, error: 'event.seq must be a positive safe integer' };
  }
  if (typeof ev.ts !== 'string') {
    return { ok: false, error: 'event.ts must be a string' };
  }
  if (typeof ev.role !== 'string') {
    return { ok: false, error: 'event.role must be a string' };
  }
  if (typeof ev.text !== 'string') {
    return { ok: false, error: 'event.text must be a string' };
  }
  return {
    ok: true,
    event: {
      seq: ev.seq,
      ts: ev.ts,
      role: ev.role,
      text: ev.text,
    },
  };
}

/**
 * Canonical SHA-256 hash over an immutable cold segment's ordered events.
 * Strictly requires contract types (no String() coercion of objects/arrays).
 *
 * @param {Array<{seq: number, ts: string, role: string, text: string}>} events
 * @returns {string} lowercase hex sha256
 */
export function computeSegmentHash(events) {
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error('computeSegmentHash requires a non-empty array of events');
  }
  const canonical = [];
  for (let i = 0; i < events.length; i += 1) {
    const projected = projectCanonicalEvent(events[i]);
    if (!projected.ok) {
      throw new TypeError(`events[${i}]: ${projected.error}`);
    }
    canonical.push(projected.event);
  }
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonical), 'utf8')
    .digest('hex');
}

/**
 * Recursively scan any value for forbidden raw-text field names.
 */
function findForbiddenFieldPath(value, currentPath = '', seen = new Set()) {
  if (!value || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenFieldPath(value[i], `${currentPath}[${i}]`, seen);
      if (hit) return hit;
    }
    return null;
  }

  for (const key of Object.keys(value)) {
    const nextPath = currentPath ? `${currentPath}.${key}` : key;
    if (FORBIDDEN_HOT_FIELD_SET.has(key) && value[key] !== undefined) {
      return nextPath;
    }
    const hit = findForbiddenFieldPath(value[key], nextPath, seen);
    if (hit) return hit;
  }
  return null;
}

/**
 * Strictly validate a single deletion tombstone record (Audit #2).
 * Rejects stringified integers (e.g. seq_start: "1") and unknown fields.
 */
export function validateTombstone(t) {
  const errors = [];
  if (!isPlainObject(t)) {
    return { ok: false, errors: ['tombstone must be a plain object'] };
  }
  for (const key of Object.keys(t)) {
    if (!ALLOWED_TOMBSTONE_FIELD_SET.has(key)) {
      errors.push(`unknown field "${key}" on tombstone is forbidden`);
    }
  }
  if (typeof t.stream_id !== 'string' || !t.stream_id.trim()) {
    errors.push('tombstone.stream_id must be a non-empty string');
  }
  if (typeof t.archive_id !== 'string' || !t.archive_id.trim()) {
    errors.push('tombstone.archive_id must be a non-empty string');
  }
  if (!Number.isSafeInteger(t.seq_start) || t.seq_start < 1) {
    errors.push('tombstone.seq_start must be a positive safe integer');
  }
  if (!Number.isSafeInteger(t.seq_end) || t.seq_end < 1) {
    errors.push('tombstone.seq_end must be a positive safe integer');
  }
  if (
    Number.isSafeInteger(t.seq_start) &&
    Number.isSafeInteger(t.seq_end) &&
    t.seq_end < t.seq_start
  ) {
    errors.push('tombstone.seq_end must be >= seq_start');
  }
  if (t.reason !== undefined && t.reason !== null && typeof t.reason !== 'string') {
    errors.push('tombstone.reason must be a string or null');
  }
  if (t.deleted_at !== undefined && t.deleted_at !== null && !validTime(t.deleted_at)) {
    errors.push('tombstone.deleted_at must be a string or null');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Strictly validate an array of tombstones; any invalid element fails the whole list.
 */
export function validateTombstonesList(list) {
  if (!Array.isArray(list)) {
    return { ok: false, errors: ['tombstones must be an array'] };
  }
  for (let i = 0; i < list.length; i += 1) {
    const check = validateTombstone(list[i]);
    if (!check.ok) {
      return {
        ok: false,
        errors: check.errors.map((e) => `tombstones[${i}]: ${e}`),
      };
    }
  }
  return { ok: true, errors: [] };
}

/**
 * Strictly validate a hotIndex.usage record (Audit #5 + #6).
 * Rejects unknown keys (preventing raw-text smuggling via usage.c.text).
 */
export function validateUsageRecord(rec) {
  const errors = [];
  if (!isPlainObject(rec)) {
    return { ok: false, errors: ['usage record must be a plain object'] };
  }
  const forbiddenPath = findForbiddenFieldPath(rec);
  if (forbiddenPath) {
    return {
      ok: false,
      code: ERROR_CODES.HOT_ENTRY_RAW_TEXT_FORBIDDEN,
      errors: [`forbidden raw-text field "${forbiddenPath}" found on usage record`],
    };
  }
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_USAGE_FIELD_SET.has(key)) {
      errors.push(`unknown field "${key}" on usage record is forbidden`);
    }
  }
  for (const counter of ['candidate_count', 'injected_count', 'confirmed_count']) {
    if (rec[counter] !== undefined && (!Number.isSafeInteger(rec[counter]) || rec[counter] < 0)) {
      errors.push(`usage.${counter} must be a non-negative safe integer`);
    }
  }
  if (
    rec.last_injected_at !== undefined &&
    rec.last_injected_at !== null &&
    !validTime(rec.last_injected_at)
  ) {
    errors.push('usage.last_injected_at must be a string or null');
  }
  for (const listField of [
    'last_injected_turn_ids',
    'last_candidate_turn_ids',
    'last_confirmed_turn_ids',
  ]) {
    if (rec[listField] !== undefined) {
      if (
        !Array.isArray(rec[listField]) ||
        !rec[listField].every((id) => typeof id === 'string' && id.trim().length > 0)
      ) {
        errors.push(`usage.${listField} must be an array of non-empty strings`);
      } else if (rec[listField].length > MAX_DEDUP_TURN_IDS) {
        errors.push(`usage.${listField} exceeds MAX_DEDUP_TURN_IDS (${MAX_DEDUP_TURN_IDS})`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Validate a unified cold-layer pointer `d_ref` with strict field whitelist.
 */
export function validateDRef(dRef) {
  const errors = [];
  if (!isPlainObject(dRef)) {
    return { ok: false, errors: ['d_ref must be a plain object'] };
  }
  for (const key of Object.keys(dRef)) {
    if (!ALLOWED_D_REF_FIELD_SET.has(key)) {
      errors.push(`unknown field "${key}" on d_ref is forbidden`);
    }
  }
  if (typeof dRef.stream_id !== 'string' || !dRef.stream_id.trim()) {
    errors.push('d_ref.stream_id must be a non-empty string');
  }
  if (typeof dRef.archive_id !== 'string' || !dRef.archive_id.trim()) {
    errors.push('d_ref.archive_id must be a non-empty string');
  }
  if (!Number.isSafeInteger(dRef.seq_start) || dRef.seq_start < 1) {
    errors.push('d_ref.seq_start must be a positive integer >= 1');
  }
  if (!Number.isSafeInteger(dRef.seq_end) || dRef.seq_end < 1) {
    errors.push('d_ref.seq_end must be a positive integer >= 1');
  }
  if (
    Number.isSafeInteger(dRef.seq_start) &&
    Number.isSafeInteger(dRef.seq_end) &&
    dRef.seq_end < dRef.seq_start
  ) {
    errors.push('d_ref.seq_end must be >= d_ref.seq_start');
  }
  if (
    typeof dRef.content_sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(dRef.content_sha256)
  ) {
    errors.push('d_ref.content_sha256 must be a 64-character hex SHA-256 digest');
  }
  const status = dRef.status ?? 'active';
  if (!D_REF_STATUSES.includes(status)) {
    errors.push(`d_ref.status must be one of ${D_REF_STATUSES.join(', ')}`);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Enforce Engineering Discipline #2: no raw dialogue text anywhere in a hot_entry
 * (recursively checks nested objects/arrays AND rejects unknown top-level keys).
 */
export function assertHotEntryNoRawText(entry) {
  if (!isPlainObject(entry)) {
    return { ok: false, code: ERROR_CODES.HOT_ENTRY_INVALID, reason: 'entry must be a plain object' };
  }
  const forbiddenPath = findForbiddenFieldPath(entry);
  if (forbiddenPath) {
    return {
      ok: false,
      code: ERROR_CODES.HOT_ENTRY_RAW_TEXT_FORBIDDEN,
      reason: `forbidden raw-text field "${forbiddenPath}" found on hot_entry`,
    };
  }
  return { ok: true };
}

/**
 * Strictly extract all d_ref pointers from a hot_entry without silently
 * dropping nulls or ignoring malformed linked_d_refs containers.
 */
export function extractCapsuleDRefsStrict(entry) {
  if (!isPlainObject(entry)) {
    return { ok: false, error: 'hot_entry must be a plain object' };
  }
  const refs = [];
  if (entry.d_ref !== undefined) {
    if (!isPlainObject(entry.d_ref)) {
      return { ok: false, error: 'hot_entry.d_ref must be a plain object when provided' };
    }
    refs.push(entry.d_ref);
  }
  if (entry.linked_d_refs !== undefined) {
    if (!Array.isArray(entry.linked_d_refs)) {
      return { ok: false, error: 'hot_entry.linked_d_refs must be an array when provided' };
    }
    for (let i = 0; i < entry.linked_d_refs.length; i += 1) {
      if (!isPlainObject(entry.linked_d_refs[i])) {
        return {
          ok: false,
          error: `hot_entry.linked_d_refs[${i}] must be a plain d_ref object`,
        };
      }
      refs.push(entry.linked_d_refs[i]);
    }
  }
  if (refs.length === 0) {
    return { ok: false, error: 'hot_entry must have d_ref or non-empty linked_d_refs' };
  }
  return { ok: true, refs };
}

/**
 * Validate a hot_entry object with strict top-level and nested field whitelists.
 */
export function validateHotEntry(entry) {
  const noRaw = assertHotEntryNoRawText(entry);
  if (!noRaw.ok) {
    return { ok: false, errors: [noRaw.reason], code: noRaw.code };
  }
  const errors = [];
  for (const key of Object.keys(entry)) {
    if (!ALLOWED_HOT_ENTRY_FIELD_SET.has(key)) {
      errors.push(`unknown field "${key}" on hot_entry is forbidden`);
    }
  }
  if (typeof entry.capsule_id !== 'string' || !entry.capsule_id.trim()) {
    errors.push('capsule_id must be a non-empty string');
  } else if (['__proto__', 'constructor', 'prototype'].includes(entry.capsule_id)) {
    errors.push('reserved capsule_id');
  }
  if (typeof entry.scope !== 'string' || !entry.scope.trim()) {
    errors.push('scope must be a non-empty string');
  }
  if (!Array.isArray(entry.keys) || entry.keys.length === 0 || !entry.keys.every((k) => typeof k === 'string' && k.trim())) {
    errors.push('keys must be a non-empty array of non-empty strings');
  }
  if (entry.aliases !== undefined) {
    if (!isPlainObject(entry.aliases)) {
      errors.push('aliases must be a Record<string, string[]>');
    } else {
      for (const [k, list] of Object.entries(entry.aliases)) {
        if (!Array.isArray(entry.keys) || !entry.keys.includes(k)) errors.push('alias must belong to a confirmed key');
        if (!Array.isArray(list) || !list.every((a) => typeof a === 'string' && a.trim())) {
          errors.push(`aliases["${k}"] must be an array of non-empty strings`);
        }
      }
    }
  }
  if (entry.min_hits !== undefined) {
    if (!Number.isSafeInteger(entry.min_hits) || entry.min_hits < 1) {
      errors.push('min_hits must be a positive integer >= 1');
    }
  }
  if (entry.exclude !== undefined) {
    if (!Array.isArray(entry.exclude) || !entry.exclude.every((x) => typeof x === 'string' && x.trim())) {
      errors.push('exclude must be an array of non-empty strings');
    }
  }
  const temporalScope = entry.temporal_scope ?? 'unspecified';
  if (!TEMPORAL_SCOPES.includes(temporalScope)) {
    errors.push(`temporal_scope must be one of ${TEMPORAL_SCOPES.join(', ')}`);
  }
  if (entry.valid_until !== undefined && entry.valid_until !== null) {
    if (!validTime(entry.valid_until, true)) {
      errors.push('valid_until must be a valid ISO date/timestamp string or null');
    }
  }

  const extracted = extractCapsuleDRefsStrict(entry);
  if (!extracted.ok) {
    errors.push(extracted.error);
  } else {
    for (let i = 0; i < extracted.refs.length; i += 1) {
      const check = validateDRef(extracted.refs[i]);
      if (!check.ok) {
        errors.push(`ref[${i}]: ${check.errors.join('; ')}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    code: errors.length === 0 ? null : ERROR_CODES.HOT_ENTRY_INVALID,
  };
}

/**
 * Convenience helper returning validated refs list (returns empty array if malformed;
 * security-critical callers must use extractCapsuleDRefsStrict).
 */
export function getCapsuleDRefs(entry) {
  const extracted = extractCapsuleDRefsStrict(entry);
  return extracted.ok ? extracted.refs : [];
}

/**
 * Rough token estimator matching stm-buffer's zero-dependency budget heuristic:
 * CJK chars ~1 token each; ASCII/other words ~1 token per 4 chars.
 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || !text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return cjk + Math.ceil(other / 4);
}
