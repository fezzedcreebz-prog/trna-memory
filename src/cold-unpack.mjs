/**
 * tRNA Memory — Cold-layer Read-only Unpacker (Phase 1 / M1 · Round 2 Audit Hardened)
 *
 * Hardening guarantees:
 *   - Uses StringDecoder('utf8') across 64 KiB chunks so multi-byte CJK chars
 *     straddling chunk boundaries are NEVER corrupted (Audit #3).
 *   - Fail-closed when L2 tombstone state is missing, unconfirmed, or contains
 *     any malformed tombstone record (Audit #1 + #2).
 *   - Enforces turn deadline across EVERY stage (chunk read, parsing, range
 *     extraction, hashing, linked_d_refs iteration) defaulting to 200ms (Audit #7).
 *   - Rejects explicit 'corrupt' d_ref before disk access; rejects out-of-order
 *     or duplicate seq; returns ONLY hash-protected canonical projections.
 *
 * Pure Node.js ESM (>= 20). Only Node built-ins are used.
 * This module NEVER writes to, truncates, or repairs cold-layer files.
 */

import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import {
  DEFAULT_BUDGETS,
  ERROR_CODES,
  computeSegmentHash,
  projectCanonicalEvent,
  validateDRef,
  validateTombstonesList,
  extractCapsuleDRefsStrict,
} from './contracts.mjs';
import { resolveArchivePath, isRangeTombstoned } from './archive-manifest.mjs';

const CHUNK_BYTES = 64 * 1024;

function makeFailure(code, d_ref_broken, reason, dRef, extra = {}) {
  // Security invariant: failure results never carry dialogue text or events.
  return {
    ok: false,
    code,
    d_ref_broken,
    reason,
    d_ref: dRef,
    ...extra,
  };
}

function nowMs() {
  return performance.now();
}

function resolveDeadlineMs(options) {
  if (typeof options.deadlineMs === 'number' && Number.isFinite(options.deadlineMs)) {
    return options.deadlineMs;
  }
  if (options.deadlineMs === Infinity || options.timeoutMs === Infinity) {
    return Infinity;
  }
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? options.timeoutMs
      : DEFAULT_BUDGETS.turnTimeoutMs;
  return nowMs() + timeoutMs;
}

function checkDeadline(deadlineMs, stage) {
  if (nowMs() > deadlineMs) {
    const err = new Error(`cold unpack exceeded deadline during ${stage}`);
    err.code = ERROR_CODES.TURN_TIMEOUT;
    throw err;
  }
}

/**
 * Parse a cold-layer events.jsonl file read-only in bounded 64 KiB chunks
 * with stateful UTF-8 StringDecoder (zero multi-byte split corruption).
 * Enforces `deadlineMs` (default 200ms) and `maxBytes` (default 16 MiB).
 */
export function readColdEventsFile(filePath, options = {}) {
  const maxBytes =
    Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
      ? options.maxBytes
      : DEFAULT_BUDGETS.maxColdScanBytes;
  const deadlineMs = resolveDeadlineMs(options);

  checkDeadline(deadlineMs, 'open');

  const events = [];
  const lineNumbers = [];
  const corruptLines = [];
  let nonEmptyLineNo = 0;
  let physicalLineNo = 0;
  let totalBytesRead = 0;
  let firstText = true;
  const maxLineBytes = Number.isSafeInteger(options.maxLineBytes) && options.maxLineBytes > 0
    ? options.maxLineBytes : 8 * 1024 * 1024;
  const fragments = [];
  let lineBytes = 0;
  let trailingCR = false;
  function checkLineSize(bytes) {
    if (bytes > maxLineBytes) {
      const err = new Error('cold line exceeded maxLineBytes');
      err.code = ERROR_CODES.COLD_SCAN_LIMIT_EXCEEDED;
      throw err;
    }
  }
  const decoder = new StringDecoder('utf8');

  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let linesSinceClockCheck = 0;

    const processLine = (rawLine) => {
      physicalLineNo += 1;
      linesSinceClockCheck += 1;
      if (linesSinceClockCheck >= 256) {
        linesSinceClockCheck = 0;
        checkDeadline(deadlineMs, 'line_parse');
      }
      if (rawLine.trim() === '') return;
      nonEmptyLineNo += 1;

      let parsed;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        corruptLines.push({ lineNo: physicalLineNo });
        return;
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        corruptLines.push({ lineNo: physicalLineNo });
        return;
      }

      let effectiveSeq;
      if (parsed.seq === undefined || parsed.seq === null) {
        effectiveSeq = nonEmptyLineNo;
      } else if (Number.isSafeInteger(parsed.seq) && parsed.seq >= 1) {
        effectiveSeq = parsed.seq;
      } else {
        corruptLines.push({ lineNo: physicalLineNo });
        return;
      }

      const projected = projectCanonicalEvent({
        seq: effectiveSeq,
        ts: parsed.ts,
        role: parsed.role,
        text: parsed.text,
      });
      if (!projected.ok) {
        corruptLines.push({ lineNo: physicalLineNo });
        return;
      }

      events.push(projected.event);
      lineNumbers.push(physicalLineNo);
    };

    while (true) {
      checkDeadline(deadlineMs, 'chunk_read');

      const bytesRead = fs.readSync(fd, buf, 0, CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      totalBytesRead += bytesRead;
      if (totalBytesRead > maxBytes) {
        const err = new Error(`cold archive scan exceeded maxBytes (${maxBytes})`);
        err.code = ERROR_CODES.COLD_SCAN_LIMIT_EXCEEDED;
        throw err;
      }

      // Find LF in the raw bytes so the limit includes split UTF-8 sequences.
      const chunk = buf.subarray(0, bytesRead);
      let start = 0;
      while (start < bytesRead) {
        const lf = chunk.indexOf(10, start);
        const end = lf < 0 ? bytesRead : lf;
        lineBytes += end - start;
        // A trailing CR may be the first byte of CRLF split across reads.
        if (end > start) trailingCR = chunk[end - 1] === 13;
        checkLineSize(lineBytes - Number(trailingCR));
        const part = chunk.subarray(start, end);
        if (lf < 0) {
          fragments.push(decoder.write(part));
          break;
        }
        finishLine(decoder.end(part));
        start = lf + 1;
      }
    }
    checkLineSize(lineBytes); // At EOF a bare CR is part of the body.
    if (lineBytes) finishLine(decoder.end());

    function finishLine(last) {
      let line = last;
      if (fragments.length) {
        fragments.push(last);
        line = fragments.join('');
        fragments.length = 0;
      }
      if (firstText && line.charCodeAt(0) === 0xfeff) line = line.slice(1);
      firstText = false;
      lineBytes = 0;
      trailingCR = false;
      processLine(line);
    }
  } finally {
    fs.closeSync(fd);
  }

  checkDeadline(deadlineMs, 'post_read');
  return { events, lineNumbers, corruptLines, bytesRead: totalBytesRead };
}

/**
 * Resolve & validate tombstone protection state (Fail-Closed by default, Audit #1 + #2).
 */
function resolveTombstoneVerification(manifest, options) {
  const sources = [];
  const unknown = { ok: false, reason: 'verified L2 tombstones required' };
  if (Object.hasOwn(options, 'tombstoneState')) {
    if (options.tombstoneState?.ok !== true) return unknown;
    sources.push(options.tombstoneState.tombstones);
  }
  if (Object.hasOwn(options, 'l2Tombstones')) sources.push(options.l2Tombstones);
  if (Object.hasOwn(options, 'l2Assets')) sources.push(options.l2Assets?.tombstones);
  if (!sources.length || sources.some(list => !validateTombstonesList(list).ok)) return unknown;
  return { ok: true, extraTombstones: sources.flat() };
}

// A split advancement must validate the same physical prefix as a batch.
// Leave ordinary unpacking tolerant of damage outside its requested range.
export function validCursorPrefix(parsed, next) {
  const { events, lineNumbers, corruptLines } = parsed;
  if (events[next - 1]?.seq !== next) return false;
  if (corruptLines.some(line => line.lineNo <= lineNumbers[next - 1])) return false;
  return events.every(({ seq }, i) => i < next ? seq === i + 1 : seq > next);
}

// Inspect the physical span before discarding out-of-range events.
export function inspectColdRange(parsed, seq_start, seq_end) {
  const expectedCount = seq_end - seq_start + 1;
  let first = -1;
  let last = -1;
  const inRangeEvents = parsed.events.filter((event, index) => {
    if (event.seq < seq_start || event.seq > seq_end) return false;
    if (first < 0) first = index;
    last = index;
    return true;
  });
  const corruptInRange = parsed.corruptLines.filter(({ lineNo }) =>
    lineNo >= parsed.lineNumbers[first] && lineNo <= parsed.lineNumbers[last]);
  const complete = inRangeEvents.length === expectedCount && last - first + 1 === expectedCount &&
    !corruptInRange.length && inRangeEvents.every((event, i) => event.seq === seq_start + i);
  return { expectedCount, inRangeEvents, complete, corruptInRange };
}

export function unpackDRef(manifest, dRef, options = {}) {
  const deadlineMs = resolveDeadlineMs(options);

  // Gate 1: pointer schema (strict field whitelist)
  const validation = validateDRef(dRef);
  if (!validation.ok) {
    return makeFailure(
      ERROR_CODES.D_REF_INVALID,
      true,
      `invalid d_ref: ${validation.errors.join('; ')}`,
      dRef
    );
  }

  // Gate 2a: fail-closed tombstone verification (Audit #1 + #2)
  const tombCheck = resolveTombstoneVerification(manifest, options);
  if (!tombCheck.ok) {
    return makeFailure(
      ERROR_CODES.TOMBSTONE_STATE_UNKNOWN,
      false,
      tombCheck.reason,
      dRef
    );
  }
  // Also validate manifest.tombstones if present so corrupt manifest tombstones never silently bypass
  if (manifest) {
    const mCheck = validateTombstonesList(manifest.tombstones);
    if (!mCheck.ok) {
      return makeFailure(
        ERROR_CODES.TOMBSTONE_STATE_UNKNOWN,
        false,
        `invalid manifest.tombstones: ${mCheck.errors.join('; ')}`,
        dRef
      );
    }
  }

  // Gate 2b: user deletion / tombstone check (L2 + manifest)
  if (isRangeTombstoned(manifest, dRef, tombCheck.extraTombstones)) {
    const reason =
      dRef.status === 'tombstoned'
        ? 'd_ref status is tombstoned'
        : `d_ref range ${dRef.seq_start}..${dRef.seq_end} overlaps a deletion tombstone`;
    return makeFailure(ERROR_CODES.D_REF_TOMBSTONED, false, reason, dRef);
  }

  // Gate 2c: explicitly marked corrupt d_ref rejected before touching disk
  if (dRef.status === 'corrupt') {
    return makeFailure(
      ERROR_CODES.D_REF_BROKEN,
      true,
      'd_ref is explicitly marked corrupt',
      dRef
    );
  }

  // Gate 3: logical archive lookup
  const filePath = resolveArchivePath(manifest, dRef.stream_id, dRef.archive_id, options);
  if (!filePath) {
    return makeFailure(
      ERROR_CODES.ARCHIVE_NOT_FOUND,
      true,
      `archive not registered for stream_id="${dRef.stream_id}" archive_id="${dRef.archive_id}"`,
      dRef
    );
  }

  // Gate 4: physical file existence (strictly read-only from here on)
  let isRegularFile = false;
  try {
    const stat = fs.statSync(filePath);
    isRegularFile = stat.isFile();
  } catch {
    isRegularFile = false;
  }
  if (!isRegularFile) {
    return makeFailure(
      ERROR_CODES.FILE_MISSING,
      true,
      `archive file is missing or not a regular file: ${filePath}`,
      dRef
    );
  }

  // Gate 5a: bounded UTF-8 chunked read with full-stage deadline & byte cap
  let parsed;
  try {
    parsed = readColdEventsFile(filePath, {
      deadlineMs,
      maxBytes: options.maxBytes,
      maxLineBytes: options.maxLineBytes,
    });
  } catch (err) {
    if (err?.code === ERROR_CODES.TURN_TIMEOUT) {
      return makeFailure(
        ERROR_CODES.TURN_TIMEOUT,
        false,
        `cold unpack aborted on timeout: ${err.message}`,
        dRef,
        { timed_out: true }
      );
    }
    if (err?.code === ERROR_CODES.COLD_SCAN_LIMIT_EXCEEDED) {
      return makeFailure(
        ERROR_CODES.COLD_SCAN_LIMIT_EXCEEDED,
        false,
        err.message,
        dRef
      );
    }
    return makeFailure(
      ERROR_CODES.FILE_MISSING,
      true,
      `archive file could not be read: ${err?.code ?? err?.message ?? String(err)}`,
      dRef
    );
  }

  if (nowMs() > deadlineMs) {
    return makeFailure(
      ERROR_CODES.TURN_TIMEOUT,
      false,
      'cold unpack exceeded deadline before range extraction',
      dRef,
      { timed_out: true }
    );
  }

  // Gate 5b: extract requested inclusive seq range in strict file order
  const { seq_start, seq_end } = dRef;
  const { expectedCount, inRangeEvents, complete, corruptInRange } =
    inspectColdRange(parsed, seq_start, seq_end);
  if (!complete) {
    if (
      corruptInRange.length > 0 ||
      (parsed.corruptLines.length > 0 && inRangeEvents.length < expectedCount)
    ) {
      return makeFailure(
        ERROR_CODES.D_REF_CORRUPT_LINE,
        true,
        `target seq range ${seq_start}..${seq_end} is incomplete (${inRangeEvents.length}/${expectedCount} events) with corrupt JSON line(s) in archive`,
        dRef
      );
    }
    let detail;
    if (inRangeEvents.length === 0) {
      detail = 'no events found';
    } else if (inRangeEvents.length !== expectedCount) {
      detail = `found ${inRangeEvents.length}/${expectedCount} events`;
    } else {
      detail = 'events are out of order or contain duplicate seq values';
    }
    return makeFailure(
      ERROR_CODES.D_REF_SEQ_OUT_OF_RANGE,
      true,
      `seq range ${seq_start}..${seq_end} not fully covered: ${detail}`,
      dRef
    );
  }

  if (nowMs() > deadlineMs) {
    return makeFailure(
      ERROR_CODES.TURN_TIMEOUT,
      false,
      'cold unpack exceeded deadline before hashing',
      dRef,
      { timed_out: true }
    );
  }

  // Gate 6: strict content hash integrity over projected canonical events
  let actualHash;
  try {
    actualHash = computeSegmentHash(inRangeEvents);
  } catch (err) {
    return makeFailure(
      ERROR_CODES.D_REF_HASH_MISMATCH,
      true,
      `failed to compute segment hash: ${err?.message ?? String(err)}`,
      dRef
    );
  }
  if (actualHash.toLowerCase() !== String(dRef.content_sha256).toLowerCase()) {
    return makeFailure(
      ERROR_CODES.D_REF_HASH_MISMATCH,
      true,
      'content_sha256 mismatch: cold segment content does not match d_ref',
      dRef
    );
  }

  if (nowMs() > deadlineMs) {
    return makeFailure(
      ERROR_CODES.TURN_TIMEOUT,
      false,
      'cold unpack exceeded deadline after hashing',
      dRef,
      { timed_out: true }
    );
  }

  const warnings = parsed.corruptLines.map((c) => ({
    code: ERROR_CODES.D_REF_CORRUPT_LINE,
    lineNo: c.lineNo,
    reason: `ignored corrupt JSON line ${c.lineNo} outside target seq range ${seq_start}..${seq_end}`,
  }));

  return {
    ok: true,
    d_ref: dRef,
    events: inRangeEvents,
    span: {
      first_ts: inRangeEvents[0].ts,
      last_ts: inRangeEvents[inRangeEvents.length - 1].ts,
      count: inRangeEvents.length,
    },
    warnings,
  };
}

function compareSegments(a, b) {
  const sa = String(a.span?.first_ts ?? '');
  const sb = String(b.span?.first_ts ?? '');
  const ta = Date.parse(sa);
  const tb = Date.parse(sb);
  if (!Number.isNaN(ta) && !Number.isNaN(tb)) {
    if (ta !== tb) return ta - tb;
  } else if (sa !== sb) {
    return sa < sb ? -1 : 1;
  }
  if (a.d_ref.seq_start !== b.d_ref.seq_start) {
    return a.d_ref.seq_start - b.d_ref.seq_start;
  }
  if (a.d_ref.seq_end !== b.d_ref.seq_end) {
    return a.d_ref.seq_end - b.d_ref.seq_end;
  }
  return 0;
}

/**
 * Unpack all cold segments referenced by a capsule hot_entry.
 * Shares one deadlineMs across the entire chain; fails atomically on any error.
 */
export function unpackCapsuleCold(manifest, hotEntry, options = {}) {
  const extracted = extractCapsuleDRefsStrict(hotEntry);
  if (!extracted.ok) {
    return {
      ok: false,
      code: ERROR_CODES.D_REF_INVALID,
      d_ref_broken: true,
      failed_d_ref: null,
      reason: extracted.error,
    };
  }

  const deadlineMs = resolveDeadlineMs(options);
  const unpackOpts = { ...options, deadlineMs };

  const results = [];
  for (const ref of extracted.refs) {
    if (nowMs() > deadlineMs) {
      return {
        ok: false,
        code: ERROR_CODES.TURN_TIMEOUT,
        d_ref_broken: false,
        failed_d_ref: ref,
        reason: 'capsule unpack exceeded turn deadline',
        timed_out: true,
      };
    }
    const res = unpackDRef(manifest, ref, unpackOpts);
    if (!res.ok) {
      return {
        ok: false,
        code: res.code,
        d_ref_broken: res.d_ref_broken,
        failed_d_ref: ref,
        reason: res.reason,
        ...(res.timed_out ? { timed_out: true } : {}),
      };
    }
    results.push(res);
  }

  results.sort(compareSegments);

  return {
    ok: true,
    capsule_id: hotEntry?.capsule_id ?? null,
    segments: results,
    all_events: results.flatMap((r) => r.events),
    warnings: results.flatMap((r) => r.warnings),
  };
}
