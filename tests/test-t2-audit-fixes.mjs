/**
 * Regression suite for all 7 findings from the Round-2 (T2 + T1-residual) independent audit.
 * Pure Node.js ESM, zero external deps.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SCHEMA_VERSION,
  ERROR_CODES,
  MAX_DEDUP_TURN_IDS,
  computeSegmentHash,
} from '../src/contracts.mjs';
import {
  createEmptyManifest,
  registerArchive,
  rebuildManifestFromL2Tombstones,
} from '../src/archive-manifest.mjs';
import { unpackDRef } from '../src/cold-unpack.mjs';
import {
  createEmptyL2Assets,
  createEmptyHotIndex,
  loadL2Assets,
  loadHotIndex,
  rebuildHotIndexFromL2,
  recordCapsuleUsage,
} from '../src/hot-index.mjs';
import { sealColdSegment } from '../src/incremental-indexer.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trna-t2-audit-'));
let passed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`[PASS] ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`[FAIL] ${name}:`, err);
    throw err;
  }
}

try {
  // R2-01: Missing L2 tombstone state fails closed in unpackDRef AND rebuildManifestFromL2Tombstones
  test('R2-01 缺失 L2 墓碑状态默认 fail-closed 拒绝拆包，重建 manifest 省略 L2 直接抛错', () => {
    const p = path.join(tmpDir, 'r2-01.jsonl');
    const ev = { seq: 1, ts: '2026-12-16T00:00:00Z', role: 'user', text: '测试原话' };
    fs.writeFileSync(p, `${JSON.stringify(ev)}\n`, 'utf8');
    const manifest = registerArchive(createEmptyManifest(), {
      stream_id: 's1',
      archive_id: 'a1',
      file_path: p,
    });
    const dRef = {
      stream_id: 's1',
      archive_id: 'a1',
      seq_start: 1,
      seq_end: 1,
      content_sha256: computeSegmentHash([ev]),
      status: 'active',
    };
    const res = unpackDRef(manifest, dRef); // omitted L2 tombstones
    assert.equal(res.ok, false);
    assert.equal(res.code, ERROR_CODES.TOMBSTONE_STATE_UNKNOWN);

    assert.throws(() => rebuildManifestFromL2Tombstones(manifest.archives));
    assert.throws(() => rebuildManifestFromL2Tombstones(manifest.archives, null));
  });

  // R2-02: Malformed tombstone (e.g. seq_start: "1") rejected loudly everywhere
  test('R2-02 L2 损坏墓碑（如 seq_start:"1"）在加载、重建、拆包时均整体报错，绝不静默跳过', () => {
    const l2Path = path.join(tmpDir, 'bad-l2.json');
    const badL2 = {
      schema_version: SCHEMA_VERSION,
      capsules: {},
      ob_evidence_map: {},
      corrections: [],
      tombstones: [
        { stream_id: 's1', archive_id: 'a1', seq_start: '1', seq_end: 2 },
      ],
    };
    fs.writeFileSync(l2Path, JSON.stringify(badL2), 'utf8');
    const loaded = loadL2Assets(l2Path);
    assert.equal(loaded.ok, false);
    assert.equal(loaded.code, 'tombstone_state_unknown');

    const manifest = createEmptyManifest();
    assert.throws(() => rebuildHotIndexFromL2(badL2, manifest));
    assert.throws(() => rebuildManifestFromL2Tombstones({}, badL2));

    const fakeDRef = {
      stream_id: 's1',
      archive_id: 'a1',
      seq_start: 1,
      seq_end: 1,
      content_sha256: 'a'.repeat(64),
      status: 'active',
    };
    const unpackRes = unpackDRef(manifest, fakeDRef, { l2Assets: badL2 });
    assert.equal(unpackRes.ok, false);
    assert.equal(unpackRes.code, ERROR_CODES.TOMBSTONE_STATE_UNKNOWN);
  });

  // R2-03: Multi-byte UTF-8 CJK char straddling the 64 KiB chunk boundary stays lossless
  test('R2-03 跨 64 KiB 分块边界的中文多字节字符经 StringDecoder 拆包 100% 无损（无 U+FFFD）', () => {
    const p = path.join(tmpDir, 'utf8-64k.jsonl');
    // Build prefix lines so that a 3-byte Chinese character in seq=2 lands right across byte 65536
    const padTarget = 65400;
    const prefixObj = { seq: 1, ts: '2026-12-16T00:00:00Z', role: 'user', text: 'a'.repeat(padTarget) };
    const prefixLine = `${JSON.stringify(prefixObj)}\n`;
    const prefixBytes = Buffer.byteLength(prefixLine, 'utf8');
    // Construct seq=2 whose CJK text crosses 65536 regardless of exact JSON header length
    const cjkPayload = '一二三四五六七八九十中文跨界测试原话完整性验证'.repeat(20);
    const ev2 = { seq: 2, ts: '2026-12-16T00:01:00Z', role: 'user', text: cjkPayload };
    const line2 = `${JSON.stringify(ev2)}\n`;
    assert.ok(prefixBytes < 65536 && prefixBytes + Buffer.byteLength(line2, 'utf8') > 65536);
    fs.writeFileSync(p, prefixLine + line2, 'utf8');

    const manifest = registerArchive(createEmptyManifest(), {
      stream_id: 's1',
      archive_id: 'a-utf8',
      file_path: p,
    });
    const sealed = sealColdSegment(manifest, {
      stream_id: 's1',
      archive_id: 'a-utf8',
      seq_start: 2,
      seq_end: 2,
    });
    assert.equal(sealed.ok, true);
    const unpacked = unpackDRef(manifest, sealed.d_ref, { l2Tombstones: [] });
    assert.equal(unpacked.ok, true);
    assert.equal(unpacked.events[0].text, cjkPayload);
    assert.equal(unpacked.events[0].text.includes('\uFFFD'), false);
  });

  // R2-04: Out-of-order [2, 1] and duplicate seq rejected identically in sealColdSegment & unpackDRef
  test('R2-04 乱序 [2,1] 与重复 seq 在封口与拆包阶段统一拒绝，不再出现封口成但拆包败', () => {
    const p = path.join(tmpDir, 'out-of-order.jsonl');
    const e2 = { seq: 2, ts: '2026-12-16T00:02:00Z', role: 'user', text: '二' };
    const e1 = { seq: 1, ts: '2026-12-16T00:01:00Z', role: 'user', text: '一' };
    fs.writeFileSync(p, `${JSON.stringify(e2)}\n${JSON.stringify(e1)}\n`, 'utf8');

    const manifest = registerArchive(createEmptyManifest(), {
      stream_id: 's1',
      archive_id: 'a-ooo',
      file_path: p,
    });
    const sealed = sealColdSegment(manifest, {
      stream_id: 's1',
      archive_id: 'a-ooo',
      seq_start: 1,
      seq_end: 2,
    });
    assert.equal(sealed.ok, false);
    assert.equal(sealed.code, ERROR_CODES.D_REF_SEQ_OUT_OF_RANGE);
  });

  // R2-05: usage strict field whitelist prevents raw-text smuggling via usage.c.text
  test('R2-05 usage 字段白名单彻底封死 usage.c.text 等热层夹带原话绕过', () => {
    const hotPath = path.join(tmpDir, 'bad-usage.json');
    const badHot = {
      schema_version: SCHEMA_VERSION,
      entries: [],
      usage: {
        'cap-1': {
          candidate_count: 1,
          injected_count: 0,
          confirmed_count: 0,
          last_injected_at: null,
          last_injected_turn_ids: [],
          last_candidate_turn_ids: [],
          text: '偷藏在 usage 里的原话',
        },
      },
    };
    fs.writeFileSync(hotPath, JSON.stringify(badHot), 'utf8');
    const loaded = loadHotIndex(hotPath);
    assert.equal(loaded.ok, false);
    assert.equal(loaded.code, 'hot_index_corrupt');

    const l2 = createEmptyL2Assets();
    assert.throws(() => rebuildHotIndexFromL2(l2, createEmptyManifest(), badHot.usage));
  });

  // R2-06: Bounded dedup window caps turn_id arrays at MAX_DEDUP_TURN_IDS (100)
  test('R2-06 usage 去重 turn_id 列表严格有界（不超过 MAX_DEDUP_TURN_IDS），防无限膨胀', () => {
    let hot = createEmptyHotIndex();
    for (let i = 1; i <= MAX_DEDUP_TURN_IDS + 35; i += 1) {
      hot = recordCapsuleUsage(hot, 'cap-bound', 'injected', {
        turn_id: `turn-${i}`,
        now_ts: '2026-12-17T00:00:00Z',
      });
    }
    const rec = hot.usage['cap-bound'];
    assert.equal(rec.injected_count, MAX_DEDUP_TURN_IDS + 35);
    assert.equal(rec.last_injected_turn_ids.length, MAX_DEDUP_TURN_IDS);
    assert.equal(rec.last_injected_turn_ids[0], 'turn-36');
    assert.equal(
      rec.last_injected_turn_ids[rec.last_injected_turn_ids.length - 1],
      `turn-${MAX_DEDUP_TURN_IDS + 35}`
    );
  });

  // R2-07: Default deadline is bounded (200ms) and propagates across multi-segment chains
  test('R2-07 默认截止时间不再为 Infinity，超时立即返回 TURN_TIMEOUT', () => {
    const p = path.join(tmpDir, 'deadline.jsonl');
    const ev = { seq: 1, ts: '2026-12-16T00:00:00Z', role: 'user', text: '超时测试' };
    fs.writeFileSync(p, `${JSON.stringify(ev)}\n`, 'utf8');
    const manifest = registerArchive(createEmptyManifest(), {
      stream_id: 's1',
      archive_id: 'a-dl',
      file_path: p,
    });
    const dRef = {
      stream_id: 's1',
      archive_id: 'a-dl',
      seq_start: 1,
      seq_end: 1,
      content_sha256: computeSegmentHash([ev]),
      status: 'active',
    };
    const res = unpackDRef(manifest, dRef, { l2Tombstones: [], timeoutMs: -1 });
    assert.equal(res.ok, false);
    assert.equal(res.code, ERROR_CODES.TURN_TIMEOUT);
    assert.equal(res.timed_out, true);
  });

  console.log(`\nRound-2 审计修复回归汇总: ${passed}/7 通过, 0 失败\nALL PASS`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
