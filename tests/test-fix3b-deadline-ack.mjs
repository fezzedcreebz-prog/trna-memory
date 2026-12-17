import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as api from '../src/index.mjs';
import * as hot from '../src/hot-index.mjs';
import * as archive from '../src/archive-manifest.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trna-ack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = name => path.join(dir, name);
  const ids = { stream_id: 's1', archive_id: 'a1' };
  const manifest = api.registerArchive(archive.createEmptyManifest(), { ...ids, file_path: file('cold') });
  const now_ts = '2026-12-17T00:00:00Z';
  function write(seqs) {
    const lines = seqs.map(seq => seq === null ? '{bad' : JSON.stringify({
      seq, ts: now_ts, role: 'user', text: 'PRIVATE_01',
    }));
    fs.writeFileSync(file('cold'), lines.join('\n'));
  }
  write([1, 2]);
  const range = { ...ids, seq_start: 1, seq_end: 2 };
  const { d_ref } = api.sealColdSegment(manifest, range);
  const entry = { capsule_id: 'c', scope: 's1', keys: ['alpha'], d_ref };
  const l2Assets = hot.upsertManualCapsule(hot.createEmptyL2Assets(), entry).assets;
  const index = hot.rebuildHotIndexFromL2(l2Assets, manifest);
  const paths = { manifest, hotIndexPath: file('hot'), l2Path: file('l2'), watermarkPath: file('wm') };
  const run = options => api.runTrnaTurn({
    ...paths, now_ts, mode: 'active', text: 'alpha', turn_id: 'A', ...options,
  });
  hot.saveL2AssetsAtomic(paths.l2Path, l2Assets);
  return { file, paths, run, usage: () => hot.loadHotIndex(paths.hotIndexPath).hotIndex.usage.c };
}

function expired(r) {
  assert.equal(r.timed_out, true);
  assert.equal(r.ok, false);
  assert.equal(r.injectText, '');
  assert.equal(r.pendingDelivery, null);
  assert.ok(r.diagnostics.errors.some(e => e.code === 'timeout_exceeded'));
}

function slow(t, method) {
  const original = fs[method];
  t.mock.method(fs, method, (...args) => {
    const value = original(...args);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 215);
    return value;
  });
}

test('B-05 slow candidate rename + oversized timeout must suppress delivery', t => {
  const { run, usage, file } = fixture(t);
  slow(t, 'renameSync');
  const r = run({ budgets: { turnTimeoutMs: 5000 }, shadowLogPath: file('log') });
  expired(r);
  assert.ok(r.diagnostics.elapsed_ms >= 200);
  assert.equal(usage().injected_count, 0);
  assert.equal(fs.existsSync(file('log')), false);
});

test('B-05 slow final append suppresses an otherwise valid render', t => {
  const { run, file, usage } = fixture(t);
  slow(t, 'appendFileSync');
  expired(run({ shadowLogPath: file('log') }));
  assert.deepEqual(usage().last_injected_turn_ids, []);
});

test('B-05 no candidates and failure paths also check after append', t => {
  const { run, file } = fixture(t);
  slow(t, 'appendFileSync');
  expired(run({ text: 'none', shadowLogPath: file('log') }));
  expired(run({ l2Path: file('missing'), shadowLogPath: file('errors') }));
});

test('B-05 invalid budgets default to 200, positive short limits survive', t => {
  const { run } = fixture(t);
  for (const turnTimeoutMs of [-5, 0, Infinity, NaN]) {
    assert.ok(run({ budgets: { turnTimeoutMs } }).injectText);
  }
  expired(run({ budgets: { turnTimeoutMs: 0.00001 } }));
  expired(run({ timeoutMs: 0.00001 }));
});

function untouched(u) {
  assert.equal(u.injected_count, 0);
  assert.equal(u.last_injected_at, null);
  assert.deepEqual(u.last_injected_turn_ids, []);
}

test('B-08 discard leaves both ledgers and shadow injection count untouched', t => {
  const { run, usage } = fixture(t);
  const r = run();
  assert.ok(r.injectText);
  untouched(r.hotIndex.usage.c);
  untouched(usage());
  assert.equal(r.shadow_record.injected_count, 0);
  assert.deepEqual(r.pendingDelivery, { turn_id: 'A', scope: 's1', capsule_ids: ['c'], now_ts: '2026-12-17T00:00:00Z' });
});

test('B-08 ack merges fresh disk state, repeated and retried receipts count once', t => {
  const { run, usage } = fixture(t);
  const a = run();
  const retry = run();
  const b = run({ turn_id: 'B', now_ts: '2026-12-17T00:01:00Z' });
  for (const r of [b, a, a, retry]) {
    assert.ok(api.composeWithStmHeader('stm', r.injectText).includes('PRIVATE_01'));
    assert.equal(api.ackInjected({ pendingDelivery: r.pendingDelivery }).ok, true);
  }
  assert.equal(usage().candidate_count, 2);
  assert.equal(usage().injected_count, 2);
  assert.deepEqual(usage().last_injected_turn_ids, ['B', 'A']);
  assert.equal(usage().last_injected_at, b.pendingDelivery.now_ts);
});

test('B-08 memory-only ack, no forged or empty receipts', t => {
  const { run, paths } = fixture(t);
  const r = run({ hotIndexPath: null });
  untouched(r.hotIndex.usage.c);
  for (const pendingDelivery of [null, { ...r.pendingDelivery, scope: 'other' }]) {
    assert.equal(api.ackInjected({ pendingDelivery }).ok, false);
  }
  const first = api.ackInjected(r);
  assert.equal(first.hotIndex.usage.c.injected_count, 1);
  assert.equal(api.ackInjected({ pendingDelivery: r.pendingDelivery, hotIndex: first.hotIndex }).hotIndex.usage.c.injected_count, 1);
  assert.equal(fs.existsSync(paths.hotIndexPath), false);
});

test('B-08 off, shadow, no matches, and load errors have no receipt', t => {
  const { run } = fixture(t);
  for (const opts of [{ mode: 'shadow' }, { mode: 'off' }, { text: '' }, { l2Path: null }]) {
    assert.equal(run(opts).pendingDelivery, null);
  }
});

test('B-08 duplicate ack does not rewrite and a failed commit remains retryable', t => {
  const { run, usage } = fixture(t);
  const r = run();
  const original = fs.renameSync;
  const rename = t.mock.method(fs, 'renameSync', original);
  rename.mock.mockImplementationOnce(() => { throw new Error('disk busy'); });
  assert.equal(api.ackInjected(r).ok, false);
  untouched(usage());
  assert.equal(api.ackInjected(r).ok, true);
  assert.equal(api.ackInjected(r).ok, true);
  assert.equal(rename.mock.callCount(), 2);
  assert.equal(usage().injected_count, 1);
});

test('B-05 deferred shadow writes once and records expired turns', t => {
  const { run, file } = fixture(t);
  for (const timeoutMs of [200, 0.00001]) {
    const shadowLogPath = file(String(timeoutMs));
    const r = run({ deferShadowLog: true, shadowLogPath, timeoutMs });
    assert.equal(fs.existsSync(shadowLogPath), false);
    r.flushShadowLog();
    r.flushShadowLog();
    const logs = api.readShadowRecords(shadowLogPath);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].timed_out, r.timed_out);
  }
});

test('B-05 empty E1 expires before any log write even at exactly 200ms', t => {
  const { run, file } = fixture(t);
  let clock = performance.now();
  t.mock.method(performance, 'now', () => clock);
  const shadowLogPath = file('empty');
  const r = run({ text: '', shadowLogPath, timeoutMs: 5000,
    budgets: { get turnTimeoutMs() { clock += 200; return 5000; } } });
  expired(r);
  assert.equal(fs.existsSync(shadowLogPath), false);
});

test('B-08 changed L2 between render and ack fails closed', t => {
  const { run, paths, usage } = fixture(t);
  const r = run();
  const { assets } = hot.loadL2Assets(paths.l2Path);
  assets.capsules.c.scope = 'other';
  hot.saveL2AssetsAtomic(paths.l2Path, assets);
  assert.equal(api.ackInjected(r).code, 'stale_snapshot');
  untouched(usage());
});
