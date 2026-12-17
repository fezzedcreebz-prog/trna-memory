/**
 * tRNA Memory — Incremental Sealing Indexer & Watermark (Phase 1 / M2)
 *
 * - Reads immutable cold-layer events strictly read-only.
 * - Seals contiguous [seq_start..seq_end] spans into immutable d_ref pointers.
 * - Scans only events with seq > last_processed_seq.
 * - Commits in strict discipline #4 order:
 *     validate -> save L2 + L3 hot index -> (optional simulated crash) -> save watermark
 *   so a crash before watermark advancement re-runs idempotently.
 *
 * Pure Node.js ESM (>= 20). Only Node built-ins are used.
 */

import fs from 'node:fs';
import {
  SCHEMA_VERSION,
  ERROR_CODES,
  computeSegmentHash, archiveKey, migrateArchiveKey, validTime, onlyFields, getCapsuleDRefs,
} from './contracts.mjs';
import { resolveArchivePath, normalizeManifest } from './archive-manifest.mjs';
import { readColdEventsFile, inspectColdRange, validCursorPrefix } from './cold-unpack.mjs';
import {
  withStorageLocks, lockIdentity, atomicWriteJson,
  loadL2Assets,
  saveL2AssetsAtomic,
  projectHotIndex,
  loadHotIndex,
  saveHotIndexAtomic,
  rebuildHotIndexFromL2,
  upsertManualCapsule,
} from './hot-index.mjs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepCloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

// ---------------------------------------------------------------------------
// Watermark (L3, rebuildable cursor)
// ---------------------------------------------------------------------------

export function createEmptyWatermark() {
  return {
    schema_version: SCHEMA_VERSION,
    archives: {},
  };
}

function normalizeWatermark(input) {
  const watermark = deepCloneJson(input);
  const shape = validateWatermarkShape(watermark);
  if (!shape.ok) invalid('watermark_invalid', shape.error);
  const archives = {};
  for (const [key, rec] of Object.entries(watermark.archives)) {
    const tuple = migrateArchiveKey(key);
    if (Object.hasOwn(archives, tuple)) invalid('watermark_invalid', 'duplicate archive alias');
    archives[tuple] = rec;
  }
  return { schema_version: SCHEMA_VERSION, archives };
}

function validateWatermarkShape(watermark) {
  if (!onlyFields(watermark, ['schema_version', 'archives'])) {
    return { ok: false, error: 'watermark must be a plain JSON object' };
  }
  if (watermark.schema_version !== SCHEMA_VERSION) {
    return { ok: false, error: `watermark.schema_version must equal ${SCHEMA_VERSION}` };
  }
  if (!isPlainObject(watermark.archives)) {
    return { ok: false, error: 'watermark.archives must be a plain object' };
  }
  for (const [key, rec] of Object.entries(watermark.archives)) {
    if (!onlyFields(rec, ['last_processed_seq', 'updated_at'])) {
      return { ok: false, error: `watermark.archives["${key}"] must be a plain object` };
    }
    if (!isNonNegativeSafeInt(rec.last_processed_seq)) {
      return {
        ok: false,
        error: `watermark.archives["${key}"].last_processed_seq must be a non-negative integer`,
      };
    }
    if (rec.updated_at !== undefined && rec.updated_at !== null && !validTime(rec.updated_at)) {
      return {
        ok: false,
        error: `watermark.archives["${key}"].updated_at must be a string`,
      };
    }
  }
  return { ok: true };
}

/**
 * Load watermark.
 * Missing file -> { ok: true, watermark: <empty>, existed: false }
 * Corrupt JSON / invalid shape -> { ok: false, code: 'watermark_corrupt', error }
 */
export function loadWatermark(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: true, watermark: createEmptyWatermark(), existed: false };
    }
    return {
      ok: false,
      code: 'watermark_corrupt',
      error: `failed to read watermark: ${err?.message ?? String(err)}`,
    };
  }
  let parsed;
  try {
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      code: 'watermark_corrupt',
      error: `watermark JSON parse failed: ${err?.message ?? String(err)}`,
    };
  }
  try {
    return { ok: true, watermark: normalizeWatermark(parsed), existed: true };
  } catch (err) {
    return { ok: false, code: 'watermark_corrupt', error: err.message };
  }
}

/**
 * Atomically save watermark: sibling temp file + rename.
 */
export function saveWatermarkAtomic(filePath, watermark) {
  const projected = normalizeWatermark(watermark);
  return withStorageLocks([filePath], () => atomicWriteJson(filePath, projected, 'saveWatermarkAtomic'));
}

// ---------------------------------------------------------------------------
// Cold-layer sealing & incremental scan
// ---------------------------------------------------------------------------

function resolveReadableArchive(manifest, stream_id, archive_id, allowedRoots) {
  const filePath = resolveArchivePath(manifest, stream_id, archive_id, { allowedRoots });
  if (!filePath) {
    return {
      ok: false,
      code: ERROR_CODES.ARCHIVE_NOT_FOUND,
      reason: `archive not registered for stream_id="${stream_id}" archive_id="${archive_id}"`,
    };
  }
  let isRegularFile = false;
  try {
    isRegularFile = fs.statSync(filePath).isFile();
  } catch {
    isRegularFile = false;
  }
  if (!isRegularFile) {
    return {
      ok: false,
      code: ERROR_CODES.FILE_MISSING,
      reason: `archive file is missing or not a regular file: ${filePath}`,
    };
  }
  let parsed;
  try {
    parsed = readColdEventsFile(filePath);
  } catch (err) {
    return {
      ok: false,
      code: ERROR_CODES.FILE_MISSING,
      reason: `archive file could not be read: ${err?.code ?? err?.message ?? String(err)}`,
    };
  }
  return { ok: true, filePath, parsed };
}

/**
 * Seal a contiguous cold-layer span [seq_start..seq_end] into an immutable d_ref.
 * Strictly read-only on the cold layer. Any missing row / missing file / corrupt
 * line inside the range fails loudly (never silently skipped, never leaks text).
 */
export function sealColdSegment(manifest, { stream_id, archive_id, seq_start, seq_end, allowedRoots } = {}) {
  if (!isNonEmptyString(stream_id) || !isNonEmptyString(archive_id)) {
    return {
      ok: false,
      code: ERROR_CODES.D_REF_INVALID,
      reason: 'stream_id and archive_id must be non-empty strings',
    };
  }
  if (!isPositiveSafeInt(seq_start) || !isPositiveSafeInt(seq_end)) {
    return {
      ok: false,
      code: ERROR_CODES.D_REF_INVALID,
      reason: 'seq_start and seq_end must be positive safe integers',
    };
  }
  if (seq_end < seq_start) {
    return {
      ok: false,
      code: ERROR_CODES.D_REF_INVALID,
      reason: 'seq_end must be >= seq_start',
    };
  }

  const archive = resolveReadableArchive(manifest, stream_id, archive_id, allowedRoots);
  if (!archive.ok) return archive;
  const { parsed } = archive;

  const { expectedCount, inRangeEvents, complete, corruptInRange } =
    inspectColdRange(parsed, seq_start, seq_end);
  if (!complete) {
    if (
      corruptInRange.length > 0 ||
      (parsed.corruptLines.length > 0 && inRangeEvents.length < expectedCount)
    ) {
      return {
        ok: false,
        code: ERROR_CODES.D_REF_CORRUPT_LINE,
        reason: `seq range ${seq_start}..${seq_end} is incomplete (${inRangeEvents.length}/${expectedCount} events) with corrupt JSON line(s) in archive`,
      };
    }
    let detail;
    if (inRangeEvents.length === 0) {
      detail = 'no events found';
    } else if (inRangeEvents.length !== expectedCount) {
      detail = `found ${inRangeEvents.length}/${expectedCount} events`;
    } else {
      detail = 'events do not form a contiguous ascending sequence covering the range';
    }
    return {
      ok: false,
      code: ERROR_CODES.D_REF_SEQ_OUT_OF_RANGE,
      reason: `seq range ${seq_start}..${seq_end} not fully covered: ${detail}`,
    };
  }

  let contentSha256;
  try {
    contentSha256 = computeSegmentHash(inRangeEvents);
  } catch (err) {
    return {
      ok: false,
      code: ERROR_CODES.D_REF_HASH_MISMATCH,
      reason: `failed to compute segment hash: ${err?.message ?? String(err)}`,
    };
  }

  return {
    ok: true,
    d_ref: {
      stream_id,
      archive_id,
      seq_start,
      seq_end,
      content_sha256: contentSha256,
      status: 'active',
    },
    span: {
      first_ts: inRangeEvents[0].ts ?? null,
      last_ts: inRangeEvents[inRangeEvents.length - 1].ts ?? null,
      count: inRangeEvents.length,
    },
  };
}

/**
 * Scan cold-layer events strictly after the watermark cursor.
 * Returns only valid events with seq > last_processed_seq, plus max_seq and
 * corruptLinesCount. Never includes raw corrupt-line previews or text diagnostics.
 */
export function scanNewColdEvents(manifest, watermark, { stream_id, archive_id, allowedRoots } = {}) {
  if (!isNonEmptyString(stream_id) || !isNonEmptyString(archive_id)) {
    return {
      ok: false,
      code: ERROR_CODES.D_REF_INVALID,
      reason: 'stream_id and archive_id must be non-empty strings',
    };
  }
  const archive = resolveReadableArchive(manifest, stream_id, archive_id, allowedRoots);
  if (!archive.ok) return archive;
  const { parsed } = archive;

  const key = archiveKey(stream_id, archive_id);
  const cursorRec = watermark ? normalizeWatermark(watermark).archives[key] : null;
  const lastProcessedSeq =
    cursorRec && isNonNegativeSafeInt(cursorRec.last_processed_seq)
      ? cursorRec.last_processed_seq
      : 0;

  const newEvents = parsed.events
    .filter((ev) => ev.seq > lastProcessedSeq)
    .sort((a, b) => a.seq - b.seq);

  let maxSeq = 0;
  for (const ev of parsed.events) {
    if (ev.seq > maxSeq) maxSeq = ev.seq;
  }

  return {
    ok: true,
    events: newEvents,
    max_seq: maxSeq,
    corruptLinesCount: parsed.corruptLines.length,
    last_processed_seq: lastProcessedSeq,
  };
}

// ---------------------------------------------------------------------------
// Atomic multi-file commit: L2 + L3 first, watermark last
// ---------------------------------------------------------------------------

function invalid(code, message) {
  throw Object.assign(new Error(message), { code });
}

function prepareCommit({
  allowedRoots,
  l2Path, hotIndexPath, watermarkPath, manifest, newCapsules = [], nextSeqByArchive = {}, allowCreate = false,
}) {
  if (!Array.isArray(newCapsules)) invalid(ERROR_CODES.HOT_ENTRY_INVALID, 'expected capsules array');
  if (!isPlainObject(nextSeqByArchive)) invalid('watermark_invalid', 'expected watermark map');
  const normalized = normalizeManifest(manifest);
  const files = [l2Path, hotIndexPath, watermarkPath];
  const canonical = lockIdentity;
  if (!files.every(isNonEmptyString) || new Set(files.map(canonical)).size !== files.length) {
    invalid('storage_paths_invalid', 'distinct storage paths required');
  }
  for (const rec of Object.values(normalized.archives)) {
    if (files.some(file => canonical(file) === canonical(rec.file_path))) {
      invalid('storage_paths_invalid', 'cannot overwrite a cold archive');
    }
  }
  const hot = loadHotIndex(hotIndexPath);
  const wm = loadWatermark(watermarkPath);
  if (!hot.ok) invalid(hot.code, hot.error);
  if (!wm.ok) invalid(wm.code, wm.error);
  const l2 = loadL2Assets(l2Path, { allowCreate: allowCreate === true && !hot.existed && !wm.existed });
  if (!l2.ok) invalid(l2.code, l2.error);
  let assets = l2.assets;
  let added = 0;
  let deduplicated = 0;
  const refsToCheck = [];
  for (const capsule of newCapsules) {
    const result = upsertManualCapsule(assets, capsule);
    if (!result.ok) invalid(result.code, result.error);
    assets = result.assets;
    for (const ref of getCapsuleDRefs(assets.capsules[capsule.capsule_id])) refsToCheck.push(ref);
    if (result.deduplicated) deduplicated += 1;
    else added += 1;
  }
  const requireArchive = key => {
    if (!Object.hasOwn(normalized.archives, key)) invalid(ERROR_CODES.ARCHIVE_NOT_FOUND, 'archive not registered: ' + key);
  };
  for (const entry of Object.values(assets.capsules)) {
    for (const ref of getCapsuleDRefs(entry)) requireArchive(archiveKey(ref.stream_id, ref.archive_id));
  }
  for (const links of Object.values(assets.ob_evidence_map)) {
    for (const { d_ref } of links) requireArchive(archiveKey(d_ref.stream_id, d_ref.archive_id));
  }
  // Share a single cold snapshot per archive within each validation pass.
  const snapshots = new Map();
  function cold(key) {
    requireArchive(key);
    if (!snapshots.has(key)) {
      const { stream_id, archive_id } = normalized.archives[key];
      const file = resolveArchivePath(normalized, stream_id, archive_id, { allowedRoots });
      if (!file) invalid(ERROR_CODES.ARCHIVE_NOT_FOUND, 'archive path rejected');
      snapshots.set(key, readColdEventsFile(file));
    }
    return snapshots.get(key);
  }
  const index = projectHotIndex(rebuildHotIndexFromL2(assets, normalized, hot.hotIndex.usage));
  const watermark = wm.watermark;
  for (const key of Object.keys(watermark.archives)) requireArchive(key);
  const seen = new Set();
  const updated_at = new Date().toISOString();
  for (const [rawKey, raw] of Object.entries(nextSeqByArchive)) {
    let key;
    try { key = migrateArchiveKey(rawKey); }
    catch { invalid('watermark_invalid', 'invalid archive key'); }
    requireArchive(key);
    if (seen.has(key)) invalid('watermark_invalid', 'duplicate archive alias');
    seen.add(key);
    const next = onlyFields(raw, ['last_processed_seq']) ? raw.last_processed_seq : raw;
    if (!isNonNegativeSafeInt(next)) invalid('watermark_invalid', 'invalid next sequence');
    const prior = watermark.archives[key];
    const cursor = prior?.last_processed_seq ?? 0;
    if (next < cursor) invalid('watermark_invalid', 'cursor regression');
    if (next > 0) {
      const { stream_id, archive_id } = normalized.archives[key];
      if (!validCursorPrefix(cold(key), next)) {
        invalid('watermark_invalid', 'missing or ambiguous cold events');
      }
      // A single adjacent event can be acknowledged directly. For a batch,
      // require a gap-free union of references from this commit, including replay.
      if (next - cursor > 1) {
        const refs = refsToCheck
          .filter(ref => ref.stream_id === stream_id && ref.archive_id === archive_id)
          .sort((a, b) => a.seq_start - b.seq_start);
        let covered = cursor;
        for (const ref of refs) {
          if (ref.seq_start > covered + 1 || covered >= next) break;
          covered = Math.max(covered, ref.seq_end);
        }
        if (covered < next) invalid('watermark_invalid', 'uncovered cursor interval');
      }
    }
    if (!prior || next > prior.last_processed_seq) {
      watermark.archives[key] = { last_processed_seq: next, updated_at };
    }
  }
  // Always enforce allowedRoots via cold(), even for zero or omitted cursors.
  for (const ref of refsToCheck) {
    const parsed = cold(archiveKey(ref.stream_id, ref.archive_id));
    const range = inspectColdRange(parsed, ref.seq_start, ref.seq_end);
    if (!range.complete || computeSegmentHash(range.inRangeEvents).toLowerCase() !== ref.content_sha256.toLowerCase()) {
      invalid(ERROR_CODES.D_REF_HASH_MISMATCH, 'sealed cold segment changed');
    }
  }
  return { assets, index, watermark: normalizeWatermark(watermark), added, deduplicated };
}

// The first pass is read-only, including for invalid initial batches. Repeat
// under the writer locks to incorporate concurrent ledger and cursor changes.
export function commitIndexedCapsules(options) {
  const { l2Path, hotIndexPath, watermarkPath, simulateCrashBeforeWatermark } = options;
  prepareCommit(options);
  return withStorageLocks([l2Path, hotIndexPath, watermarkPath], token => {
    const { assets, index, watermark, added, deduplicated } = prepareCommit(options);
    saveL2AssetsAtomic(l2Path, assets, token);
    saveHotIndexAtomic(hotIndexPath, index, token);
    if (simulateCrashBeforeWatermark === true) {
      invalid('SIMULATED_CRASH_BEFORE_WATERMARK', 'simulated crash before watermark advancement');
    }
    atomicWriteJson(watermarkPath, watermark, 'saveWatermarkAtomic');
    return {
      ok: true, added_count: added, deduplicated_count: deduplicated,
      total_hot_entries: index.entries.length, watermark,
    };
  });
}
