/**
 * T2 unit tests — hot-index (L2/L3 separation) + incremental-indexer.
 * Zero external dependencies; run with: node tests/test-t2-hot-index.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SCHEMA_VERSION,
  ERROR_CODES,
  computeSegmentHash,
} from '../src/contracts.mjs';
import {
  createEmptyManifest,
  registerArchive,
  tombstoneRange,
} from '../src/archive-manifest.mjs';
import { unpackDRef } from '../src/cold-unpack.mjs';
import {
  createEmptyL2Assets,
  loadL2Assets,
  saveL2AssetsAtomic,
  upsertManualCapsule,
  linkObEvidence,
  createEmptyHotIndex,
  loadHotIndex,
  saveHotIndexAtomic,
  rebuildHotIndexFromL2,
  invalidateTombstonedEntries,
  recordCapsuleUsage,
} from '../src/hot-index.mjs';
import {
  createEmptyWatermark,
  loadWatermark,
  saveWatermarkAtomic,
  sealColdSegment,
  scanNewColdEvents,
  commitIndexedCapsules,
} from '../src/incremental-indexer.mjs';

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

function makeEvents(startSeq, count, prefix = '原话') {
  const events = [];
  for (let i = 0; i < count; i += 1) {
    const seq = startSeq + i;
    events.push({
      seq,
      ts: `2026-12-17T09:${String(seq).padStart(2, '0')}:00+08:00`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `${prefix}-seq-${seq}`,
    });
  }
  return events;
}

function makeDRef(stream_id, archive_id, events, status = 'active') {
  return {
    stream_id,
    archive_id,
    seq_start: events[0].seq,
    seq_end: events[events.length - 1].seq,
    content_sha256: computeSegmentHash(events),
    status,
  };
}

function makeCapsule(capsule_id, d_ref, extra = {}) {
  return {
    capsule_id,
    scope: 's1',
    keys: [`key-${capsule_id}`],
    min_hits: 1,
    d_ref,
    ...extra,
  };
}

function setupArchive(manifest, archive_id, events, stream_id = 's1') {
  const filePath = writeEventsFile(
    subPath('cold', `${stream_id}-${archive_id}.jsonl`),
    events
  );
  const nextManifest = registerArchive(manifest, {
    stream_id,
    archive_id,
    file_path: filePath,
    created_at: '2026-12-17T09:00:00+08:00',
  });
  return { manifest: nextManifest, filePath };
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ---------------------------------------------------------------------------
// 1. L2 manual assets atomic read/write with full manual fields
// ---------------------------------------------------------------------------
test('L2 人工资产原子读写（min_hits/aliases/exclude/linked_d_refs/ob_evidence_map）', () => {
  const eventsA = makeEvents(1, 2, 'A段');
  const eventsB = makeEvents(1, 1, 'B段');
  const refA = makeDRef('s1', 'a-1', eventsA);
  const refB = makeDRef('s1', 'a-2', eventsB);

  const assets0 = createEmptyL2Assets();
  assert.deepEqual(assets0, {
    schema_version: SCHEMA_VERSION,
    capsules: {},
    ob_evidence_map: {},
    corrections: [],
    tombstones: [],
  });

  const entry = {
    capsule_id: 'CASE-L2-01',
    scope: 's1',
    keys: ['stm-buffer', '灰度'],
    aliases: { 'stm-buffer': ['stm', 'stm buffer'] },
    min_hits: 2,
    exclude: ['天气预报'],
    temporal_scope: 'short_term',
    valid_until: '2026-12-31T00:00:00+08:00',
    d_ref: refA,
    linked_d_refs: [refB],
  };

  const up = upsertManualCapsule(assets0, entry);
  assert.equal(up.ok, true);
  assert.deepEqual(assets0, createEmptyL2Assets(), 'upsert must not mutate input');

  const linked = linkObEvidence(up.assets, 'bucket-1', {
    claim_id: 'claim-1',
    d_ref: refA,
  });
  assert.equal(linked.ok, true);
  assert.equal(linked.assets.ob_evidence_map['bucket-1'].length, 1);
  assert.equal(up.assets.ob_evidence_map['bucket-1'], undefined, 'linkObEvidence must be pure');

  const dedupLink = linkObEvidence(linked.assets, 'bucket-1', {
    claim_id: 'claim-1',
    d_ref: refA,
  });
  assert.equal(dedupLink.ok, true);
  assert.equal(dedupLink.deduplicated, true);
  assert.equal(dedupLink.assets.ob_evidence_map['bucket-1'].length, 1);

  const l2Path = path.join(tmpDir, 't1-state', 'manual-assets.json');
  const missing = loadL2Assets(l2Path, { allowCreate: true });
  assert.equal(missing.ok, true);
  assert.equal(missing.existed, false);
  assert.deepEqual(missing.assets, createEmptyL2Assets());

  saveL2AssetsAtomic(l2Path, linked.assets);
  assert.deepEqual(fs.readdirSync(path.dirname(l2Path)), ['manual-assets.json']);

  const loaded = loadL2Assets(l2Path);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.existed, true);
  assert.deepEqual(loaded.assets, linked.assets);
  const cap = loaded.assets.capsules['CASE-L2-01'];
  assert.equal(cap.min_hits, 2);
  assert.deepEqual(cap.aliases, { 'stm-buffer': ['stm', 'stm buffer'] });
  assert.deepEqual(cap.exclude, ['天气预报']);
  assert.equal(cap.linked_d_refs.length, 1);
  assert.deepEqual(cap.linked_d_refs[0], refB);
  assert.deepEqual(loaded.assets.ob_evidence_map['bucket-1'], [
    { claim_id: 'claim-1', d_ref: refA },
  ]);

  // Updating only keys/aliases/exclude while pointers stay identical is allowed.
  const editedEntry = {
    ...entry,
    keys: ['stm-buffer', '灰度', '影子测试'],
    aliases: { 'stm-buffer': ['stm'] },
    exclude: ['天气预报', '闲聊'],
    min_hits: 1,
  };
  const edited = upsertManualCapsule(loaded.assets, editedEntry);
  assert.equal(edited.ok, true);
  assert.equal(edited.deduplicated, false);
  assert.equal(edited.assets.capsules['CASE-L2-01'].min_hits, 1);
  assert.deepEqual(edited.assets.capsules['CASE-L2-01'].exclude, ['天气预报', '闲聊']);

  // Identical entry -> idempotent dedup.
  const again = upsertManualCapsule(edited.assets, editedEntry);
  assert.equal(again.ok, true);
  assert.equal(again.deduplicated, true);
  assert.deepEqual(again.assets, edited.assets);
});

// ---------------------------------------------------------------------------
// 2. Hot layer zero-raw-text hard rejection
// ---------------------------------------------------------------------------
test('热层零正文铁律：text/raw_text/content/excerpt 一律 HOT_ENTRY_RAW_TEXT_FORBIDDEN', () => {
  const events = makeEvents(1, 1);
  const ref = makeDRef('s1', 'a-raw', events);
  const base = makeCapsule('CASE-RAW', ref);
  const forbiddenFields = ['text', 'raw_text', 'content', 'excerpt'];

  for (const field of forbiddenFields) {
    const dirty = { ...base, [field]: '这是绝不允许落盘的原始对话正文' };
    const res = upsertManualCapsule(createEmptyL2Assets(), dirty);
    assert.equal(res.ok, false, `${field} must be rejected`);
    assert.equal(res.code, ERROR_CODES.HOT_ENTRY_RAW_TEXT_FORBIDDEN);

    // Saving an L2 containing dirty capsule must throw.
    const dirtyAssets = createEmptyL2Assets();
    dirtyAssets.capsules['CASE-RAW'] = { ...dirty, capsule_id: 'CASE-RAW' };
    assert.throws(
      () => saveL2AssetsAtomic(path.join(tmpDir, 't2-raw', 'l2.json'), dirtyAssets),
      /forbidden raw-text field/i
    );

    // Saving an L3 containing dirty capsule must throw.
    const dirtyHot = createEmptyHotIndex();
    dirtyHot.entries.push(dirty);
    assert.throws(
      () => saveHotIndexAtomic(path.join(tmpDir, 't2-raw', 'hot.json'), dirtyHot),
      /forbidden raw-text field/i
    );
  }

  // commitIndexedCapsules rejects a dirty capsule and writes nothing.
  const stateDir = path.join(tmpDir, 't2-raw-commit');
  const l2Path = path.join(stateDir, 'manual-assets.json');
  const hotPath = path.join(stateDir, 'hot-index.json');
  const wmPath = path.join(stateDir, 'indexer-watermark.json');
  const manifest = createEmptyManifest();
  const dirty = { ...base, raw_text: '绝不能落盘的正文' };
  assert.throws(() => commitIndexedCapsules({
    allowCreate: true,
    l2Path,
    hotIndexPath: hotPath,
    watermarkPath: wmPath,
    manifest,
    newCapsules: [dirty],
    nextSeqByArchive: { 's1::a-raw': 1 },
  }), { code: ERROR_CODES.HOT_ENTRY_RAW_TEXT_FORBIDDEN });
  assert.equal(fs.existsSync(l2Path), false);
  assert.equal(fs.existsSync(hotPath), false);
  assert.equal(fs.existsSync(wmPath), false);
});

// ---------------------------------------------------------------------------
// 3. L2/L3 physical isolation + rebuild after deleting hot-index.json
// ---------------------------------------------------------------------------
test('L2/L3 物理隔离：删除 L3 hot-index.json 后从 L2 100% 恢复人工资产', () => {
  const eventsA = makeEvents(1, 2, '隔离A');
  const eventsB = makeEvents(1, 1, '隔离B');
  const refA = makeDRef('s1', 'a-iso-1', eventsA);
  const refB = makeDRef('s1', 'a-iso-2', eventsB);

  const entry = {
    capsule_id: 'CASE-ISO',
    scope: 's1',
    keys: ['主钥匙', '副钥匙'],
    aliases: { 主钥匙: ['别名一', '别名二'] },
    min_hits: 2,
    exclude: ['噪声词'],
    d_ref: refA,
    linked_d_refs: [refB],
  };
  let assets = createEmptyL2Assets();
  assets = upsertManualCapsule(assets, entry).assets;
  assets = linkObEvidence(assets, 'ob-1', { claim_id: 'c-1', d_ref: refA }).assets;
  assets.corrections.push({ capsule_id: 'CASE-ISO', note: '人工校正记录' });

  const dir = path.join(tmpDir, 't3-iso');
  const l2Path = path.join(dir, 'manual-assets.json');
  const hotPath = path.join(dir, 'hot-index.json');
  const manifest = createEmptyManifest();
  saveL2AssetsAtomic(l2Path, assets);
  const l2BytesBefore = fs.readFileSync(l2Path, 'utf8');

  const usageBefore = {
    'CASE-ISO': {
      candidate_count: 2,
      injected_count: 1,
      confirmed_count: 1,
      last_injected_at: '2026-12-17T10:00:00+08:00',
      last_injected_turn_ids: ['T-1'],
      last_candidate_turn_ids: ['C-1', 'C-2'],
    },
  };
  const hot1 = rebuildHotIndexFromL2(assets, manifest, usageBefore);
  assert.equal(hot1.entries.length, 1);
  assert.deepEqual(hot1.usage, usageBefore);
  saveHotIndexAtomic(hotPath, hot1);
  assert.deepEqual(
    fs.readdirSync(dir).sort(),
    ['hot-index.json', 'manual-assets.json']
  );

  // Simulate accidental loss of the rebuildable L3 hot index.
  fs.unlinkSync(hotPath);
  assert.equal(fs.existsSync(hotPath), false);
  assert.equal(loadHotIndex(hotPath).existed, false);

  const l2Loaded = loadL2Assets(l2Path);
  assert.equal(l2Loaded.ok, true);
  assert.equal(fs.readFileSync(l2Path, 'utf8'), l2BytesBefore, 'L2 file untouched');

  const hot2 = rebuildHotIndexFromL2(l2Loaded.assets, manifest, usageBefore);
  assert.deepEqual(hot2, hot1);
  const restored = hot2.entries[0];
  assert.deepEqual(restored.keys, entry.keys);
  assert.deepEqual(restored.aliases, entry.aliases);
  assert.deepEqual(restored.exclude, entry.exclude);
  assert.equal(restored.min_hits, 2);
  assert.deepEqual(restored.linked_d_refs, [refB]);
  assert.deepEqual(l2Loaded.assets.ob_evidence_map['ob-1'], [
    { claim_id: 'c-1', d_ref: refA },
  ]);
  assert.deepEqual(l2Loaded.assets.corrections, [
    { capsule_id: 'CASE-ISO', note: '人工校正记录' },
  ]);
  // Rebuild must not mutate L2.
  assert.deepEqual(l2Loaded.assets, assets);
  saveHotIndexAtomic(hotPath, hot2);
  assert.deepEqual(loadHotIndex(hotPath).hotIndex, hot2);
});

// ---------------------------------------------------------------------------
// 4. Tombstone invalidation (single ref + linked_d_refs whole capsule removal)
// ---------------------------------------------------------------------------
test('删除联动失效：重建与 invalidateTombstonedEntries 均整颗移除含被墓碑段的胶囊', () => {
  const eventsSingle = makeEvents(1, 2, '单段');
  const eventsChainA = makeEvents(1, 1, '链A');
  const eventsChainB = makeEvents(1, 1, '链B');
  const refSingle = makeDRef('s1', 'a-single', eventsSingle);
  const refChainA = makeDRef('s1', 'a-chain-a', eventsChainA);
  const refChainB = makeDRef('s1', 'a-chain-b', eventsChainB);

  let assets = createEmptyL2Assets();
  assets = upsertManualCapsule(
    assets,
    makeCapsule('CASE-SINGLE', refSingle)
  ).assets;
  assets = upsertManualCapsule(assets, {
    capsule_id: 'CASE-CHAIN',
    scope: 's1',
    keys: ['翻转'],
    d_ref: refChainA,
    linked_d_refs: [refChainB],
  }).assets;

  let manifest = createEmptyManifest();
  const hot = rebuildHotIndexFromL2(assets, manifest, {});
  assert.equal(hot.entries.length, 2);

  // Tombstone the second segment of the reversal chain only.
  manifest = tombstoneRange(manifest, {
    stream_id: 's1',
    archive_id: 'a-chain-b',
    seq_start: 1,
    seq_end: 1,
    deleted_at: '2026-12-17T10:00:00+08:00',
  });

  const rebuilt = rebuildHotIndexFromL2(assets, manifest, {});
  assert.deepEqual(rebuilt.entries.map((e) => e.capsule_id), ['CASE-SINGLE']);

  const invalidated = invalidateTombstonedEntries(hot, manifest);
  assert.equal(invalidated.ok, true);
  assert.deepEqual(invalidated.removed_capsule_ids, ['CASE-CHAIN']);
  assert.deepEqual(
    invalidated.hotIndex.entries.map((e) => e.capsule_id),
    ['CASE-SINGLE']
  );
  assert.equal(invalidated.entries.length, 1);
  assert.equal(hot.entries.length, 2, 'invalidate must not mutate input');

  // Partial tombstone overlap on the single capsule removes it too.
  const manifest2 = tombstoneRange(manifest, {
    stream_id: 's1',
    archive_id: 'a-single',
    seq_start: 2,
    seq_end: 2,
  });
  const rebuilt2 = rebuildHotIndexFromL2(assets, manifest2, {});
  assert.equal(rebuilt2.entries.length, 0);
  const invalidated2 = invalidateTombstonedEntries(invalidated.hotIndex, manifest2);
  assert.deepEqual(invalidated2.removed_capsule_ids, ['CASE-SINGLE']);
  assert.deepEqual(invalidated2.hotIndex.entries, []);
  // L2 manual assets remain intact even though L3 excludes tombstones.
  assert.equal(Object.keys(assets.capsules).length, 2);
});

// ---------------------------------------------------------------------------
// 5. sealColdSegment -> unpackDRef lossless validation
// ---------------------------------------------------------------------------
test('sealColdSegment 生成 d_ref 可直接通过 T1 unpackDRef 无损校验，坏区间严格失败', () => {
  const events = makeEvents(1, 6, '封口');
  let manifest = createEmptyManifest();
  const setup = setupArchive(manifest, 'a-seal', events);
  manifest = setup.manifest;

  const sealed = sealColdSegment(manifest, {
    stream_id: 's1',
    archive_id: 'a-seal',
    seq_start: 2,
    seq_end: 4,
  });
  assert.equal(sealed.ok, true);
  assert.equal(sealed.d_ref.stream_id, 's1');
  assert.equal(sealed.d_ref.archive_id, 'a-seal');
  assert.equal(sealed.d_ref.seq_start, 2);
  assert.equal(sealed.d_ref.seq_end, 4);
  assert.equal(sealed.d_ref.status, 'active');
  assert.equal(sealed.d_ref.content_sha256.length, 64);
  assert.deepEqual(sealed.span, {
    first_ts: events[1].ts,
    last_ts: events[3].ts,
    count: 3,
  });

  const unpacked = unpackDRef(manifest, sealed.d_ref, { l2Tombstones: [] });
  assert.equal(unpacked.ok, true);
  assert.deepEqual(unpacked.events.map((e) => e.seq), [2, 3, 4]);
  assert.deepEqual(unpacked.events.map((e) => e.text), [
    '封口-seq-2',
    '封口-seq-3',
    '封口-seq-4',
  ]);
  assert.deepEqual(unpacked.span, sealed.span);

  // Out-of-range / gap span fails loudly instead of skipping missing rows.
  const beyond = sealColdSegment(manifest, {
    stream_id: 's1',
    archive_id: 'a-seal',
    seq_start: 5,
    seq_end: 8,
  });
  assert.equal(beyond.ok, false);
  assert.equal(beyond.code, ERROR_CODES.D_REF_SEQ_OUT_OF_RANGE);
  assert.equal(JSON.stringify(beyond).includes('封口-seq-5'), false);

  // Corrupt JSON line inside the target range -> D_REF_CORRUPT_LINE, no raw leak.
  const secret = '绝密坏行正文-不可泄漏';
  const tornFile = subPath('cold', 'torn-seal.jsonl');
  writeRaw(
    tornFile,
    [
      JSON.stringify(events[0]),
      JSON.stringify(events[1]),
      `{"seq":3,"ts":"2026-12-17T09:03:00+08:00","role":"user","text":"${secret}`,
      JSON.stringify(events[3]),
    ].join('\n') + '\n'
  );
  let manifestTorn = createEmptyManifest();
  manifestTorn = registerArchive(manifestTorn, {
    stream_id: 's1',
    archive_id: 'a-torn-seal',
    file_path: tornFile,
  });
  const corruptRes = sealColdSegment(manifestTorn, {
    stream_id: 's1',
    archive_id: 'a-torn-seal',
    seq_start: 1,
    seq_end: 4,
  });
  assert.equal(corruptRes.ok, false);
  assert.equal(corruptRes.code, ERROR_CODES.D_REF_CORRUPT_LINE);
  assert.equal(JSON.stringify(corruptRes).includes(secret), false);

  // Missing file / unregistered archive structured failures.
  let manifestMissing = createEmptyManifest();
  manifestMissing = registerArchive(manifestMissing, {
    stream_id: 's1',
    archive_id: 'a-missing',
    file_path: path.join(tmpDir, 'cold', 'does-not-exist.jsonl'),
  });
  const missingFile = sealColdSegment(manifestMissing, {
    stream_id: 's1',
    archive_id: 'a-missing',
    seq_start: 1,
    seq_end: 1,
  });
  assert.equal(missingFile.ok, false);
  assert.equal(missingFile.code, ERROR_CODES.FILE_MISSING);

  const unregistered = sealColdSegment(manifestMissing, {
    stream_id: 's1',
    archive_id: 'a-unknown',
    seq_start: 1,
    seq_end: 1,
  });
  assert.equal(unregistered.ok, false);
  assert.equal(unregistered.code, ERROR_CODES.ARCHIVE_NOT_FOUND);
});

// ---------------------------------------------------------------------------
// 6. scanNewColdEvents strictly incremental
// ---------------------------------------------------------------------------
test('scanNewColdEvents 严格只返回 seq > last_processed_seq 的增量合法事件', () => {
  const events = makeEvents(1, 5, '增量');
  let manifest = createEmptyManifest();
  const setup = setupArchive(manifest, 'a-inc', events);
  manifest = setup.manifest;

  // Add one torn line at the end; corruptLinesCount must surface it.
  const torn = '{"seq":6,"ts":"broken';
  const withCorrupt = fs
    .readFileSync(setup.filePath, 'utf8')
    .concat(`${torn}\n`);
  fs.writeFileSync(setup.filePath, withCorrupt, 'utf8');

  let watermark = createEmptyWatermark();
  watermark.archives['s1::a-inc'] = {
    last_processed_seq: 2,
    updated_at: '2026-12-17T09:30:00+08:00',
  };
  const scan = scanNewColdEvents(manifest, watermark, {
    stream_id: 's1',
    archive_id: 'a-inc',
  });
  assert.equal(scan.ok, true);
  assert.deepEqual(scan.events.map((e) => e.seq), [3, 4, 5]);
  assert.equal(scan.max_seq, 5);
  assert.equal(scan.corruptLinesCount, 1);
  assert.equal(JSON.stringify(scan).includes(torn), false, 'no raw corrupt preview leak');

  // Cursor at max -> empty incremental batch.
  watermark.archives['s1::a-inc'].last_processed_seq = 5;
  const scanEmpty = scanNewColdEvents(manifest, watermark, {
    stream_id: 's1',
    archive_id: 'a-inc',
  });
  assert.equal(scanEmpty.ok, true);
  assert.deepEqual(scanEmpty.events, []);
  assert.equal(scanEmpty.max_seq, 5);
  assert.equal(scanEmpty.corruptLinesCount, 1);

  // Empty watermark -> returns all valid events (seq 1..5), ignoring torn line.
  const scanAll = scanNewColdEvents(manifest, createEmptyWatermark(), {
    stream_id: 's1',
    archive_id: 'a-inc',
  });
  assert.equal(scanAll.ok, true);
  assert.deepEqual(scanAll.events.map((e) => e.seq), [1, 2, 3, 4, 5]);

  const missing = scanNewColdEvents(manifest, createEmptyWatermark(), {
    stream_id: 's1',
    archive_id: 'nope',
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, ERROR_CODES.ARCHIVE_NOT_FOUND);
});

// ---------------------------------------------------------------------------
// 7. Crash recovery idempotency
// ---------------------------------------------------------------------------
test('崩溃恢复幂等：崩溃于游标前 → 重跑同批胶囊不翻倍且游标最终正确推进', () => {
  const eventsA = makeEvents(1, 2, '崩溃A');
  const eventsB = makeEvents(3, 2, '崩溃B');
  const allEvents = [...eventsA, ...eventsB];
  let manifest = createEmptyManifest();
  const setup = setupArchive(manifest, 'a-crash', allEvents);
  manifest = setup.manifest;

  const sealA = sealColdSegment(manifest, {
    stream_id: 's1',
    archive_id: 'a-crash',
    seq_start: 1,
    seq_end: 2,
  });
  const sealB = sealColdSegment(manifest, {
    stream_id: 's1',
    archive_id: 'a-crash',
    seq_start: 3,
    seq_end: 4,
  });
  assert.equal(sealA.ok, true);
  assert.equal(sealB.ok, true);

  const batch = [
    makeCapsule('CASE-CRASH-1', sealA.d_ref),
    makeCapsule('CASE-CRASH-2', sealB.d_ref),
  ];
  const dir = path.join(tmpDir, 't7-crash');
  const l2Path = path.join(dir, 'manual-assets.json');
  const hotPath = path.join(dir, 'hot-index.json');
  const wmPath = path.join(dir, 'indexer-watermark.json');

  let crashed = null;
  try {
    commitIndexedCapsules({
      allowCreate: true,
      l2Path,
      hotIndexPath: hotPath,
      watermarkPath: wmPath,
      manifest,
      newCapsules: batch,
      nextSeqByArchive: { 's1::a-crash': 4 },
      simulateCrashBeforeWatermark: true,
    });
  } catch (err) {
    crashed = err;
  }
  assert.ok(crashed, 'simulated crash must throw');
  assert.equal(crashed.code, 'SIMULATED_CRASH_BEFORE_WATERMARK');

  // L2 + L3 were persisted before the crash, watermark was NOT advanced.
  const l2AfterCrash = loadL2Assets(l2Path);
  assert.equal(l2AfterCrash.ok, true);
  assert.equal(l2AfterCrash.existed, true);
  assert.equal(Object.keys(l2AfterCrash.assets.capsules).length, 2);
  const hotAfterCrash = loadHotIndex(hotPath);
  assert.equal(hotAfterCrash.ok, true);
  assert.equal(hotAfterCrash.hotIndex.entries.length, 2);
  const wmAfterCrash = loadWatermark(wmPath);
  assert.equal(wmAfterCrash.ok, true);
  assert.equal(wmAfterCrash.existed, false);
  assert.deepEqual(wmAfterCrash.watermark, createEmptyWatermark());

  // Rerun the exact same batch -> deduplicated, no duplicates, watermark advances.
  const rerun = commitIndexedCapsules({
    allowCreate: true,
    l2Path,
    hotIndexPath: hotPath,
    watermarkPath: wmPath,
    manifest,
    newCapsules: batch,
    nextSeqByArchive: { 's1::a-crash': 4 },
  });
  assert.equal(rerun.ok, true);
  assert.equal(rerun.added_count, 0);
  assert.equal(rerun.deduplicated_count, 2);
  assert.equal(rerun.total_hot_entries, 2);
  assert.equal(
    rerun.watermark.archives[JSON.stringify(['s1', 'a-crash'])].last_processed_seq,
    4
  );
  const l2AfterRerun = loadL2Assets(l2Path);
  assert.equal(Object.keys(l2AfterRerun.assets.capsules).length, 2);
  const hotAfterRerun = loadHotIndex(hotPath);
  assert.equal(hotAfterRerun.hotIndex.entries.length, 2);
  const wmAfterRerun = loadWatermark(wmPath);
  assert.equal(wmAfterRerun.existed, true);
  assert.equal(wmAfterRerun.watermark.archives[JSON.stringify(['s1', 'a-crash'])].last_processed_seq, 4);

  // A second replay is still idempotent.
  const replay = commitIndexedCapsules({
    allowCreate: true,
    l2Path,
    hotIndexPath: hotPath,
    watermarkPath: wmPath,
    manifest,
    newCapsules: batch,
    nextSeqByArchive: { 's1::a-crash': 4 },
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.deduplicated_count, 2);
  assert.equal(replay.total_hot_entries, 2);

  // Regressions are rejected explicitly and leave the durable cursor intact.
  assert.throws(() => commitIndexedCapsules({
    allowCreate: true,
    l2Path,
    hotIndexPath: hotPath,
    watermarkPath: wmPath,
    manifest,
    newCapsules: [],
    nextSeqByArchive: { 's1::a-crash': 2 },
  }), { code: 'watermark_invalid' });
  assert.equal(loadWatermark(wmPath).watermark.archives[JSON.stringify(['s1', 'a-crash'])].last_processed_seq, 4);

  // No leftover temp files in state dir.
  assert.deepEqual(
    fs.readdirSync(dir).sort(),
    ['hot-index.json', 'indexer-watermark.json', 'manual-assets.json']
  );
});

// ---------------------------------------------------------------------------
// 8. Immutable sealed segment guard
// ---------------------------------------------------------------------------
test('不可变封口守卫：续加/改写已封口 d_ref 或 linked_d_refs 被硬拒且不落盘', () => {
  const events = makeEvents(1, 4, '封口守卫');
  let manifest = createEmptyManifest();
  manifest = setupArchive(manifest, 'a-guard', events).manifest;

  const seal12 = sealColdSegment(manifest, {
    stream_id: 's1',
    archive_id: 'a-guard',
    seq_start: 1,
    seq_end: 2,
  });
  const seal14 = sealColdSegment(manifest, {
    stream_id: 's1',
    archive_id: 'a-guard',
    seq_start: 1,
    seq_end: 4,
  });
  const seal3 = sealColdSegment(manifest, {
    stream_id: 's1',
    archive_id: 'a-guard',
    seq_start: 3,
    seq_end: 3,
  });
  assert.equal(seal12.ok, true);
  assert.equal(seal14.ok, true);
  assert.equal(seal3.ok, true);

  const original = makeCapsule('CASE-GUARD', seal12.d_ref);

  // Pure upsert guard.
  const assets = upsertManualCapsule(createEmptyL2Assets(), original).assets;
  const extended = makeCapsule('CASE-GUARD', seal14.d_ref);
  const direct = upsertManualCapsule(assets, extended);
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'sealed_segment_immutable');

  const linkedChanged = {
    ...original,
    linked_d_refs: [seal3.d_ref],
  };
  const directLinked = upsertManualCapsule(assets, linkedChanged);
  assert.equal(directLinked.ok, false);
  assert.equal(directLinked.code, 'sealed_segment_immutable');

  // Commit guard: rejected batch must not modify any persisted file.
  const dir = path.join(tmpDir, 't8-guard');
  const l2Path = path.join(dir, 'manual-assets.json');
  const hotPath = path.join(dir, 'hot-index.json');
  const wmPath = path.join(dir, 'indexer-watermark.json');
  const first = commitIndexedCapsules({
    allowCreate: true,
    l2Path,
    hotIndexPath: hotPath,
    watermarkPath: wmPath,
    manifest,
    newCapsules: [original],
    nextSeqByArchive: { 's1::a-guard': 2 },
  });
  assert.equal(first.ok, true);

  const snapshot = {
    l2: fs.readFileSync(l2Path, 'utf8'),
    hot: fs.readFileSync(hotPath, 'utf8'),
    wm: fs.readFileSync(wmPath, 'utf8'),
  };

  assert.throws(() => commitIndexedCapsules({
    allowCreate: true,
    l2Path,
    hotIndexPath: hotPath,
    watermarkPath: wmPath,
    manifest,
    newCapsules: [extended],
    nextSeqByArchive: { 's1::a-guard': 4 },
  }), { code: 'sealed_segment_immutable' });
  assert.equal(fs.readFileSync(l2Path, 'utf8'), snapshot.l2);
  assert.equal(fs.readFileSync(hotPath, 'utf8'), snapshot.hot);
  assert.equal(fs.readFileSync(wmPath, 'utf8'), snapshot.wm);

  assert.throws(() => commitIndexedCapsules({
    allowCreate: true,
    l2Path,
    hotIndexPath: hotPath,
    watermarkPath: wmPath,
    manifest,
    newCapsules: [linkedChanged],
    nextSeqByArchive: { 's1::a-guard': 3 },
  }), { code: 'sealed_segment_immutable' });
  assert.equal(loadWatermark(wmPath).watermark.archives[JSON.stringify(['s1', 'a-guard'])].last_processed_seq, 2);
});

// ---------------------------------------------------------------------------
// 9. Usage: three ledgers + same-turn retry idempotency
// ---------------------------------------------------------------------------
test('三账分记与同轮重试幂等：candidate/injected/confirmed 各记各账且同 turn 不翻倍', () => {
  const empty = createEmptyHotIndex();
  let hi = empty;

  // Candidate retries within the same turn T-1 count once.
  hi = recordCapsuleUsage(hi, 'CAP-1', 'candidate', { turn_id: 'T-1' });
  hi = recordCapsuleUsage(hi, 'CAP-1', 'candidate', { turn_id: 'T-1' });
  assert.equal(hi.usage['CAP-1'].candidate_count, 1);
  assert.equal(hi.usage['CAP-1'].injected_count, 0);
  assert.equal(hi.usage['CAP-1'].confirmed_count, 0);
  assert.deepEqual(hi.usage['CAP-1'].last_candidate_turn_ids, ['T-1']);

  // Injected retries within the same turn T-1 count once; timestamp stays first.
  hi = recordCapsuleUsage(hi, 'CAP-1', 'injected', {
    turn_id: 'T-1',
    now_ts: '2026-12-17T11:00:00+08:00',
  });
  hi = recordCapsuleUsage(hi, 'CAP-1', 'injected', {
    turn_id: 'T-1',
    now_ts: '2026-12-17T11:05:00+08:00',
  });
  assert.equal(hi.usage['CAP-1'].injected_count, 1);
  assert.equal(hi.usage['CAP-1'].candidate_count, 1);
  assert.equal(hi.usage['CAP-1'].confirmed_count, 0);
  assert.equal(hi.usage['CAP-1'].last_injected_at, '2026-12-17T11:00:00+08:00');
  assert.deepEqual(hi.usage['CAP-1'].last_injected_turn_ids, ['T-1']);

  // Confirmed retries within the same turn T-1 count once, independently.
  hi = recordCapsuleUsage(hi, 'CAP-1', 'confirmed', { turn_id: 'T-1' });
  hi = recordCapsuleUsage(hi, 'CAP-1', 'confirmed', { turn_id: 'T-1' });
  assert.equal(hi.usage['CAP-1'].confirmed_count, 1);
  assert.equal(hi.usage['CAP-1'].candidate_count, 1);
  assert.equal(hi.usage['CAP-1'].injected_count, 1);

  // New turns increment each ledger.
  hi = recordCapsuleUsage(hi, 'CAP-1', 'candidate', { turn_id: 'T-2' });
  hi = recordCapsuleUsage(hi, 'CAP-1', 'injected', {
    turn_id: 'T-2',
    now_ts: '2026-12-17T12:00:00+08:00',
  });
  hi = recordCapsuleUsage(hi, 'CAP-1', 'confirmed', { turn_id: 'T-2' });
  assert.equal(hi.usage['CAP-1'].candidate_count, 2);
  assert.equal(hi.usage['CAP-1'].injected_count, 2);
  assert.equal(hi.usage['CAP-1'].confirmed_count, 2);
  assert.equal(hi.usage['CAP-1'].last_injected_at, '2026-12-17T12:00:00+08:00');
  assert.deepEqual(hi.usage['CAP-1'].last_injected_turn_ids, ['T-1', 'T-2']);
  assert.deepEqual(hi.usage['CAP-1'].last_candidate_turn_ids, ['T-1', 'T-2']);

  // Separate capsule keeps its own ledger.
  hi = recordCapsuleUsage(hi, 'CAP-2', 'injected', {
    turn_id: 'T-9',
    now_ts: '2026-12-17T13:00:00+08:00',
  });
  assert.equal(hi.usage['CAP-2'].injected_count, 1);
  assert.equal(hi.usage['CAP-1'].injected_count, 2);

  // Purity: original object untouched.
  assert.deepEqual(empty, createEmptyHotIndex());

  // Unknown event type fails loudly.
  assert.throws(() => recordCapsuleUsage(hi, 'CAP-1', 'bogus', { turn_id: 'T-1' }), /unknown usage eventType/);
});

// ---------------------------------------------------------------------------
// 10. Corrupt L2/L3/watermark JSON -> structured errors, no silent swallow
// ---------------------------------------------------------------------------
test('损坏的 L2/L3/watermark JSON 返回结构化错误，不静默吞错', () => {
  const badDir = path.join(tmpDir, 't10-corrupt');
  const corruptText = '{"schema_version":1,"capsules":{';

  const l2Bad = writeRaw(path.join(badDir, 'bad-l2.json'), corruptText);
  const rL2 = loadL2Assets(l2Bad);
  assert.equal(rL2.ok, false);
  assert.equal(rL2.code, 'l2_corrupt');
  assert.equal(typeof rL2.error, 'string');
  assert.ok(rL2.error.length > 0);

  const hotBad = writeRaw(path.join(badDir, 'bad-hot.json'), corruptText);
  const rHot = loadHotIndex(hotBad);
  assert.equal(rHot.ok, false);
  assert.equal(rHot.code, 'hot_index_corrupt');
  assert.equal(typeof rHot.error, 'string');

  const wmBad = writeRaw(path.join(badDir, 'bad-wm.json'), corruptText);
  const rWm = loadWatermark(wmBad);
  assert.equal(rWm.ok, false);
  assert.equal(rWm.code, 'watermark_corrupt');
  assert.equal(typeof rWm.error, 'string');

  // Structurally invalid (but parseable) payloads also fail structurally.
  const l2BadShape = writeRaw(
    path.join(badDir, 'bad-l2-shape.json'),
    JSON.stringify({ schema_version: SCHEMA_VERSION, capsules: [], ob_evidence_map: {}, corrections: [] })
  );
  assert.equal(loadL2Assets(l2BadShape).code, 'l2_corrupt');

  const hotBadShape = writeRaw(
    path.join(badDir, 'bad-hot-shape.json'),
    JSON.stringify({ schema_version: SCHEMA_VERSION, entries: 'nope', usage: {} })
  );
  assert.equal(loadHotIndex(hotBadShape).code, 'hot_index_corrupt');

  const hotRawText = writeRaw(
    path.join(badDir, 'hot-raw-text.json'),
    JSON.stringify({
      schema_version: SCHEMA_VERSION,
      entries: [
        {
          capsule_id: 'X',
          scope: 's1',
          keys: ['k'],
          d_ref: {
            stream_id: 's1',
            archive_id: 'a',
            seq_start: 1,
            seq_end: 1,
            content_sha256: 'a'.repeat(64),
            status: 'active',
          },
          text: '偷渡的原话',
        },
      ],
      usage: {},
    })
  );
  const rHotRaw = loadHotIndex(hotRawText);
  assert.equal(rHotRaw.ok, false);
  assert.equal(typeof rHotRaw.error, 'string');

  const wmBadShape = writeRaw(
    path.join(badDir, 'bad-wm-shape.json'),
    JSON.stringify({
      schema_version: SCHEMA_VERSION,
      archives: { 's1::a': { last_processed_seq: -1 } },
    })
  );
  assert.equal(loadWatermark(wmBadShape).code, 'watermark_corrupt');

  // Commit refuses to run over corrupt state and does not overwrite it.
  const manifest = createEmptyManifest();
  assert.throws(() => commitIndexedCapsules({
    allowCreate: true,
    l2Path: path.join(badDir, 'fresh-l2.json'),
    hotIndexPath: path.join(badDir, 'fresh-hot.json'),
    watermarkPath: wmBad,
    manifest,
    newCapsules: [],
    nextSeqByArchive: {},
  }), { code: 'watermark_corrupt' });
  assert.equal(fs.readFileSync(wmBad, 'utf8'), corruptText);
  assert.equal(fs.existsSync(path.join(badDir, 'fresh-l2.json')), false);
  assert.equal(fs.existsSync(path.join(badDir, 'fresh-hot.json')), false);
});

// ---------------------------------------------------------------------------
// 11. Invalid capsule + OB link validation + atomic save tmp cleanup
// ---------------------------------------------------------------------------
test('非法胶囊/非法 d_ref 结构化拒绝；hot-index/watermark 原子写无残留临时文件', () => {
  const ref = makeDRef('s1', 'a-val', makeEvents(1, 1));

  const invalid = upsertManualCapsule(createEmptyL2Assets(), {
    capsule_id: 'BAD',
    scope: 's1',
    keys: [],
    d_ref: ref,
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, ERROR_CODES.HOT_ENTRY_INVALID);

  const badLink = linkObEvidence(createEmptyL2Assets(), 'bucket', {
    claim_id: 'c',
    d_ref: { stream_id: 's1' },
  });
  assert.equal(badLink.ok, false);
  assert.equal(badLink.code, ERROR_CODES.D_REF_INVALID);

  const dir = path.join(tmpDir, 't11-atomic');
  const hotPath = path.join(dir, 'hot-index.json');
  const wmPath = path.join(dir, 'indexer-watermark.json');
  saveHotIndexAtomic(hotPath, createEmptyHotIndex());
  saveWatermarkAtomic(wmPath, createEmptyWatermark());
  assert.deepEqual(fs.readdirSync(dir).sort(), ['hot-index.json', 'indexer-watermark.json']);
  assert.deepEqual(loadHotIndex(hotPath).hotIndex, createEmptyHotIndex());
  assert.deepEqual(loadWatermark(wmPath).watermark, createEmptyWatermark());
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
const failures = [];

try {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trna-t2-'));
  for (let i = 0; i < tests.length; i += 1) {
    const t = tests[i];
    const label = `T2-${String(i + 1).padStart(2, '0')}`;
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
console.log(`T2 hot-index 测试汇总: ${passed}/${tests.length} 通过, ${failed} 失败`);
if (failed > 0 || passed !== tests.length) {
  process.exitCode = 1;
} else {
  console.log('ALL PASS');
}
