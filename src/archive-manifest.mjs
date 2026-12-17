/**
 * tRNA Memory — L3 Archive Manifest (external, rebuildable, zero external deps)
 *
 * Maps logical archive identity `(stream_id, archive_id)` to the physical
 * cold-layer `events.jsonl` path. Cold-layer files are never modified here.
 * Also records soft-invalidation tombstones produced by user deletions.
 *
 * Pure Node.js ESM (>= 20). Only Node built-ins are used.
 */

import fs from 'node:fs';
import path from 'node:path';
import { SCHEMA_VERSION, validateTombstonesList, archiveKey, validTime, onlyFields } from './contracts.mjs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function deepCloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Validate the serialized manifest shape.
 * Returns { ok: true } or { ok: false, error: string }.
 */
function validateManifestShape(manifest) {
  if (!onlyFields(manifest, ['schema_version', 'archives', 'tombstones'])) {
    return { ok: false, error: 'invalid manifest fields' };
  }
  if (!isPlainObject(manifest)) {
    return { ok: false, error: 'manifest must be a plain JSON object' };
  }
  if (manifest.schema_version !== SCHEMA_VERSION) {
    return {
      ok: false,
      error: `manifest.schema_version must equal ${SCHEMA_VERSION}`,
    };
  }
  if (!isPlainObject(manifest.archives)) {
    return { ok: false, error: 'manifest.archives must be a plain object' };
  }
  for (const [key, rec] of Object.entries(manifest.archives)) {
    if (!isPlainObject(rec)) {
      return { ok: false, error: `manifest.archives["${key}"] must be a plain object` };
    }
    if (!isNonEmptyString(rec.stream_id)) {
      return { ok: false, error: `manifest.archives["${key}"].stream_id must be a non-empty string` };
    }
    if (!isNonEmptyString(rec.archive_id)) {
      return { ok: false, error: `manifest.archives["${key}"].archive_id must be a non-empty string` };
    }
    if (!isNonEmptyString(rec.file_path)) {
      return { ok: false, error: `manifest.archives["${key}"].file_path must be a non-empty string` };
    }
    if (!onlyFields(rec, ['stream_id', 'archive_id', 'file_path', 'created_at']) ||
        (rec.created_at !== undefined && !validTime(rec.created_at))) {
      return { ok: false, error: `manifest.archives["${key}"].created_at must be a string` };
    }
  }
  const tombs = validateTombstonesList(manifest.tombstones);
  return { ok: tombs.ok, error: tombs.errors.join('; ') };
}

export function normalizeManifest(value) {
  const manifest = deepCloneJson(value);
  const shape = validateManifestShape(manifest);
  if (!shape.ok) throw new TypeError(shape.error);
  const archives = {};
  for (const [key, rec] of Object.entries(manifest.archives)) {
    const tuple = archiveKey(rec.stream_id, rec.archive_id);
    if (key !== tuple && key !== rec.stream_id + '::' + rec.archive_id) {
      throw new TypeError('archive key does not match its record');
    }
    if (Object.hasOwn(archives, tuple)) throw new TypeError('duplicate archive key');
    archives[tuple] = rec;
  }
  return { ...manifest, archives };
}

/**
 * Create an empty L3 manifest.
 */
export function createEmptyManifest() {
  return {
    schema_version: SCHEMA_VERSION,
    archives: {},
    tombstones: [],
  };
}

/**
 * Load and validate a manifest file.
 * - Missing file: { ok: true, manifest: <empty>, existed: false }
 * - Corrupt JSON or invalid structure: { ok: false, code: 'manifest_corrupt', error }
 */
export function loadManifest(manifestPath) {
  let raw;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: true, manifest: createEmptyManifest(), existed: false };
    }
    return {
      ok: false,
      code: 'manifest_corrupt',
      error: `failed to read manifest: ${err?.message ?? String(err)}`,
    };
  }

  let parsed;
  try {
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      code: 'manifest_corrupt',
      error: `manifest JSON parse failed: ${err?.message ?? String(err)}`,
    };
  }

  try {
    return { ok: true, manifest: normalizeManifest(parsed), existed: true };
  } catch (err) {
    return { ok: false, code: 'manifest_corrupt', error: err.message };
  }
}

/**
 * Atomically write a manifest: create parent dirs, write a sibling temp file,
 * then rename it over the destination (Windows-compatible replace).
 */
export function saveManifestAtomic(manifestPath, manifest) {
  if (!isNonEmptyString(manifestPath)) {
    throw new TypeError('saveManifestAtomic requires a non-empty manifestPath');
  }
  const serialized = JSON.stringify(normalizeManifest(manifest), null, 2);
  if (typeof serialized !== 'string') {
    throw new TypeError('manifest must be JSON-serializable');
  }
  const dir = path.dirname(manifestPath);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(manifestPath);
  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, `${serialized}\n`, 'utf8');
    fs.renameSync(tmpPath, manifestPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of the temp file; keep the original error.
    }
    throw err;
  }
}

/**
 * Register (or relocate) a logical archive identity -> physical file path.
 * Pure function: returns a new manifest and never mutates the input.
 */
function checkedArchivePath(file, roots) {
  if (roots === undefined) {
    return !path.isAbsolute(file) && file.split(/[\\/]/).includes('..') ? null : file;
  }
  if (!Array.isArray(roots) || !roots.length) return null;
  try {
    const target = fs.realpathSync(file);
    for (const root of roots) {
      if (!isNonEmptyString(root)) continue;
      let base;
      try { base = fs.realpathSync(root); } catch { continue; }
      const rel = path.relative(base, target);
      if (rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) {
        return target;
      }
    }
  } catch { /* Missing paths and unresolved links fail closed. */ }
  return null;
}

export function registerArchive(manifest, { stream_id, archive_id, file_path, created_at, allowedRoots } = {},
  options = {}) {
  if (!isPlainObject(manifest)) {
    throw new TypeError('registerArchive requires a manifest object');
  }
  if (!isNonEmptyString(stream_id)) {
    throw new TypeError('registerArchive requires a non-empty stream_id');
  }
  if (!isNonEmptyString(archive_id)) {
    throw new TypeError('registerArchive requires a non-empty archive_id');
  }
  if (!isNonEmptyString(file_path)) {
    throw new TypeError('registerArchive requires a non-empty file_path');
  }
  file_path = checkedArchivePath(file_path, options.allowedRoots ?? allowedRoots);
  if (!file_path) throw new TypeError('archive path outside allowed roots');
  if (created_at !== undefined && !validTime(created_at)) {
    throw new TypeError('registerArchive created_at must be a string when provided');
  }

  const next = normalizeManifest(manifest);

  // Remove any pre-existing record carrying the same logical identity under
  // a non-canonical key, then upsert under the canonical key.
  const canonicalKey = archiveKey(stream_id, archive_id);
  const existing = next.archives[canonicalKey];
  next.archives[canonicalKey] = {
    stream_id,
    archive_id,
    file_path,
    created_at:
      created_at ??
      (existing && typeof existing.created_at === 'string'
        ? existing.created_at
        : new Date().toISOString()),
  };
  return next;
}

/**
 * Resolve a logical archive identity to its physical file path, or null.
 */
export function resolveArchivePath(manifest, stream_id, archive_id, { allowedRoots } = {}) {
  if (!isPlainObject(manifest) || !isPlainObject(manifest.archives)) return null;
  if (!isNonEmptyString(stream_id) || !isNonEmptyString(archive_id)) return null;

  const direct = manifest.archives[archiveKey(stream_id, archive_id)];
  if (
    direct &&
    typeof direct === 'object' &&
    direct.stream_id === stream_id &&
    direct.archive_id === archive_id &&
    isNonEmptyString(direct.file_path)
  ) {
    return checkedArchivePath(direct.file_path, allowedRoots);
  }

  // Fallback: tolerate manifests whose archive keys used another convention.
  for (const rec of Object.values(manifest.archives)) {
    if (
      rec &&
      typeof rec === 'object' &&
      rec.stream_id === stream_id &&
      rec.archive_id === archive_id &&
      isNonEmptyString(rec.file_path)
    ) {
      return checkedArchivePath(rec.file_path, allowedRoots);
    }
  }
  return null;
}

/**
 * Append a deletion tombstone for an inclusive seq range.
 * Pure function: returns a new manifest and never mutates the input.
 */
export function tombstoneRange(
  manifest,
  { stream_id, archive_id, seq_start, seq_end, reason, deleted_at } = {}
) {
  if (!isPlainObject(manifest)) {
    throw new TypeError('tombstoneRange requires a manifest object');
  }
  if (!isNonEmptyString(stream_id)) {
    throw new TypeError('tombstoneRange requires a non-empty stream_id');
  }
  if (!isNonEmptyString(archive_id)) {
    throw new TypeError('tombstoneRange requires a non-empty archive_id');
  }
  if (!isPositiveSafeInt(seq_start) || !isPositiveSafeInt(seq_end)) {
    throw new TypeError('tombstoneRange requires positive integer seq_start and seq_end');
  }
  if (seq_end < seq_start) {
    throw new RangeError('tombstoneRange requires seq_end >= seq_start');
  }

  const next = normalizeManifest(manifest);
  next.tombstones.push({
    stream_id,
    archive_id,
    seq_start,
    seq_end,
    reason: reason === undefined ? 'user_deleted' : reason,
    deleted_at: deleted_at === undefined ? new Date().toISOString() : deleted_at,
  });
  return normalizeManifest(next);
}

/**
 * Rebuild an L3 archive manifest while restoring irreplaceable L2 tombstones.
 * Audit #1 + #2: requires a verified L2 assets object with a strictly valid
 * tombstones array; never silently rebuilds a tombstone-free manifest.
 */
export function rebuildManifestFromL2Tombstones(archives = {}, l2Assets) {
  if (!isPlainObject(l2Assets) || !Array.isArray(l2Assets.tombstones)) {
    throw new TypeError(
      'rebuildManifestFromL2Tombstones requires l2Assets with a verified tombstones array'
    );
  }
  const tombCheck = validateTombstonesList(l2Assets.tombstones);
  if (!tombCheck.ok) {
    const err = new Error(`invalid L2 tombstones: ${tombCheck.errors.join('; ')}`);
    err.code = 'l2_tombstones_invalid';
    throw err;
  }
  return normalizeManifest({ ...createEmptyManifest(), archives, tombstones: l2Assets.tombstones });
}

/**
 * Whether a d_ref is tombstoned: either explicitly flagged with status
 * 'tombstoned', or overlapping any recorded deletion tombstone in either
 * manifest.tombstones OR irreplaceable L2 extraTombstones.
 */
export function isRangeTombstoned(manifest, dRef, extraTombstones = null) {
  if (!dRef || typeof dRef !== 'object') return false;
  if (dRef.status === 'tombstoned') return true;
  if (!isPositiveSafeInt(dRef.seq_start) || !isPositiveSafeInt(dRef.seq_end)) {
    return false;
  }
  const pools = [];
  if (manifest && typeof manifest === 'object' && Array.isArray(manifest.tombstones)) {
    pools.push(manifest.tombstones);
  }
  if (Array.isArray(extraTombstones)) {
    pools.push(extraTombstones);
  }
  for (const list of pools) {
    for (const t of list) {
      if (!t || typeof t !== 'object') continue;
      if (t.stream_id !== dRef.stream_id || t.archive_id !== dRef.archive_id) continue;
      if (!isPositiveSafeInt(t.seq_start) || !isPositiveSafeInt(t.seq_end)) continue;
      // Inclusive range intersection: [a,b] ∩ [c,d] != ∅
      if (t.seq_start <= dRef.seq_end && dRef.seq_start <= t.seq_end) {
        return true;
      }
    }
  }
  return false;
}
