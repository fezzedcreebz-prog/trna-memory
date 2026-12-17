/**
 * tRNA Memory — L2 Manual Assets & L3 Rebuildable Hot Index (Phase 1 / M3)
 *
 * Physical separation:
 *   - L2 (manual assets): irreplaceable human-curated capsules, OB evidence map,
 *     corrections. Persisted independently and never auto-pruned.
 *   - L3 (hot index): rebuildable projection of live capsules + usage accounting.
 *     Contains ZERO raw dialogue text (Engineering Discipline #2).
 *
 * Pure Node.js ESM (>= 20). Only Node built-ins are used.
 */

import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import {
  SCHEMA_VERSION,
  ERROR_CODES,
  MAX_DEDUP_TURN_IDS, normalizeTurnId, normalizeNowTs,
  validateHotEntry,
  assertHotEntryNoRawText,
  getCapsuleDRefs,
  validateDRef,
  validateTombstone,
  validateTombstonesList,
  validateUsageRecord, onlyFields,
} from './contracts.mjs';
import { isRangeTombstoned } from './archive-manifest.mjs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function dictionary(value) {
  return Object.assign(Object.create(null), isPlainObject(value) ? value : {});
}

function deepCloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function atomicWriteJson(filePath, value, label) {
  if (!isNonEmptyString(filePath)) {
    throw new TypeError(`${label} requires a non-empty filePath`);
  }
  const serialized = JSON.stringify(value, null, 2);
  if (typeof serialized !== 'string') {
    throw new TypeError(`${label} value must be JSON-serializable`);
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, `${serialized}\n`, 'utf8');
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(tmpPath, filePath); break; }
      catch (err) {
        if (process.platform !== 'win32' || attempt >= 5 ||
            !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
        // Synchronous API. Five sleeps total at most 31 ms.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 ** attempt);
      }
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of the temp file; keep the original error.
    }
    throw err;
  }
}

function readJsonFile(filePath, corruptCode, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: true, missing: true };
    }
    return {
      ok: false,
      code: corruptCode,
      error: `failed to read ${label}: ${err?.message ?? String(err)}`,
    };
  }
  try {
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return { ok: true, missing: false, parsed: JSON.parse(text) };
  } catch (err) {
    return {
      ok: false,
      code: corruptCode,
      error: `${label} JSON parse failed: ${err?.message ?? String(err)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// L2: manual, irreplaceable assets
// ---------------------------------------------------------------------------

export function createEmptyL2Assets() {
  return {
    schema_version: SCHEMA_VERSION,
    capsules: {},
    ob_evidence_map: {},
    corrections: [],
    tombstones: [],
  };
}

function validateL2Shape(assets) {
  if (!onlyFields(assets, ['schema_version', 'capsules', 'ob_evidence_map', 'corrections', 'tombstones'])) {
    return { ok: false, error: 'invalid L2 fields' };
  }
  if (assets.schema_version !== SCHEMA_VERSION) {
    return { ok: false, error: `L2 assets.schema_version must equal ${SCHEMA_VERSION}` };
  }
  if (!isPlainObject(assets.capsules)) {
    return { ok: false, error: 'L2 assets.capsules must be a plain object' };
  }
  if (!isPlainObject(assets.ob_evidence_map)) {
    return { ok: false, error: 'L2 assets.ob_evidence_map must be a plain object' };
  }
  if (!Array.isArray(assets.corrections)) {
    return { ok: false, error: 'L2 assets.corrections must be an array' };
  }
  const tombCheck = validateTombstonesList(assets.tombstones);
  if (!tombCheck.ok) {
    return { ok: false, code: ERROR_CODES.TOMBSTONE_STATE_UNKNOWN, error: tombCheck.errors.join('; ') };
  }
  for (const [id, entry] of Object.entries(assets.capsules)) {
    if (!isPlainObject(entry)) {
      return { ok: false, error: `L2 capsule "${id}" must be a plain object` };
    }
    const validation = validateHotEntry(entry);
    if (!validation.ok) {
      return {
        ok: false,
        error: `L2 capsule "${id}" is invalid: ${validation.errors.join('; ')}`,
      };
    }
    if (entry.capsule_id !== id) {
      return {
        ok: false,
        error: `L2 capsule map key "${id}" does not match capsule_id "${entry.capsule_id}"`,
      };
    }
  }
  for (const [bucketId, links] of Object.entries(assets.ob_evidence_map)) {
    if (!Array.isArray(links)) {
      return {
        ok: false,
        error: `L2 ob_evidence_map["${bucketId}"] must be an array`,
      };
    }
    for (let i = 0; i < links.length; i += 1) {
      const link = links[i];
      if (!onlyFields(link, ['claim_id', 'd_ref'])) {
        return {
          ok: false,
          error: `L2 ob_evidence_map["${bucketId}"][${i}] must be a plain object`,
        };
      }
      if (link.claim_id !== undefined && typeof link.claim_id !== 'string') {
        return {
          ok: false,
          error: `L2 ob_evidence_map["${bucketId}"][${i}].claim_id must be a string`,
        };
      }
      const refCheck = validateDRef(link.d_ref);
      if (!refCheck.ok) {
        return {
          ok: false,
          error: `L2 ob_evidence_map["${bucketId}"][${i}].d_ref invalid: ${refCheck.errors.join('; ')}`,
        };
      }
    }
  }
  return { ok: true };
}

/**
 * Load L2 manual assets.
 * Only explicit initialization may interpret a missing file as empty.
 * Corrupt JSON / invalid shape -> { ok: false, code: 'l2_corrupt', error }
 */
export function loadL2Assets(filePath, { allowCreate = false } = {}) {
  const read = readJsonFile(filePath, 'l2_corrupt', 'L2 assets');
  if (!read.ok) return read;
  if (read.missing) {
    if (allowCreate !== true) return { ok: false, code: ERROR_CODES.TOMBSTONE_STATE_UNKNOWN, error: 'L2 missing' };
    return { ok: true, assets: createEmptyL2Assets(), existed: false };
  }
  const shape = validateL2Shape(read.parsed);
  if (!shape.ok) {
    return { ok: false, code: shape.code ?? 'l2_corrupt', error: shape.error };
  }
  return { ok: true, assets: deepCloneJson(read.parsed), existed: true };
}

/**
 * Atomically save L2 manual assets: sibling temp file + rename.
 * Refuses to persist any capsule carrying raw-text fields or invalid schema.
 */
export function saveL2AssetsAtomic(filePath, assets, token) {
  assets = deepCloneJson(assets);
  const shape = validateL2Shape(assets);
  if (!shape.ok) {
    const err = new Error(shape.error);
    err.code = 'l2_invalid';
    throw err;
  }
  return writeLocked(filePath, token, () => {
    const current = loadL2Assets(filePath, { allowCreate: true });
    if (!current.ok) throw Object.assign(new Error(current.error), { code: current.code });
    for (const tombstone of current.assets.tombstones) {
      if (!assets.tombstones.some(t => isDeepStrictEqual(t, tombstone))) {
        throw Object.assign(new Error('stale L2 would discard deletions'), { code: 'stale_snapshot' });
      }
    }
    atomicWriteJson(filePath, assets, 'saveL2AssetsAtomic');
  });
}

function dRefKeyEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const statusA = a.status ?? 'active';
  const statusB = b.status ?? 'active';
  return (
    a.stream_id === b.stream_id &&
    a.archive_id === b.archive_id &&
    a.seq_start === b.seq_start &&
    a.seq_end === b.seq_end &&
    String(a.content_sha256).toLowerCase() === String(b.content_sha256).toLowerCase() &&
    statusA === statusB
  );
}

function sealedPointersEqual(existing, incoming) {
  if (!dRefKeyEqual(existing.d_ref, incoming.d_ref)) return false;
  const existingLinked = Array.isArray(existing.linked_d_refs) ? existing.linked_d_refs : [];
  const incomingLinked = Array.isArray(incoming.linked_d_refs) ? incoming.linked_d_refs : [];
  if (existingLinked.length !== incomingLinked.length) return false;
  for (let i = 0; i < existingLinked.length; i += 1) {
    if (!dRefKeyEqual(existingLinked[i], incomingLinked[i])) return false;
  }
  return true;
}

/**
 * Pure upsert of a manual capsule into L2 assets.
 * - Raw-text fields -> HOT_ENTRY_RAW_TEXT_FORBIDDEN
 * - Invalid hot_entry -> HOT_ENTRY_INVALID
 * - Changing any already-sealed d_ref / linked_d_refs -> sealed_segment_immutable
 * - Same capsule unchanged -> deduplicated: true
 * - Only keys/aliases/exclude/etc. changed with identical pointers -> allowed update
 */
export function upsertManualCapsule(assets, hotEntry) {
  const noRaw = assertHotEntryNoRawText(hotEntry);
  if (!noRaw.ok) {
    return {
      ok: false,
      code: ERROR_CODES.HOT_ENTRY_RAW_TEXT_FORBIDDEN,
      error: noRaw.reason,
      reason: noRaw.reason,
    };
  }
  if (!isPlainObject(assets) || !isPlainObject(assets.capsules)) {
    return {
      ok: false,
      code: ERROR_CODES.HOT_ENTRY_INVALID,
      error: 'assets must be an L2 assets object with a capsules map',
      reason: 'assets must be an L2 assets object with a capsules map',
    };
  }
  const validation = validateHotEntry(hotEntry);
  if (!validation.ok) {
    return {
      ok: false,
      code: validation.code ?? ERROR_CODES.HOT_ENTRY_INVALID,
      error: validation.errors.join('; '),
      reason: validation.errors.join('; '),
    };
  }

  const next = deepCloneJson(assets);
  const capsules = dictionary(next.capsules);
  if (!isPlainObject(next.ob_evidence_map)) next.ob_evidence_map = {};
  if (!Array.isArray(next.corrections)) next.corrections = [];
  next.schema_version = SCHEMA_VERSION;

  const id = hotEntry.capsule_id;
  const existing = Object.hasOwn(capsules, id) ? capsules[id] : null;
  if (existing) {
    if (!sealedPointersEqual(existing, hotEntry)) {
      const reason = `capsule "${id}" already has sealed cold pointers; appending or rewriting a sealed segment is forbidden`;
      return {
        ok: false,
        code: 'sealed_segment_immutable',
        error: reason,
        reason,
      };
    }
    const incomingClone = deepCloneJson(hotEntry);
    if (JSON.stringify(existing) === JSON.stringify(incomingClone)) {
      return { ok: true, assets: deepCloneJson(assets), deduplicated: true };
    }
    capsules[id] = incomingClone;
  } else {
    capsules[id] = deepCloneJson(hotEntry);
  }
  // Keep the public JSON shape identical before and after a disk round trip.
  next.capsules = { ...capsules };
  return { ok: true, assets: next, deduplicated: false };
}

/**
 * Pure link of a shared OB evidence pointer into ob_evidence_map[bucketId].
 */
export function linkObEvidence(assets, bucketId, { claim_id, d_ref } = {}) {
  if (!isNonEmptyString(bucketId)) {
    return { ok: false, code: 'ob_evidence_invalid', error: 'bucketId must be a non-empty string' };
  }
  if (claim_id !== undefined && !isNonEmptyString(claim_id)) {
    return { ok: false, code: 'ob_evidence_invalid', error: 'claim_id must be a non-empty string when provided' };
  }
  const refCheck = validateDRef(d_ref);
  if (!refCheck.ok) {
    return {
      ok: false,
      code: ERROR_CODES.D_REF_INVALID,
      error: `invalid d_ref: ${refCheck.errors.join('; ')}`,
    };
  }
  if (!isPlainObject(assets)) {
    return { ok: false, code: 'ob_evidence_invalid', error: 'assets must be an L2 assets object' };
  }

  const next = deepCloneJson(assets);
  next.ob_evidence_map = dictionary(next.ob_evidence_map);
  if (next.schema_version === undefined) next.schema_version = SCHEMA_VERSION;
  const list = Object.hasOwn(next.ob_evidence_map, bucketId) && Array.isArray(next.ob_evidence_map[bucketId])
    ? next.ob_evidence_map[bucketId]
    : [];
  const record = {
    ...(claim_id !== undefined ? { claim_id } : {}),
    d_ref: deepCloneJson(d_ref),
  };
  const already = list.some(
    (item) =>
      item &&
      (item.claim_id ?? undefined) === (record.claim_id ?? undefined) &&
      dRefKeyEqual(item.d_ref, record.d_ref)
  );
  if (already) {
    return { ok: true, assets: deepCloneJson(assets), deduplicated: true };
  }
  list.push(record);
  next.ob_evidence_map[bucketId] = list;
  next.ob_evidence_map = { ...next.ob_evidence_map };
  return { ok: true, assets: next, deduplicated: false };
}

// ---------------------------------------------------------------------------
// L3: rebuildable hot index projection
// ---------------------------------------------------------------------------

export function createEmptyHotIndex() {
  return {
    schema_version: SCHEMA_VERSION,
    entries: [],
    usage: {},
  };
}

function validateHotIndexShape(hotIndex) {
  if (!onlyFields(hotIndex, ['schema_version', 'entries', 'usage', 'l2_digest']) ||
      (hotIndex.l2_digest !== undefined &&
       (typeof hotIndex.l2_digest !== 'string' || !/^[0-9a-f]{64}$/.test(hotIndex.l2_digest)))) {
    return { ok: false, error: 'invalid hot index fields or L2 digest' };
  }
  if (hotIndex.schema_version !== SCHEMA_VERSION) {
    return { ok: false, error: `hot index.schema_version must equal ${SCHEMA_VERSION}` };
  }
  if (!Array.isArray(hotIndex.entries)) {
    return { ok: false, error: 'hot index.entries must be an array' };
  }
  if (!isPlainObject(hotIndex.usage)) {
    return { ok: false, error: 'hot index.usage must be a plain object' };
  }
  for (let i = 0; i < hotIndex.entries.length; i += 1) {
    const entry = hotIndex.entries[i];
    const validation = validateHotEntry(entry);
    if (!validation.ok) {
      return {
        ok: false,
        error: `hot index.entries[${i}] is invalid: ${validation.errors.join('; ')}`,
      };
    }
  }
  for (const [id, rec] of Object.entries(hotIndex.usage)) {
    const usageCheck = validateUsageRecord(rec);
    if (!usageCheck.ok) {
      return {
        ok: false,
        code: usageCheck.code,
        error: `hot index.usage["${id}"] is invalid: ${usageCheck.errors.join('; ')}`,
      };
    }
  }
  return { ok: true };
}

/**
 * Load L3 hot index.
 * Missing file -> { ok: true, hotIndex: <empty>, existed: false }
 * Corrupt JSON / invalid shape -> { ok: false, code: 'hot_index_corrupt', error }
 */
export function loadHotIndex(filePath) {
  const read = readJsonFile(filePath, 'hot_index_corrupt', 'hot index');
  if (!read.ok) return read;
  if (read.missing) {
    return { ok: true, hotIndex: createEmptyHotIndex(), existed: false };
  }
  const shape = validateHotIndexShape(read.parsed);
  if (!shape.ok) {
    return { ok: false, code: 'hot_index_corrupt', error: shape.error };
  }
  return { ok: true, hotIndex: deepCloneJson(read.parsed), existed: true };
}

// Canonicalize before ordering, acquiring or validating a writer token.
// Walk up to the nearest existing ancestor so aliases (8.3 short paths,
// junctions, or symlinks) resolve identically before and after mkdirSync.
export function lockIdentity(file) {
  let resolved = path.resolve(file);
  const missing = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native(cursor);
      resolved = missing.length ? path.join(real, ...missing.reverse()) : real;
      break;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const held = new WeakMap();
const busy = () => Object.assign(new Error('storage writer busy'), { code: 'storage_busy' });

// Publish fully written metadata with an exclusive hard link. A failed link
// cannot replace another writer, even when two recoveries race.
function publishLease(file) {
  const nonce = randomUUID();
  const tmp = file + '.' + nonce;
  const body = JSON.stringify({ pid: process.pid, timestamp: Date.now(), nonce });
  fs.writeFileSync(tmp, body, { flag: 'wx' });
  const release = () => {
    if (fs.readFileSync(file, 'utf8') !== body) throw busy();
    fs.unlinkSync(file);
  };
  let linked = false;
  try {
    try { fs.linkSync(tmp, file); linked = true; }
    finally { fs.unlinkSync(tmp); }
    return release;
  } catch (err) {
    if (linked) release();
    throw err;
  }
}

function expiredLease(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || Date.now() - Number(stat.mtimeMs) <= 60_000) throw busy();
  let owner;
  try { owner = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (err) { if (!(err instanceof SyntaxError)) throw err; }
  // Accept the old PID-only format until all previous leases have expired.
  const pid = typeof owner === 'number' ? owner : owner?.pid;
  if (Number.isFinite(owner?.timestamp) && Date.now() - owner.timestamp <= 60_000) throw busy();
  if (Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
    try { process.kill(pid, 0); throw busy(); }
    catch (err) { if (err.code !== 'ESRCH') throw busy(); }
  }
  return stat;
}

// Caller holds the parent guard. Renaming alone is not compare-and-swap:
// a delayed contender must recheck the generation under exclusive ownership.
function detach(file, stat) {
  const current = fs.lstatSync(file, { bigint: true });
  if (stat.ino !== current.ino || stat.ctimeNs !== current.ctimeNs) throw busy();
  const retired = file + '.' + randomUUID();
  fs.renameSync(file, retired);
  fs.unlinkSync(retired);
}

function guardedPublish(file, depth = 0) {
  try { return publishLease(file); }
  catch (err) { if (err.code !== 'EEXIST') throw err; }
  const stale = expiredLease(file);
  // Only a crash during stale-guard recovery needs another level.
  if (depth >= 8) throw busy();
  const unlock = guardedPublish(file + '.recover', depth + 1);
  return replaceUnderGuard(file, unlock, stale);
}

function replaceUnderGuard(file, unlock, stale) {
  let release;
  try {
    try {
      if (stale) detach(file, stale);
      else if (fs.existsSync(file)) detach(file, expiredLease(file));
      release = publishLease(file);
    } finally {
      try { unlock(); }
      catch (err) {
        // Retry a transient cleanup failure, still abort this acquisition.
        try { unlock(); } catch { /* Never remove a different owner. */ }
        throw err;
      }
    }
    return release;
  } catch (err) {
    release?.();
    throw err;
  }
}

function acquire(filePath) {
  const lock = filePath + '.lock';
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  try { return replaceUnderGuard(lock, guardedPublish(lock + '.recover')); }
  catch { throw busy(); }
}

export function withStorageLocks(paths, fn) {
  const files = [...new Set(paths.map(lockIdentity))].sort();
  const token = {};
  const release = [];
  try {
    for (const file of files) release.push(acquire(file));
    held.set(token, files);
    return fn(token);
  } finally {
    held.delete(token);
    for (const unlock of release.reverse()) unlock();
  }
}

function writeLocked(file, token, fn) {
  if (held.get(token)?.includes(lockIdentity(file))) return fn();
  return withStorageLocks([file], fn);
}

export function projectHotIndex(value) {
  const hot = deepCloneJson(value);
  const shape = validateHotIndexShape(hot);
  if (!shape.ok) throw Object.assign(new Error(shape.error), { code: 'hot_index_invalid' });
  if (hot.entries.length && !hot.l2_digest) throw new Error('L2 digest required');
  return hot;
}

export function saveHotIndexAtomic(filePath, hotIndex, token) {
  const projected = projectHotIndex(hotIndex);
  const locked = held.get(token)?.includes(lockIdentity(filePath));
  return writeLocked(filePath, token, () => {
    if (!locked && fs.existsSync(filePath)) {
      const current = loadHotIndex(filePath);
      if (!current.ok || !isDeepStrictEqual(current.hotIndex, projected)) {
        throw Object.assign(new Error('use incremental usage commit'), { code: 'stale_snapshot' });
      }
      return;
    }
    atomicWriteJson(filePath, projected, 'saveHotIndexAtomic');
  });
}

// Keep a bounded opaque key through candidate and ack writes without encoding twice.
const usageKeys = new WeakSet();
export function usageTurnKey(raw) {
  const key = Object.freeze({ id: normalizeTurnId(raw) });
  usageKeys.add(key);
  return key;
}

// Replay only this turn's events over the newest persisted ledger.
export function commitUsageEvents({ hotIndexPath, l2Path, l2Assets, manifest, base, events, deadlineMs = Infinity }) {
  return withStorageLocks(l2Path ? [hotIndexPath, l2Path] : [hotIndexPath], token => {
    if (l2Path) {
      const latest = loadL2Assets(l2Path);
      if (!latest.ok) throw Object.assign(new Error(latest.error), { code: latest.code });
      if (digestL2(latest.assets) !== digestL2(l2Assets)) {
        throw Object.assign(new Error('L2 changed during turn'), { code: 'stale_snapshot' });
      }
    }
    const disk = loadHotIndex(hotIndexPath);
    if (!disk.ok) throw Object.assign(new Error(disk.error), { code: disk.code });
    let next = verifiedHotIndex(l2Assets, manifest, disk.existed ? disk.hotIndex : base);
    for (const event of events) {
      next = recordCapsuleUsage(next, event.capsule_id, event.type, event);
    }
    if (disk.existed && isDeepStrictEqual(next, disk.hotIndex)) return next;
    if (performance.now() >= deadlineMs) {
      throw Object.assign(new Error('turn expired'), { code: ERROR_CODES.TURN_TIMEOUT });
    }
    saveHotIndexAtomic(hotIndexPath, next, token);
    return next;
  });
}

/**
 * Pure append of an irreplaceable deletion tombstone into L2 assets.
 * Survives deletion/rebuild of L3 archive-manifest.json.
 */
export function addL2Tombstone(
  assets,
  { stream_id, archive_id, seq_start, seq_end, reason, deleted_at } = {}
) {
  if (!isPlainObject(assets)) {
    throw new TypeError('addL2Tombstone requires an L2 assets object');
  }
  if (!isNonEmptyString(stream_id) || !isNonEmptyString(archive_id)) {
    throw new TypeError('addL2Tombstone requires non-empty stream_id and archive_id');
  }
  if (!Number.isSafeInteger(seq_start) || seq_start < 1 || !Number.isSafeInteger(seq_end) || seq_end < seq_start) {
    throw new RangeError('addL2Tombstone requires valid positive seq_start <= seq_end');
  }
  const next = deepCloneJson(assets);
  if (!validateTombstonesList(next.tombstones).ok) throw unknownTombstones();
  const record = {
    stream_id,
    archive_id,
    seq_start,
    seq_end,
    reason: reason === undefined ? 'user_deleted' : reason,
    deleted_at: deleted_at === undefined ? new Date().toISOString() : deleted_at,
  };
  const check = validateTombstone(record);
  if (!check.ok) {
    throw new TypeError(`addL2Tombstone invalid record: ${check.errors.join('; ')}`);
  }
  next.tombstones.push(record);
  return next;
}

function unknownTombstones() {
  return Object.assign(new Error('verified L2 tombstones required'), { code: ERROR_CODES.TOMBSTONE_STATE_UNKNOWN });
}

function digestL2(assets) {
  return createHash('sha256').update(JSON.stringify(assets)).digest('hex');
}

// A copied digest cannot authenticate modified L3 entries. Compare the entire
// ordered projection, including keys, scope, primary and linked pointers.
export function verifiedHotIndex(l2Assets, manifest, cached) {
  if (!validateTombstonesList(manifest?.tombstones).ok) throw unknownTombstones();
  const shape = validateL2Shape(l2Assets);
  if (!shape.ok) throw Object.assign(new Error(shape.error), { code: shape.code ?? 'l2_corrupt' });
  if (cached && !validateHotIndexShape(cached).ok) throw new TypeError('invalid hot index');
  const expected = Object.values(l2Assets.capsules)
    .filter(entry => !capsuleIsTombstoned(entry, manifest, l2Assets.tombstones));
  if (cached?.l2_digest === digestL2(l2Assets) && isDeepStrictEqual(cached.entries, expected)) return cached;
  return rebuildHotIndexFromL2(l2Assets, manifest, cached?.usage ?? {});
}

function capsuleIsTombstoned(entry, manifest, l2Tombstones = null) {
  const refs = getCapsuleDRefs(entry);
  return refs.some((ref) => isRangeTombstoned(manifest, ref, l2Tombstones));
}

/**
 * Pure rebuild of the L3 hot index from L2 assets + manifest tombstones.
 * - Never mutates L2.
 * - Drops any capsule where ANY referenced segment (d_ref or linked_d_refs)
 *   overlaps a tombstoned/deleted range.
 * - Preserves existing usage statistics.
 */
export function rebuildHotIndexFromL2(l2Assets, manifest, existingUsage = {}) {
  if (!isPlainObject(l2Assets) || !isPlainObject(l2Assets.capsules)) {
    throw new TypeError('rebuildHotIndexFromL2 requires L2 assets with a capsules map');
  }
  if (!validateTombstonesList(l2Assets.tombstones).ok) throw unknownTombstones();
  const shape = validateL2Shape(l2Assets);
  if (!shape.ok) throw new TypeError(shape.error);
  if (manifest && !Array.isArray(manifest.tombstones)) throw unknownTombstones();
  if (manifest && Array.isArray(manifest.tombstones)) {
    const mTombCheck = validateTombstonesList(manifest.tombstones);
    if (!mTombCheck.ok) {
      const err = new Error(`manifest tombstones invalid: ${mTombCheck.errors.join('; ')}`);
      err.code = 'manifest_tombstones_invalid';
      throw err;
    }
  }
  const entries = Object.values(l2Assets.capsules)
    .filter(entry => !capsuleIsTombstoned(entry, manifest, l2Assets.tombstones))
    .map(deepCloneJson);

  const usage = Object.create(null);
  if (isPlainObject(existingUsage)) {
    for (const [id, rec] of Object.entries(existingUsage)) {
      const uCheck = validateUsageRecord(rec);
      if (!uCheck.ok) {
        const err = new Error(`usage["${id}"] invalid: ${uCheck.errors.join('; ')}`);
        err.code = uCheck.code ?? ERROR_CODES.HOT_ENTRY_INVALID;
        throw err;
      }
      usage[id] = deepCloneJson(rec);
    }
  }
  return {
    schema_version: SCHEMA_VERSION,
    entries,
    usage: { ...usage },
    l2_digest: digestL2(l2Assets),
  };
}

/**
 * Pure invalidation: drop entries whose any referenced segment is tombstoned.
 * Returns { ok: true, hotIndex, entries, removed_capsule_ids }.
 */
export function invalidateTombstonedEntries(hotIndex, manifest, l2Tombstones = null) {
  const base = isPlainObject(hotIndex) ? deepCloneJson(hotIndex) : createEmptyHotIndex();
  if (!Array.isArray(base.entries)) base.entries = [];
  if (!isPlainObject(base.usage)) base.usage = {};
  if (base.schema_version === undefined) base.schema_version = SCHEMA_VERSION;

  const kept = [];
  const removed = [];
  for (const entry of base.entries) {
    if (entry && capsuleIsTombstoned(entry, manifest, l2Tombstones)) {
      removed.push(entry.capsule_id ?? null);
    } else {
      kept.push(entry);
    }
  }
  base.entries = kept;
  return {
    ok: true,
    hotIndex: base,
    entries: base.entries,
    removed_capsule_ids: removed,
  };
}

function makeEmptyUsageRecord() {
  return {
    candidate_count: 0,
    injected_count: 0,
    confirmed_count: 0,
    last_injected_at: null,
    last_injected_turn_ids: [],
    last_candidate_turn_ids: [],
  };
}

/**
 * Pure usage accounting (Discipline #7): three separate ledgers and retry
 * idempotency per turn_id.
 *   - candidate: candidate_count; dedup via last_candidate_turn_ids
 *   - injected:  injected_count + last_injected_at; dedup via last_injected_turn_ids
 *   - confirmed: confirmed_count; dedup via last_confirmed_turn_ids (created lazily)
 */
function pushBoundedTurnId(list, turnId) {
  if (!list.includes(turnId)) {
    list.push(turnId);
    if (list.length > MAX_DEDUP_TURN_IDS) {
      list.splice(0, list.length - MAX_DEDUP_TURN_IDS);
    }
  }
}

export function recordCapsuleUsage(hotIndex, capsuleId, eventType, { turn_id, now_ts } = {}) {
  if (!['candidate', 'injected', 'confirmed'].includes(eventType)) {
    throw new TypeError(`unknown usage eventType: ${String(eventType)}`);
  }
  if (!isNonEmptyString(capsuleId)) {
    throw new TypeError('recordCapsuleUsage requires a non-empty capsuleId');
  }
  const next = isPlainObject(hotIndex)
    ? deepCloneJson(hotIndex)
    : createEmptyHotIndex();
  if (!Array.isArray(next.entries)) next.entries = [];
  next.usage = dictionary(next.usage);
  if (next.schema_version === undefined) next.schema_version = SCHEMA_VERSION;

  const existing = Object.hasOwn(next.usage, capsuleId) && isPlainObject(next.usage[capsuleId]) ? next.usage[capsuleId] : null;
  if (existing) {
    const existingCheck = validateUsageRecord(existing);
    if (!existingCheck.ok) {
      const err = new Error(`existing usage["${capsuleId}"] invalid: ${existingCheck.errors.join('; ')}`);
      err.code = existingCheck.code ?? ERROR_CODES.HOT_ENTRY_INVALID;
      throw err;
    }
  }
  const rec = { ...makeEmptyUsageRecord(), ...(existing ?? {}) };
  rec.candidate_count = Number.isSafeInteger(rec.candidate_count) ? rec.candidate_count : 0;
  rec.injected_count = Number.isSafeInteger(rec.injected_count) ? rec.injected_count : 0;
  rec.confirmed_count = Number.isSafeInteger(rec.confirmed_count) ? rec.confirmed_count : 0;
  if (rec.last_injected_at === undefined) rec.last_injected_at = null;
  if (!Array.isArray(rec.last_injected_turn_ids)) rec.last_injected_turn_ids = [];
  if (!Array.isArray(rec.last_candidate_turn_ids)) rec.last_candidate_turn_ids = [];

  turn_id = usageKeys.has(turn_id) ? turn_id.id : normalizeTurnId(turn_id);
  const hasTurnId = isNonEmptyString(turn_id);

  if (eventType === 'candidate') {
    if (!hasTurnId || !rec.last_candidate_turn_ids.includes(turn_id)) {
      rec.candidate_count += 1;
      if (hasTurnId) pushBoundedTurnId(rec.last_candidate_turn_ids, turn_id);
    }
  } else if (eventType === 'injected') {
    if (!hasTurnId || !rec.last_injected_turn_ids.includes(turn_id)) {
      rec.injected_count += 1;
      if (hasTurnId) pushBoundedTurnId(rec.last_injected_turn_ids, turn_id);
      // Late acknowledgements must not roll back a newer cooldown.
      const deliveredAt = normalizeNowTs(now_ts) ?? new Date().toISOString();
      if (!rec.last_injected_at || Date.parse(deliveredAt) >= Date.parse(rec.last_injected_at)) {
        rec.last_injected_at = deliveredAt;
      }
    }
  } else if (eventType === 'confirmed') {
    if (!Array.isArray(rec.last_confirmed_turn_ids)) rec.last_confirmed_turn_ids = [];
    if (!hasTurnId || !rec.last_confirmed_turn_ids.includes(turn_id)) {
      rec.confirmed_count += 1;
      if (hasTurnId) pushBoundedTurnId(rec.last_confirmed_turn_ids, turn_id);
    }
  }

  next.usage[capsuleId] = rec;
  next.usage = { ...next.usage };
  return next;
}
