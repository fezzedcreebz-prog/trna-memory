import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as api from '../src/index.mjs';
import * as hot from '../src/hot-index.mjs';
import { createEmptyManifest } from '../src/archive-manifest.mjs';

const scope = 's1', now_ts = '2026-12-17T12:00:00Z';
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trna-high-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file_path = path.join(dir, 'cold');
  const ids = { stream_id: scope, archive_id: 'a' };
  fs.writeFileSync(file_path, JSON.stringify({ seq: 1, ts: now_ts, role: 'user', text: 'a\u200Bb' }));
  const manifest = api.registerArchive(createEmptyManifest(), { ...ids, file_path });
  const { d_ref } = api.sealColdSegment(manifest, { ...ids, seq_start: 1, seq_end: 1 });
  const entry = { capsule_id: 'c', scope, keys: ['alpha'], d_ref, valid_until: '2026-12-17' };
  const l2Assets = hot.upsertManualCapsule(hot.createEmptyL2Assets(), entry).assets;
  return opts => api.runTrnaTurn({ manifest, l2Assets, now_ts, scope, text: 'alpha',
    mode: 'active', persistUsage: false, ...opts });
}

test('H-01 replay after 102 deliveries preserves newest ledger', t => {
  const run = fixture(t);
  let hotIndex, pendingDelivery;
  for (let i = 0; i < 102; i++) {
    const r = run({ hotIndex, turn_id: String(i) });
    pendingDelivery ??= r.pendingDelivery;
    hotIndex = api.ackInjected(r).hotIndex;
    assert.equal(hotIndex.usage.c.injected_count, i + 1);
  }
  assert.ok(!hotIndex.usage.c.last_injected_turn_ids.includes('0'));
  const replay = api.ackInjected({ pendingDelivery, hotIndex });
  assert.equal(replay.hotIndex.usage.c.injected_count, 102);
  assert.equal(replay.hotIndex, hotIndex);
});

test('H-01 replaying original result does not undo its own acknowledgement', t => {
  const r = fixture(t)({ turn_id: 'repeat' });
  const first = api.ackInjected(r);
  assert.equal(api.ackInjected(r).hotIndex === first.hotIndex, true);
});

test('H-02 format controls in veto, keys and aliases', () => {
  for (const ch of ['\u200B','\u200C','\u200D','\u202E','\uFEFF']) {
    const match = text => api.matchHotEntries([{ scope, capsule_id: 'c', keys: ['alpha'],
      aliases: { alpha: ['beta'] }, exclude: ['work'] }], { scope, text });
    assert.equal(match('alpha w'+ch+'ork').rejected[0]?.reason, 'exclude_matched');
    assert.equal(match('al'+ch+'pha').candidates.length, 1);
    assert.equal(match('be'+ch+'ta').candidates.length, 1);
  }
});

test('H-03 new turn cannot backdate, genuine same-process retry can', t => {
  const run = fixture(t);
  const later = { now_ts: '2026-12-18T00:00:01Z', turn_id: 'NEW' };
  const fake = { turn_id: 'NEW', scope, now_ts };
  assert.equal(run({ ...later, retrySnapshot: fake }).e1.rejected[0]?.reason, 'hard_expired');
  const { retrySnapshot } = run({ turn_id: 'NEW', now_ts: '2026-12-17T23:59:59Z' });
  assert.ok(Object.isFrozen(retrySnapshot) && retrySnapshot);
  assert.ok(run({ ...later, retrySnapshot }).injectText);
  assert.equal(run({ ...later, retrySnapshot: { ...retrySnapshot } }).injectText, '');
  assert.equal(run({ ...later, turn_id: 'OTHER', retrySnapshot }).injectText, '');
});

test('H-03 history alone never permits replay', () => {
  const entry = { scope, capsule_id: 'c', valid_until: '2026-12-17' };
  const opts = { scope, now_ts: '2026-12-18T12:00:00Z', turn_id: 'old',
    retrySnapshot: { scope, turn_id: 'old', now_ts },
    usageMap: { c: { last_candidate_turn_ids: ['old'] } } };
  const gate = () => api.runGateE1([entry, { ...entry, capsule_id: 'other' }], opts);
  assert.deepEqual(gate().rejected.map(c => c.reason), ['hard_expired', 'hard_expired']);
  opts.retrySnapshot.scope = 's2';
  assert.equal(gate().passed.length, 0);
});

test('H-04 cap 1000 OB claims and preserve exact byte budget', t => {
  const run = fixture(t);
  const obItems = Array.from({ length: 1000 }, (_, bucket_id) => ({ scope, bucket_id, summary: '摘要' }));
  const start = performance.now();
  const r = run({ obItems });
  const ms = performance.now() - start;
  t.diagnostic('1000 OB ' + ms.toFixed(2) + ' ms');
  assert.ok(ms < 150);
  assert.ok(r.injectText);
  assert.equal(r.bundle.summary_stats.ob_count, 64);
  assert.equal(r.diagnostics.ob_truncated_count, 936);
  assert.equal(Buffer.byteLength(r.injectText), r.rendered.estimated_tokens);
  assert.ok(r.rendered.estimated_tokens <= 1200);
});

test('H-04 cooperative deadline interrupts merge and render', () => {
  const obItems = Array.from({ length: 20 }, () => ({ scope, summary: 'a' }));
  let n = 0;
  const expired = () => ++n >= 4;
  assert.ok(api.mergeMemoryBundle({ scope, obItems, expired }).timed_out);
  n = 0;
  const bundle = api.mergeMemoryBundle({ scope, obItems });
  assert.ok(api.renderTrnaBlock(bundle, { scope, expired }).timed_out);
});
