/**
 * Regression suite for all 6 findings from the T1 independent audit.
 * Pure Node.js ESM, zero external deps.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ERROR_CODES,
  computeSegmentHash,
  validateDRef,
  validateHotEntry,
  assertHotEntryNoRawText,
} from '../src/contracts.mjs';
import {
  createEmptyManifest,
  registerArchive,
  rebuildManifestFromL2Tombstones,
} from '../src/archive-manifest.mjs';
import { unpackDRef, unpackCapsuleCold } from '../src/cold-unpack.mjs';
import {
  createEmptyL2Assets,
  addL2Tombstone,
  upsertManualCapsule,
  rebuildHotIndexFromL2,
} from '../src/hot-index.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trna-t1-audit-'));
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
  const coldPath = path.join(tmpDir, 'events.jsonl');
  const ev1 = { seq: 1, ts: '2026-12-16T06:23:00Z', role: 'user', text: '第一句原话', extra_meta: 'should_not_leak' };
  const ev2 = { seq: 2, ts: '2026-12-16T06:24:00Z', role: 'assistant', text: '第二句原话' };
  fs.writeFileSync(coldPath, `${JSON.stringify(ev1)}\n${JSON.stringify(ev2)}\n`, 'utf8');

  const validHash = computeSegmentHash([ev1, ev2]);
  const validDRef = {
    stream_id: 's1',
    archive_id: 'a1',
    seq_start: 1,
    seq_end: 2,
    content_sha256: validHash,
    status: 'active',
  };

  // Audit #1: L2 tombstones survive L3 manifest deletion & rebuild; unknown tombstone state fails closed
  test('AUDIT-01 L2 墓碑在重建 L3 manifest 后仍生效，且墓碑状态不明时 fail-closed 拒绝拆包', () => {
    let l2 = createEmptyL2Assets();
    const up = upsertManualCapsule(l2, {
      capsule_id: 'cap-1',
      scope: 's1',
      keys: ['测试'],
      d_ref: validDRef,
    });
    assert.equal(up.ok, true);
    l2 = addL2Tombstone(up.assets, {
      stream_id: 's1',
      archive_id: 'a1',
      seq_start: 1,
      seq_end: 1,
      reason: 'user_deleted',
    });

    // Fresh manifest rebuilt WITHOUT copying old manifest tombstones:
    const freshManifest = registerArchive(createEmptyManifest(), {
      stream_id: 's1',
      archive_id: 'a1',
      file_path: coldPath,
    });
    // Passing l2Assets prevents resurrection
    const blocked = unpackDRef(freshManifest, validDRef, { l2Assets: l2 });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, ERROR_CODES.D_REF_TOMBSTONED);

    // Rebuilding manifest with L2 tombstones also blocks (with explicit L2 state)
    const restoredManifest = rebuildManifestFromL2Tombstones(freshManifest.archives, l2);
    const blocked2 = unpackDRef(restoredManifest, validDRef, { l2Tombstones: [] });
    assert.equal(blocked2.ok, false);
    assert.equal(blocked2.code, ERROR_CODES.D_REF_TOMBSTONED);

    // Rebuild L3 hot index with fresh manifest still drops tombstoned capsule via L2 tombstones
    const hot = rebuildHotIndexFromL2(l2, freshManifest);
    assert.equal(hot.entries.length, 0);

    // Fail-closed when L2 tombstone state is unknown/corrupt
    const failClosed = unpackDRef(freshManifest, validDRef, { tombstoneState: { ok: false } });
    assert.equal(failClosed.ok, false);
    assert.equal(failClosed.code, ERROR_CODES.TOMBSTONE_STATE_UNKNOWN);
  });

  // Audit #2: Nested raw-text fields & unknown fields rejected by strict whitelist
  test('AUDIT-02 嵌套原话字段与未知字段被严格白名单全部拦截', () => {
    const nested = {
      capsule_id: 'cap-nested',
      scope: 's1',
      keys: ['k1'],
      d_ref: validDRef,
      custom: { text: '偷藏的原话' },
    };
    const noRaw = assertHotEntryNoRawText(nested);
    assert.equal(noRaw.ok, false);
    assert.equal(noRaw.code, ERROR_CODES.HOT_ENTRY_RAW_TEXT_FORBIDDEN);
    assert.equal(validateHotEntry(nested).ok, false);

    const unknownTop = {
      capsule_id: 'cap-unknown',
      scope: 's1',
      keys: ['k1'],
      d_ref: validDRef,
      sneaky_blob: 'hello',
    };
    assert.equal(validateHotEntry(unknownTop).ok, false);

    const sneakyDRef = { ...validDRef, text: '偷藏在 d_ref 里' };
    assert.equal(validateDRef(sneakyDRef).ok, false);
  });

  // Audit #3: Explicit status='corrupt' rejected before disk access
  test('AUDIT-03 显式标为 corrupt 的 d_ref 在读盘前即硬拒', () => {
    const manifest = registerArchive(createEmptyManifest(), {
      stream_id: 's1',
      archive_id: 'a1',
      file_path: coldPath,
    });
    const corruptRef = { ...validDRef, status: 'corrupt' };
    const res = unpackDRef(manifest, corruptRef, { l2Tombstones: [] });
    assert.equal(res.ok, false);
    assert.equal(res.code, ERROR_CODES.D_REF_BROKEN);
    assert.equal(res.d_ref_broken, true);
    assert.equal(res.events, undefined);
  });

  // Audit #4: Malformed linked_d_refs ([null] or non-array) never silently truncated
  test('AUDIT-04 损坏的 linked_d_refs（[null] 或非数组）整体失败，绝不静默截短', () => {
    const manifest = registerArchive(createEmptyManifest(), {
      stream_id: 's1',
      archive_id: 'a1',
      file_path: coldPath,
    });
    const withNull = unpackCapsuleCold(manifest, {
      capsule_id: 'cap-null',
      d_ref: validDRef,
      linked_d_refs: [null],
    });
    assert.equal(withNull.ok, false);
    assert.equal(withNull.code, ERROR_CODES.D_REF_INVALID);

    const withObj = unpackCapsuleCold(manifest, {
      capsule_id: 'cap-obj',
      d_ref: validDRef,
      linked_d_refs: { broken: true },
    });
    assert.equal(withObj.ok, false);
    assert.equal(withObj.code, ERROR_CODES.D_REF_INVALID);
  });

  // Audit #5: Strict event field types in hash + canonical projection strips unhashed extras
  test('AUDIT-05 非字符串 text 拒绝哈希碰撞，拆包仅返回受哈希保护的规范字段投影', () => {
    assert.throws(() => computeSegmentHash([{ seq: 1, ts: '2026-12-16', role: 'user', text: { a: 1 } }]));

    const manifest = registerArchive(createEmptyManifest(), {
      stream_id: 's1',
      archive_id: 'a1',
      file_path: coldPath,
    });
    const res = unpackDRef(manifest, validDRef, { l2Tombstones: [] });
    assert.equal(res.ok, true);
    assert.deepEqual(Object.keys(res.events[0]).sort(), ['role', 'seq', 'text', 'ts']);
    assert.equal(res.events[0].extra_meta, undefined);
  });

  // Audit #6: Bounded chunked scan enforces timeout & maxBytes without reading unbounded files
  test('AUDIT-06 有界分块读取支持超时立即降级与 maxBytes 硬上限', () => {
    const manifest = registerArchive(createEmptyManifest(), {
      stream_id: 's1',
      archive_id: 'a1',
      file_path: coldPath,
    });
    // Already-expired deadline -> immediate TURN_TIMEOUT
    const timedOut = unpackDRef(manifest, validDRef, { l2Tombstones: [], deadlineMs: performance.now() - 1 });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.code, ERROR_CODES.TURN_TIMEOUT);
    assert.equal(timedOut.timed_out, true);

    // Byte budget smaller than file -> COLD_SCAN_LIMIT_EXCEEDED
    const tooBig = unpackDRef(manifest, validDRef, { l2Tombstones: [], maxBytes: 10 });
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.code, ERROR_CODES.COLD_SCAN_LIMIT_EXCEEDED);
  });

  console.log(`\nT1 审计修复回归汇总: ${passed}/6 通过, 0 失败\nALL PASS`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
