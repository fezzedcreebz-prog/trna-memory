import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as api from '../src/index.mjs';
import * as hot from '../src/hot-index.mjs';
import { createEmptyManifest, resolveArchivePath } from '../src/archive-manifest.mjs';

const scope = 's1', now_ts = '2026-12-17T12:00:00Z';
const ids = { stream_id: scope, archive_id: 'a' };
const MiB = 1024 * 1024;
function fixture(t, text = 'hello') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trna-edge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file_path = path.join(dir, 'cold');
  fs.writeFileSync(file_path, JSON.stringify({ seq: 1, ts: now_ts, role: 'user', text }) + '\n');
  const manifest = api.registerArchive(createEmptyManifest(), { ...ids, file_path });
  const { d_ref } = api.sealColdSegment(manifest, { ...ids, seq_start: 1, seq_end: 1 });
  assert.ok(d_ref);
  const entry = { capsule_id: 'c', scope, keys: ['alpha'], d_ref };
  const l2Assets = hot.upsertManualCapsule(hot.createEmptyL2Assets(), entry).assets;
  const opts = { manifest, l2Assets, now_ts, scope, text: 'alpha', mode: 'active',
    hotIndexPath: path.join(dir, 'hot.json'), turn_id: 'test', obItems: [], budgets: {}, timeoutMs: 200 };
  return { opts, entry, file_path, dir };
}

for (const field of ['scope','text','turn_id','obItems','budgets','timeoutMs']) {
  test('M-01 single read and safe failure for ' + field, t => {
    const { opts } = fixture(t);
    const value = opts[field];
    let reads = 0;
    Object.defineProperty(opts, field, { get() {
      if (++reads > 1) throw Error('secret');
      return value;
    } });
    assert.ok(api.runTrnaTurn(opts).injectText);
    assert.equal(reads, 1);
    const failed = api.runTrnaTurn(opts);
    assert.equal(failed.ok, false);
    assert.equal(failed.injectText, '');
    assert.equal(failed.pendingDelivery, null);
    assert.doesNotMatch(JSON.stringify(failed), /secret/);
  });
}
test('M-01 ack and nested deadline', t => {
  const { opts } = fixture(t);
  let reads = 0;
  opts.budgets = { get turnTimeoutMs() { return ++reads === 1 ? 200 : 0.001; } };
  const r = api.runTrnaTurn(opts);
  assert.equal(reads, 1);
  for (const key of ['pendingDelivery','hotIndex']) {
    const fail = api.ackInjected({ ...r, get [key]() { throw Error('secret'); } });
    assert.equal(fail.ok, false);
    assert.doesNotMatch(JSON.stringify(fail), /secret/);
  }
});

test('M-02 reserved ids and own dictionary keys', t => {
  const { entry } = fixture(t);
  for (const capsule_id of ['__proto__', 'constructor', 'prototype']) {
    const r = hot.upsertManualCapsule(hot.createEmptyL2Assets(), { ...entry, capsule_id });
    assert.equal(r.code, api.ERROR_CODES.HOT_ENTRY_INVALID);
    const linked = hot.linkObEvidence(hot.createEmptyL2Assets(), capsule_id,
      { claim_id: 'x', d_ref: entry.d_ref });
    assert.ok(Object.hasOwn(linked.assets.ob_evidence_map, capsule_id));
  }
  assert.ok(hot.upsertManualCapsule(hot.createEmptyL2Assets(), { ...entry, capsule_id: 'toString' }).ok);
});

test('M-03 bounded ledger, ack, retry and direct usage', t => {
  const { opts } = fixture(t);
  opts.turn_id = 'x'.repeat(MiB);
  const first = api.runTrnaTurn(opts);
  const pendingRetry = api.runTrnaTurn({ ...opts, retrySnapshot: first.retrySnapshot, cooldownMs: 60000 });
  assert.ok(pendingRetry.injectText && pendingRetry.e1.passed[0].is_turn_retry);
  const ack = api.ackInjected(first);
  assert.ok(ack.ok);
  const bytes = fs.statSync(opts.hotIndexPath).size;
  t.diagnostic('hot index bytes ' + bytes);
  assert.ok(bytes < 4096);
  const retry = api.runTrnaTurn({ ...opts, retrySnapshot: first.retrySnapshot, cooldownMs: 60000 });
  assert.equal(retry.e1.rejected[0].reason, 'cooldown_active');
  const rec = ack.hotIndex.usage.c;
  assert.equal(rec.injected_count, 1);
  assert.equal(rec.candidate_count, 1);
  assert.match(rec.last_candidate_turn_ids[0], /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(rec.last_injected_turn_ids, rec.last_candidate_turn_ids);
  const direct = hot.recordCapsuleUsage(first.hotIndex, 'c', 'candidate', opts);
  assert.equal(direct.usage.c.candidate_count, 1);
});

test('M-04 paths and real roots', t => {
  const { dir, file_path, opts } = fixture(t);
  const register = (file_path, allowedRoots) => api.registerArchive(createEmptyManifest(),
    { ...ids, file_path, allowedRoots });
  assert.throws(() => register('../large'));
  assert.doesNotThrow(() => register('folder/cold'));
  const child = path.join(dir, 'child');
  fs.mkdirSync(child);
  assert.throws(() => register(file_path, [child]));
  assert.doesNotThrow(() => register(file_path, [dir]));
  fs.symlinkSync(dir, path.join(child, 'alias'), 'junction');
  assert.throws(() => register(path.join(child, 'alias', 'cold'), [child]));
  assert.equal(resolveArchivePath(opts.manifest, scope, 'a', { allowedRoots: [child] }), null);
  assert.equal(api.runTrnaTurn({ ...opts, allowedRoots: [child] }).injectText, '');
  Object.values(opts.manifest.archives)[0].file_path = '../large';
  assert.equal(resolveArchivePath(opts.manifest, scope, 'a'), null);
});

for (const size of [900, 6000]) test('M-05 no budget heat ' + size, t => {
  const { opts } = fixture(t, 'x'.repeat(size));
  const r = api.runTrnaTurn(opts);
  assert.equal(r.ok, true);
  assert.equal(r.e2.accepted.length, size === 900 ? 1 : 0);
  assert.equal(r.injectText, '');
  assert.equal(r.pendingDelivery, null);
  assert.equal(r.hotIndex.usage.c?.candidate_count ?? 0, 0);
  assert.equal(r.diagnostics.budget_dropped_count, 1);
  assert.equal(api.loadHotIndex(opts.hotIndexPath).hotIndex.usage.c?.injected_count ?? 0, 0);
});

test('M-04 indexing paths enforce roots before reads', t => {
  const { dir, opts } = fixture(t);
  const child = path.join(dir, 'child');
  fs.mkdirSync(child);
  const params = { ...ids, seq_start: 1, seq_end: 1, allowedRoots: [child] };
  assert.equal(api.sealColdSegment(opts.manifest, params).ok, false);
  assert.equal(api.scanNewColdEvents(opts.manifest, { archives: {} }, params).ok, false);
  assert.throws(() => api.commitIndexedCapsules({ ...opts, allowCreate: true, allowedRoots: [child],
    l2Path: path.join(dir, 'l2'), watermarkPath: path.join(dir, 'wm'),
    nextSeqByArchive: { [JSON.stringify([scope, 'a'])]: 1 } }), { code: api.ERROR_CODES.ARCHIVE_NOT_FOUND });
  assert.equal(fs.existsSync(opts.hotIndexPath), false);
});

test('L-01 emoji joiners survive rendering only in context', t => {
  const emoji = '👩‍💻👨‍👩‍👧‍👦👩🏽‍💻❤️‍🔥';
  const { opts } = fixture(t, emoji);
  assert.ok(api.runTrnaTurn(opts).injectText.includes(emoji));
  assert.equal(api.sanitizeReadonlyText('a\u200b\u200c\u200d\u200e\u200f\u202e\u2066\ufeffb'), 'ab');
});

test('5 MiB unpack and 8 MiB byte guard including unterminated lines', t => {
  const { opts, entry, file_path } = fixture(t, 'x'.repeat(5 * MiB));
  const unpack = () => api.unpackDRef(opts.manifest, entry.d_ref, { l2Tombstones: [], timeoutMs: Infinity });
  assert.equal(unpack().events[0].text.length, 5 * MiB);
  fs.writeFileSync(file_path, '界'.repeat(3 * MiB));
  assert.equal(unpack().code, api.ERROR_CODES.COLD_SCAN_LIMIT_EXCEEDED);
  fs.writeFileSync(file_path, '界界\n');
  assert.throws(() => api.readColdEventsFile(file_path, { maxLineBytes: 5 }),
    { code: api.ERROR_CODES.COLD_SCAN_LIMIT_EXCEEDED });
});
