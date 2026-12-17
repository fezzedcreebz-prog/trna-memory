/**
 * T1 unit tests — archive-manifest + cold-unpack.
 * Zero external dependencies; run with: node tests/test-t1-cold-unpack.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SCHEMA_VERSION, ERROR_CODES, computeSegmentHash } from '../src/contracts.mjs';
import {
  createEmptyManifest,
  loadManifest,
  saveManifestAtomic,
  registerArchive,
  resolveArchivePath,
  tombstoneRange,
  isRangeTombstoned,
} from '../src/archive-manifest.mjs';
import {
  readColdEventsFile,
  unpackDRef as rawUnpackDRef,
  unpackCapsuleCold as rawUnpackCapsuleCold,
} from '../src/cold-unpack.mjs';

const unpackDRef = (manifest, dRef, opts = { l2Tombstones: [] }) =>
  rawUnpackDRef(manifest, dRef, opts);
const unpackCapsuleCold = (manifest, entry, opts = { l2Tombstones: [] }) =>
  rawUnpackCapsuleCold(manifest, entry, opts);

let tmpDir = null;

function subPath(...parts) {
  const p = path.join(tmpDir, ...parts);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  return p;
}

function writeRaw(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, 'utf8');
  return filePath;
}

function writeEventsFile(filePath, events) {
  const text = events.map((ev) => JSON.stringify(ev)).join('\n') + '\n';
  return writeRaw(filePath, text);
}

function makeDRef({ stream_id, archive_id, events, seq_start, seq_end, status = 'active' }) {
  const start = seq_start ?? events[0].seq;
  const end = seq_end ?? events[events.length - 1].seq;
  return {
    stream_id,
    archive_id,
    seq_start: start,
    seq_end: end,
    content_sha256: computeSegmentHash(events),
    status,
  };
}

function assertSafeFailure(result, expectedCode, expectedBroken, secrets = []) {
  assert.equal(result.ok, false, 'expected failure result');
  assert.equal(result.code, expectedCode);
  assert.equal(result.d_ref_broken, expectedBroken);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.length > 0, 'failure must include a visible reason');
  assert.equal('events' in result, false, 'failure must not expose events');
  assert.equal('segments' in result, false, 'failure must not expose segments');
  assert.equal('all_events' in result, false, 'failure must not expose all_events');
  const serialized = JSON.stringify(result);
  for (const secret of secrets) {
    assert.equal(
      serialized.includes(secret),
      false,
      `failure result must not leak dialogue text: ${secret}`
    );
  }
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ---------------------------------------------------------------------------
// 1. Explicit seq authoritative + SHA-256 verification (CASE-01 multi-line)
// ---------------------------------------------------------------------------
test('显式 seq 正常拆包 + SHA-256 校验通过（CASE-01 多条原话）', () => {
  const events = [
    {
      seq: 1,
      ts: '2026-12-16T06:23:00+08:00',
      role: 'user',
      text: 'stm似乎还在灰测，麻烦帮忙看下输出质量如何，稳的话可以慢慢接进来',
    },
    {
      seq: 2,
      ts: '2026-12-16T06:24:00+08:00',
      role: 'user',
      text: '挂在bridge那边…有三个挂钩，现在在做影子测试',
    },
    {
      seq: 3,
      ts: '2026-12-16T06:24:30+08:00',
      role: 'assistant',
      text: '我去看看 stm-buffer 的灰测数据',
    },
  ];
  const filePath = writeEventsFile(subPath('case01', 'events.jsonl'), events);
  let manifest = createEmptyManifest();
  manifest = registerArchive(manifest, {
    stream_id: 's1',
    archive_id: 'a-2026-12-16',
    file_path: filePath,
    created_at: '2026-12-16T07:00:00+08:00',
  });
  const dRef = makeDRef({ stream_id: 's1', archive_id: 'a-2026-12-16', events });
  // SHA-256 comparison must be case-insensitive.
  dRef.content_sha256 = dRef.content_sha256.toUpperCase();

  const res = unpackDRef(manifest, dRef);
  assert.equal(res.ok, true);
  assert.equal(res.events.length, 3);
  assert.deepEqual(res.events.map((e) => e.seq), [1, 2, 3]);
  const joined = res.events.map((e) => e.text).join('\n');
  assert.ok(joined.includes('stm似乎还在灰测'));
  assert.ok(joined.includes('三个挂钩'));
  assert.ok(joined.includes('影子测试'));
  assert.deepEqual(res.span, {
    first_ts: '2026-12-16T06:23:00+08:00',
    last_ts: '2026-12-16T06:24:30+08:00',
    count: 3,
  });
  assert.deepEqual(res.warnings, []);
  assert.deepEqual(res.d_ref, dRef);

  // Explicit seq wins over physical line position (line 1 has seq 10).
  const explicitEvents = [
    { seq: 10, ts: '2026-12-16T08:00:00+08:00', role: 'user', text: '显式序号十' },
    { seq: 11, ts: '2026-12-16T08:01:00+08:00', role: 'assistant', text: '显式序号十一' },
  ];
  const file2 = writeEventsFile(subPath('case01', 'explicit-seq.jsonl'), explicitEvents);
  let manifest2 = createEmptyManifest();
  manifest2 = registerArchive(manifest2, {
    stream_id: 's1',
    archive_id: 'a-explicit',
    file_path: file2,
    created_at: '2026-12-16T08:02:00+08:00',
  });
  const refExplicit = makeDRef({
    stream_id: 's1',
    archive_id: 'a-explicit',
    events: explicitEvents,
  });
  const resExplicit = unpackDRef(manifest2, refExplicit);
  assert.equal(resExplicit.ok, true);
  assert.deepEqual(resExplicit.events.map((e) => e.seq), [10, 11]);
  const refLinePositions = {
    stream_id: 's1',
    archive_id: 'a-explicit',
    seq_start: 1,
    seq_end: 2,
    content_sha256: '0'.repeat(64),
  };
  assertSafeFailure(
    unpackDRef(manifest2, refLinePositions),
    ERROR_CODES.D_REF_SEQ_OUT_OF_RANGE,
    true
  );
});

// ---------------------------------------------------------------------------
// 2. Legacy lines without seq fall back to 1-based non-empty line number
// ---------------------------------------------------------------------------
test('无 seq 历史旧行回退 1-based 非空行号拆包通过', () => {
  const rawA = {
    ts: '2026-11-20T10:00:00+08:00',
    role: 'user',
    text: '旧格式第一句：社团小林说她下周要搬家',
  };
  const rawB = {
    ts: '2026-11-20T10:00:05+08:00',
    role: 'assistant',
    text: '旧格式第二句：需要我帮你记着吗',
  };
  const filePath = subPath('legacy', 'events.jsonl');
  // Leading blank lines and blank line between records must not affect seq.
  writeRaw(filePath, `\n   \n${JSON.stringify(rawA)}\n\n${JSON.stringify(rawB)}\n`);

  const parsed = readColdEventsFile(filePath);
  assert.deepEqual(parsed.corruptLines, []);
  assert.equal(parsed.events.length, 2);
  assert.deepEqual(parsed.events.map((e) => e.seq), [1, 2]);
  assert.equal(parsed.events[0].text, rawA.text);

  let manifest = createEmptyManifest();
  manifest = registerArchive(manifest, {
    stream_id: 's1',
    archive_id: 'legacy-nov',
    file_path: filePath,
    created_at: '2026-11-20T10:01:00+08:00',
  });
  const effectiveEvents = [
    { ...rawA, seq: 1 },
    { ...rawB, seq: 2 },
  ];
  const dRef = makeDRef({
    stream_id: 's1',
    archive_id: 'legacy-nov',
    events: effectiveEvents,
    seq_start: 1,
    seq_end: 2,
  });
  const res = unpackDRef(manifest, dRef);
  assert.equal(res.ok, true);
  assert.deepEqual(res.events.map((e) => e.seq), [1, 2]);
  assert.equal(res.events[0].text, rawA.text);
  assert.equal(res.events[1].text, rawB.text);
  assert.deepEqual(res.warnings, []);
});

// ---------------------------------------------------------------------------
// 3. Archive relocation keeps the same logical identity and unpacks losslessly
// ---------------------------------------------------------------------------
test('归档搬家（manifest 更新 file_path）后同一 d_ref 照常无损拆包', () => {
  const events = [
    { seq: 1, ts: '2026-12-16T09:00:00+08:00', role: 'user', text: '搬家测试原话一' },
    { seq: 2, ts: '2026-12-16T09:01:00+08:00', role: 'assistant', text: '搬家测试原话二' },
  ];
  const pathA = writeEventsFile(subPath('reloc', 'old-place', 'events.jsonl'), events);
  const pathB = writeEventsFile(subPath('reloc', 'new-place', 'events.jsonl'), events);

  const empty = createEmptyManifest();
  const manifest1 = registerArchive(empty, {
    stream_id: 's1',
    archive_id: 'a-reloc',
    file_path: pathA,
    created_at: '2026-12-16T09:05:00+08:00',
  });
  assert.deepEqual(empty, createEmptyManifest(), 'registerArchive must not mutate input');
  assert.equal(resolveArchivePath(manifest1, 's1', 'a-reloc'), pathA);

  const manifest2 = registerArchive(manifest1, {
    stream_id: 's1',
    archive_id: 'a-reloc',
    file_path: pathB,
  });
  // Purity + logical identity unchanged + original created_at preserved.
  assert.equal(resolveArchivePath(manifest1, 's1', 'a-reloc'), pathA);
  assert.equal(resolveArchivePath(manifest2, 's1', 'a-reloc'), pathB);
  assert.equal(Object.keys(manifest2.archives).length, 1);
  const rec = manifest2.archives[JSON.stringify(['s1', 'a-reloc'])];
  assert.equal(rec.stream_id, 's1');
  assert.equal(rec.archive_id, 'a-reloc');
  assert.equal(rec.created_at, '2026-12-16T09:05:00+08:00');

  // Old physical location disappears; the same d_ref must still unpack.
  fs.unlinkSync(pathA);
  const dRef = makeDRef({ stream_id: 's1', archive_id: 'a-reloc', events });
  const resOld = unpackDRef(manifest1, dRef);
  assertSafeFailure(resOld, ERROR_CODES.FILE_MISSING, true, ['搬家测试原话一', '搬家测试原话二']);
  const resNew = unpackDRef(manifest2, dRef);
  assert.equal(resNew.ok, true);
  assert.deepEqual(resNew.events.map((e) => e.text), ['搬家测试原话一', '搬家测试原话二']);
});

// ---------------------------------------------------------------------------
// 4. Tampering one character triggers hash mismatch and leaks no raw text
// ---------------------------------------------------------------------------
test('篡改原话任意 1 字符 → D_REF_HASH_MISMATCH 且不返回原话（CASE-10）', () => {
  const originalText = '项目X的原始机密原话：他上周把预算烧完了';
  const tamperedText = '项目X的原始绝密原话：他上周把预算烧完了';
  const events = [
    { seq: 1, ts: '2026-12-01T12:00:00+08:00', role: 'user', text: originalText },
    { seq: 2, ts: '2026-12-01T12:00:10+08:00', role: 'assistant', text: '旧实验的记录' },
  ];
  const filePath = writeEventsFile(subPath('tamper', 'events.jsonl'), events);
  let manifest = createEmptyManifest();
  manifest = registerArchive(manifest, {
    stream_id: 's1',
    archive_id: 'a-tamper',
    file_path: filePath,
    created_at: '2026-12-01T12:01:00+08:00',
  });
  const dRef = makeDRef({ stream_id: 's1', archive_id: 'a-tamper', events });

  // Tamper exactly one character in the cold file after the hash was sealed.
  const tamperedEvents = [{ ...events[0], text: tamperedText }, events[1]];
  writeEventsFile(filePath, tamperedEvents);

  const res = unpackDRef(manifest, dRef);
  assertSafeFailure(res, ERROR_CODES.D_REF_HASH_MISMATCH, true, [
    originalText,
    tamperedText,
    '预算烧完',
    '旧实验的记录',
  ]);
  assert.deepEqual(res.d_ref, dRef);
});

// ---------------------------------------------------------------------------
// 5. Missing file and unregistered archive degrade safely
// ---------------------------------------------------------------------------
test('文件缺失与未注册 archive → FILE_MISSING / ARCHIVE_NOT_FOUND 安全降级', () => {
  const events = [
    { seq: 1, ts: '2026-12-02T10:00:00+08:00', role: 'user', text: '这条原话的文件已丢失' },
  ];
  const missingPath = path.join(tmpDir, 'missing-dir', 'events.jsonl');
  let manifest = createEmptyManifest();
  manifest = registerArchive(manifest, {
    stream_id: 's1',
    archive_id: 'a-missing',
    file_path: missingPath,
    created_at: '2026-12-02T10:01:00+08:00',
  });
  const dRefMissing = makeDRef({
    stream_id: 's1',
    archive_id: 'a-missing',
    events,
  });
  assertSafeFailure(
    unpackDRef(manifest, dRefMissing),
    ERROR_CODES.FILE_MISSING,
    true,
    ['这条原话的文件已丢失']
  );

  const dRefUnregistered = makeDRef({
    stream_id: 's1',
    archive_id: 'a-never-registered',
    events,
  });
  assertSafeFailure(
    unpackDRef(manifest, dRefUnregistered),
    ERROR_CODES.ARCHIVE_NOT_FOUND,
    true,
    ['这条原话的文件已丢失']
  );

  // Invalid pointer schema is gated first.
  assertSafeFailure(unpackDRef(manifest, { stream_id: 's1' }), ERROR_CODES.D_REF_INVALID, true);
  assertSafeFailure(unpackDRef(manifest, null), ERROR_CODES.D_REF_INVALID, true);
});

// ---------------------------------------------------------------------------
// 6. Tombstone range (including partial overlap) blocks access to deleted text
// ---------------------------------------------------------------------------
test('墓碑删除区间（含部分重叠）→ D_REF_TOMBSTONED 且不返回任何已删原话', () => {
  const events = [
    { seq: 1, ts: '2026-12-03T09:00:00+08:00', role: 'user', text: '已删区间外的一' },
    { seq: 2, ts: '2026-12-03T09:01:00+08:00', role: 'user', text: '被用户删除的二' },
    { seq: 3, ts: '2026-12-03T09:02:00+08:00', role: 'user', text: '被用户删除的三' },
    { seq: 4, ts: '2026-12-03T09:03:00+08:00', role: 'user', text: '未被删除的四' },
  ];
  const filePath = writeEventsFile(subPath('tomb', 'events.jsonl'), events);
  let manifest = createEmptyManifest();
  manifest = registerArchive(manifest, {
    stream_id: 's1',
    archive_id: 'a-tomb',
    file_path: filePath,
    created_at: '2026-12-03T09:04:00+08:00',
  });

  const manifest2 = tombstoneRange(manifest, {
    stream_id: 's1',
    archive_id: 'a-tomb',
    seq_start: 2,
    seq_end: 3,
    reason: 'user_deleted',
    deleted_at: '2026-12-04T08:00:00+08:00',
  });
  assert.equal(manifest.tombstones.length, 0, 'tombstoneRange must not mutate input');
  assert.equal(manifest2.tombstones.length, 1);
  assert.deepEqual(manifest2.tombstones[0], {
    stream_id: 's1',
    archive_id: 'a-tomb',
    seq_start: 2,
    seq_end: 3,
    reason: 'user_deleted',
    deleted_at: '2026-12-04T08:00:00+08:00',
  });

  const ref1to2 = makeDRef({ stream_id: 's1', archive_id: 'a-tomb', events, seq_start: 1, seq_end: 2 });
  const ref2to3 = makeDRef({ stream_id: 's1', archive_id: 'a-tomb', events, seq_start: 2, seq_end: 3 });
  const ref3to4 = makeDRef({ stream_id: 's1', archive_id: 'a-tomb', events, seq_start: 3, seq_end: 4 });
  const ref4only = makeDRef({
    stream_id: 's1',
    archive_id: 'a-tomb',
    events: [events[3]],
    seq_start: 4,
    seq_end: 4,
  });

  assert.equal(isRangeTombstoned(manifest2, ref1to2), true, 'partial overlap at seq 2');
  assert.equal(isRangeTombstoned(manifest2, ref2to3), true);
  assert.equal(isRangeTombstoned(manifest2, ref3to4), true, 'partial overlap at seq 3');
  assert.equal(isRangeTombstoned(manifest2, ref4only), false, 'non-overlapping range');
  assert.equal(isRangeTombstoned(manifest, ref2to3), false);

  assertSafeFailure(
    unpackDRef(manifest2, ref1to2),
    ERROR_CODES.D_REF_TOMBSTONED,
    false,
    ['已删区间外的一', '被用户删除的二']
  );
  assertSafeFailure(
    unpackDRef(manifest2, ref3to4),
    ERROR_CODES.D_REF_TOMBSTONED,
    false,
    ['被用户删除的三', '未被删除的四']
  );

  // A non-overlapping range remains readable.
  const res4 = unpackDRef(manifest2, ref4only);
  assert.equal(res4.ok, true);
  assert.deepEqual(res4.events.map((e) => e.text), ['未被删除的四']);

  // d_ref.status === 'tombstoned' blocks even without manifest tombstone records.
  const refStatusTomb = makeDRef({
    stream_id: 's1',
    archive_id: 'a-tomb',
    events,
    seq_start: 2,
    seq_end: 3,
    status: 'tombstoned',
  });
  assert.equal(isRangeTombstoned(manifest, refStatusTomb), true);
  assertSafeFailure(
    unpackDRef(manifest, refStatusTomb),
    ERROR_CODES.D_REF_TOMBSTONED,
    false,
    ['被用户删除的二', '被用户删除的三']
  );
});

// ---------------------------------------------------------------------------
// 7. Torn JSON outside target range → warning; inside target range → corrupt
// ---------------------------------------------------------------------------
test('坏行在目标区间外容错放行并带 warning；坏行在目标区间内返回 D_REF_CORRUPT_LINE', () => {
  const events = [
    { seq: 1, ts: '2026-12-16T00:01:00+08:00', role: 'user', text: '完好原话一' },
    { seq: 2, ts: '2026-12-16T00:02:00+08:00', role: 'user', text: '完好原话二' },
    // line 3 is a torn JSON record in the raw file
    { seq: 4, ts: '2026-12-16T00:04:00+08:00', role: 'user', text: '区间外之后完好四' },
    { seq: 5, ts: '2026-12-16T00:05:00+08:00', role: 'assistant', text: '区间外之后完好五' },
  ];
  const tornPreview = '{"seq":3,"ts":"2026-12-16T00:03:00+08:00","role":"user","text":"截断的原话';
  const filePath = subPath('torn', 'events.jsonl');
  const rawLines = [
    JSON.stringify(events[0]),
    JSON.stringify(events[1]),
    tornPreview,
    JSON.stringify(events[2]),
    JSON.stringify(events[3]),
  ];
  writeRaw(filePath, rawLines.join('\n') + '\n');

  const parsed = readColdEventsFile(filePath);
  assert.equal(parsed.events.length, 4);
  assert.deepEqual(parsed.events.map((e) => e.seq), [1, 2, 4, 5]);
  assert.equal(parsed.corruptLines.length, 1);
  assert.equal(parsed.corruptLines[0].lineNo, 3);
  assert.equal(parsed.corruptLines[0].rawPreview, undefined);

  let manifest = createEmptyManifest();
  manifest = registerArchive(manifest, {
    stream_id: 's1',
    archive_id: 'a-torn',
    file_path: filePath,
    created_at: '2026-12-16T00:06:00+08:00',
  });

  // Target 4..5 does NOT touch the corrupt line 3: pass with warning only.
  const ref4to5 = makeDRef({
    stream_id: 's1',
    archive_id: 'a-torn',
    events: [events[2], events[3]],
    seq_start: 4,
    seq_end: 5,
  });
  const resOut = unpackDRef(manifest, ref4to5);
  assert.equal(resOut.ok, true);
  assert.deepEqual(resOut.events.map((e) => e.seq), [4, 5]);
  assert.deepEqual(resOut.events.map((e) => e.text), ['区间外之后完好四', '区间外之后完好五']);
  assert.equal(resOut.warnings.length, 1);
  assert.equal(resOut.warnings[0].code, ERROR_CODES.D_REF_CORRUPT_LINE);
  assert.equal(resOut.warnings[0].lineNo, 3);

  // Target 2..4 includes corrupt line 3 and cannot be completed: hard failure.
  const ref2to4 = {
    stream_id: 's1',
    archive_id: 'a-torn',
    seq_start: 2,
    seq_end: 4,
    content_sha256: 'a'.repeat(64),
    status: 'active',
  };
  const resIn = unpackDRef(manifest, ref2to4);
  assertSafeFailure(resIn, ERROR_CODES.D_REF_CORRUPT_LINE, true, [
    '完好原话二',
    '截断的原话',
    '区间外之后完好四',
  ]);

  // Clean file with target beyond available seqs → D_REF_SEQ_OUT_OF_RANGE.
  const cleanFile = writeEventsFile(subPath('torn', 'clean.jsonl'), events.slice(0, 2));
  let manifestClean = createEmptyManifest();
  manifestClean = registerArchive(manifestClean, {
    stream_id: 's1',
    archive_id: 'a-clean',
    file_path: cleanFile,
    created_at: '2026-12-16T00:07:00+08:00',
  });
  const refBeyond = {
    stream_id: 's1',
    archive_id: 'a-clean',
    seq_start: 3,
    seq_end: 4,
    content_sha256: 'b'.repeat(64),
    status: 'active',
  };
  assertSafeFailure(
    unpackDRef(manifestClean, refBeyond),
    ERROR_CODES.D_REF_SEQ_OUT_OF_RANGE,
    true,
    ['完好原话一', '完好原话二']
  );
  const refGap = {
    stream_id: 's1',
    archive_id: 'a-clean',
    seq_start: 1,
    seq_end: 3,
    content_sha256: 'c'.repeat(64),
    status: 'active',
  };
  assertSafeFailure(
    unpackDRef(manifestClean, refGap),
    ERROR_CODES.D_REF_SEQ_OUT_OF_RANGE,
    true,
    ['完好原话一', '完好原话二']
  );
});

// ---------------------------------------------------------------------------
// 8. linked_d_refs reversal chain (CASE-05) unpacks complete and chronological
// ---------------------------------------------------------------------------
test('linked_d_refs 决策翻转链（CASE-05 两段不同日期原话）正常按时间成对带出', () => {
  const evA = [
    { seq: 1, ts: '2026-12-10T20:15:00+08:00', role: 'user', text: '我打算开通专业版云盘试一个月' },
  ];
  const evB = [
    { seq: 1, ts: '2026-12-12T09:30:00+08:00', role: 'user', text: '算了不开通了，太贵了用不回来' },
  ];
  const fileA = writeEventsFile(subPath('case05', 'dec10.jsonl'), evA);
  const fileB = writeEventsFile(subPath('case05', 'dec12.jsonl'), evB);
  let manifest = createEmptyManifest();
  manifest = registerArchive(manifest, {
    stream_id: 's1',
    archive_id: 'a-dec10',
    file_path: fileA,
    created_at: '2026-12-10T20:20:00+08:00',
  });
  manifest = registerArchive(manifest, {
    stream_id: 's1',
    archive_id: 'a-dec12',
    file_path: fileB,
    created_at: '2026-12-12T09:35:00+08:00',
  });
  const refA = makeDRef({ stream_id: 's1', archive_id: 'a-dec10', events: evA });
  const refB = makeDRef({ stream_id: 's1', archive_id: 'a-dec12', events: evB });

  // Deliberately pass the chain in reverse chronological order: output must sort.
  const hotEntry = {
    capsule_id: 'CASE-05-plan-reversal',
    scope: 's1',
    keys: ['云盘', '订阅'],
    aliases: { 云盘: ['专业版云盘'] },
    min_hits: 1,
    linked_d_refs: [refB, refA],
  };
  const res = unpackCapsuleCold(manifest, hotEntry);
  assert.equal(res.ok, true);
  assert.equal(res.capsule_id, 'CASE-05-plan-reversal');
  assert.equal(res.segments.length, 2);
  assert.equal(res.segments[0].d_ref.archive_id, 'a-dec10');
  assert.equal(res.segments[1].d_ref.archive_id, 'a-dec12');
  assert.equal(res.segments[0].span.first_ts, '2026-12-10T20:15:00+08:00');
  assert.equal(res.segments[1].span.first_ts, '2026-12-12T09:30:00+08:00');
  assert.deepEqual(res.all_events.map((e) => e.text), [
    '我打算开通专业版云盘试一个月',
    '算了不开通了，太贵了用不回来',
  ]);
  assert.deepEqual(res.warnings, []);
});

// ---------------------------------------------------------------------------
// 9. Any failed segment in linked_d_refs fails the whole capsule atomically
// ---------------------------------------------------------------------------
test('linked_d_refs 链中第 2 段损坏或被墓碑删除 → 整颗胶囊整体降级，绝不只吐第 1 段', () => {
  const evA = [
    { seq: 1, ts: '2026-12-10T20:15:00+08:00', role: 'user', text: '我打算开通专业版云盘试一个月' },
  ];
  const evBOriginal = [
    { seq: 1, ts: '2026-12-12T09:30:00+08:00', role: 'user', text: '算了不开通了，太贵了用不回来' },
  ];
  const evBTampered = [
    { seq: 1, ts: '2026-12-12T09:30:00+08:00', role: 'user', text: '算了不开通了，太贵啦用不回来' },
  ];
  const fileA = writeEventsFile(subPath('chain-fail', 'dec10.jsonl'), evA);
  const fileB = writeEventsFile(subPath('chain-fail', 'dec12.jsonl'), evBOriginal);
  let manifest = createEmptyManifest();
  manifest = registerArchive(manifest, {
    stream_id: 's1',
    archive_id: 'a-dec10',
    file_path: fileA,
    created_at: '2026-12-10T20:20:00+08:00',
  });
  manifest = registerArchive(manifest, {
    stream_id: 's1',
    archive_id: 'a-dec12',
    file_path: fileB,
    created_at: '2026-12-12T09:35:00+08:00',
  });
  const refA = makeDRef({ stream_id: 's1', archive_id: 'a-dec10', events: evA });
  const refB = makeDRef({ stream_id: 's1', archive_id: 'a-dec12', events: evBOriginal });
  const hotEntry = {
    capsule_id: 'CASE-05-gpt-pro-atomic',
    scope: 's1',
    keys: ['gpt', '额度'],
    aliases: { gpt: ['gpt pro'] },
    min_hits: 1,
    d_ref: refA,
    linked_d_refs: [refB],
  };

  // Subcase A: second segment file tampered -> hash mismatch, whole capsule fails.
  writeEventsFile(fileB, evBTampered);
  // First segment itself is still valid and readable; only the chain must fail.
  assert.equal(unpackDRef(manifest, refA).ok, true);
  const resTampered = unpackCapsuleCold(manifest, hotEntry);
  assert.equal(resTampered.ok, false);
  assert.equal(resTampered.code, ERROR_CODES.D_REF_HASH_MISMATCH);
  assert.equal(resTampered.d_ref_broken, true);
  assert.deepEqual(resTampered.failed_d_ref, refB);
  assert.equal(typeof resTampered.reason, 'string');
  assert.equal('segments' in resTampered, false);
  assert.equal('all_events' in resTampered, false);
  assert.equal('events' in resTampered, false);
  const serializedTampered = JSON.stringify(resTampered);
  assert.equal(serializedTampered.includes('打算充'), false, 'must not leak first segment');
  assert.equal(serializedTampered.includes('算了不充'), false, 'must not leak second segment');

  // Subcase B: restore valid file, then tombstone second segment -> whole capsule fails.
  writeEventsFile(fileB, evBOriginal);
  const manifestTomb = tombstoneRange(manifest, {
    stream_id: 's1',
    archive_id: 'a-dec12',
    seq_start: 1,
    seq_end: 1,
    reason: 'user_deleted',
    deleted_at: '2026-12-13T10:00:00+08:00',
  });
  assert.equal(unpackDRef(manifestTomb, refA).ok, true);
  const resTomb = unpackCapsuleCold(manifestTomb, hotEntry);
  assert.equal(resTomb.ok, false);
  assert.equal(resTomb.code, ERROR_CODES.D_REF_TOMBSTONED);
  assert.equal(resTomb.d_ref_broken, false);
  assert.deepEqual(resTomb.failed_d_ref, refB);
  assert.equal('segments' in resTomb, false);
  assert.equal('all_events' in resTomb, false);
  const serializedTomb = JSON.stringify(resTomb);
  assert.equal(serializedTomb.includes('打算充'), false, 'must not leak first segment');
  assert.equal(serializedTomb.includes('算了不充'), false, 'must not leak deleted second segment');
});

// ---------------------------------------------------------------------------
// 10. Atomic manifest save/load round-trip and corrupt manifest tolerance
// ---------------------------------------------------------------------------
test('saveManifestAtomic + loadManifest 正常读写与损坏 manifest 容错', () => {
  const manifestPath = path.join(tmpDir, 'state', 'nested', 'archive-manifest.json');

  // Missing file -> empty manifest, no throw.
  const missing = loadManifest(manifestPath);
  assert.equal(missing.ok, true);
  assert.equal(missing.existed, false);
  assert.deepEqual(missing.manifest, {
    schema_version: SCHEMA_VERSION,
    archives: {},
    tombstones: [],
  });

  // Build manifest with an archive and a tombstone, save atomically.
  let manifest = createEmptyManifest();
  manifest = registerArchive(manifest, {
    stream_id: 's1',
    archive_id: 'a-persist',
    file_path: path.join(tmpDir, 'somewhere', 'events.jsonl'),
    created_at: '2026-12-17T10:00:00+08:00',
  });
  manifest = tombstoneRange(manifest, {
    stream_id: 's1',
    archive_id: 'a-persist',
    seq_start: 3,
    seq_end: 5,
    reason: 'user_deleted',
    deleted_at: '2026-12-17T10:05:00+08:00',
  });
  saveManifestAtomic(manifestPath, manifest);
  assert.equal(fs.existsSync(manifestPath), true);
  // No leftover temp files in the manifest directory.
  assert.deepEqual(fs.readdirSync(path.dirname(manifestPath)), ['archive-manifest.json']);

  const loaded = loadManifest(manifestPath);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.existed, true);
  assert.deepEqual(loaded.manifest, manifest);
  assert.equal(
    resolveArchivePath(loaded.manifest, 's1', 'a-persist'),
    path.join(tmpDir, 'somewhere', 'events.jsonl')
  );

  // Atomic overwrite of an existing manifest works on Windows too.
  const manifestUpdated = registerArchive(loaded.manifest, {
    stream_id: 's1',
    archive_id: 'a-persist',
    file_path: path.join(tmpDir, 'moved', 'events.jsonl'),
  });
  saveManifestAtomic(manifestPath, manifestUpdated);
  assert.deepEqual(fs.readdirSync(path.dirname(manifestPath)), ['archive-manifest.json']);
  const loadedAgain = loadManifest(manifestPath);
  assert.equal(loadedAgain.ok, true);
  assert.equal(loadedAgain.existed, true);
  assert.deepEqual(loadedAgain.manifest, manifestUpdated);
  assert.equal(
    resolveArchivePath(loadedAgain.manifest, 's1', 'a-persist'),
    path.join(tmpDir, 'moved', 'events.jsonl')
  );

  // Corrupt JSON -> explicit manifest_corrupt error.
  const corruptJsonPath = subPath('state', 'corrupt-json.json');
  writeRaw(corruptJsonPath, '{"schema_version":1,"archives":{');
  const corruptJson = loadManifest(corruptJsonPath);
  assert.equal(corruptJson.ok, false);
  assert.equal(corruptJson.code, 'manifest_corrupt');
  assert.equal(typeof corruptJson.error, 'string');
  assert.ok(corruptJson.error.length > 0);

  // Structurally invalid manifests -> manifest_corrupt, no throw.
  const badShapeCases = [
    { schema_version: SCHEMA_VERSION, archives: [], tombstones: [] },
    { schema_version: SCHEMA_VERSION, archives: {}, tombstones: 'nope' },
    { schema_version: 999, archives: {}, tombstones: [] },
    [],
    null,
    {
      schema_version: SCHEMA_VERSION,
      archives: {
        's1::a1': { stream_id: 's1', archive_id: 'a1', file_path: '' },
      },
      tombstones: [],
    },
    {
      schema_version: SCHEMA_VERSION,
      archives: {},
      tombstones: [{ stream_id: 's1', archive_id: 'a1', seq_start: 5, seq_end: 2 }],
    },
  ];
  badShapeCases.forEach((bad, idx) => {
    const badPath = subPath('state', `bad-shape-${idx}.json`);
    writeRaw(badPath, JSON.stringify(bad));
    const res = loadManifest(badPath);
    assert.equal(res.ok, false, `bad shape #${idx} must fail`);
    assert.equal(res.code, 'manifest_corrupt', `bad shape #${idx} code`);
    assert.equal(typeof res.error, 'string');
  });
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
const failures = [];

try {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trna-t1-'));
  for (let i = 0; i < tests.length; i += 1) {
    const t = tests[i];
    const label = `T1-${String(i + 1).padStart(2, '0')}`;
    try {
      await t.fn();
      passed += 1;
      console.log(`[PASS] ${label} ${t.name}`);
    } catch (err) {
      failed += 1;
      failures.push({ label, name: t.name, err });
      console.error(`[FAIL] ${label} ${t.name}`);
      console.error(err?.stack ?? String(err));
    }
  }
} finally {
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log('');
console.log(`T1 cold-unpack 测试汇总: ${passed}/${tests.length} 通过, ${failed} 失败`);
if (failed > 0 || passed !== tests.length) {
  process.exitCode = 1;
} else {
  console.log('ALL PASS');
}
