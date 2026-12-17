import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import * as api from '../src/index.mjs';
import { createEmptyL2Assets } from '../src/hot-index.mjs';
import { createEmptyManifest } from '../src/archive-manifest.mjs';

const scope = 's1', turn_id = 'T', now_ts = '2026-12-17T23:59:59Z';
const midnight = '2026-12-18T00:00:01Z';
function fixture(t, relative = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trna-4a-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file_path = path.join(dir, 'cold');
  const ids = { stream_id: scope, archive_id: 'a' };
  const ts = '2026-12-17T12:00:00Z';
  fs.writeFileSync(file_path, [1,2].map(seq => JSON.stringify({ seq, ts, role: 'user', text: '今天'+seq })).join('\n'));
  const manifest = api.registerArchive(createEmptyManifest(), { ...ids, file_path });
  let l2Assets = createEmptyL2Assets();
  for (const [seq, capsule_id, key] of [[1,'A','alpha'],[2,'B','beta']]) {
    const { d_ref } = api.sealColdSegment(manifest, { ...ids, seq_start: seq, seq_end: seq });
    l2Assets = api.upsertManualCapsule(l2Assets, { capsule_id, scope, keys: [key], d_ref,
      ...(relative ? { temporal_scope: 'short_term' } : { valid_until: '2026-12-17' }) }).assets;
  }
  return opts => api.runTrnaTurn({ manifest, l2Assets, scope, now_ts, turn_id, mode:'active', text:'alpha', ...opts });
}

test('H1 A-12 genuine retry crosses midnight by two seconds', t => {
  const run = fixture(t), first = run();
  assert.ok(first.injectText);
  const r = run({ now_ts: midnight, retrySnapshot: first.retrySnapshot, hotIndex: first.hotIndex });
  assert.ok(r.injectText && r.e1.passed[0].is_turn_retry);
});

for (const [text, time] of [['alpha ', midnight], ['beta', midnight], ['beta','2027-01-01T00:00:00Z'],
  ['alpha','2026-12-18T00:05:00Z'], ['alpha','2026-12-19T00:00:00Z']]) {
  test('H1 reject changed text or expired retry '+JSON.stringify([text,time]), t => {
    const run = fixture(t), { retrySnapshot } = run();
    assert.equal(run({ text, now_ts: time, retrySnapshot }).e1.rejected[0]?.reason, 'hard_expired');
  });
}

for (const relative of [false,true]) test('H1 budget exclusion, relative='+relative, t => {
  const run = fixture(t, relative), text = 'alpha beta';
  const first = run({ text, budgets: { e2MaxInjectedSegments: 1 } });
  assert.equal(first.pendingDelivery.capsule_ids.length, 1);
  const retry = run({ text, now_ts: midnight, retrySnapshot: first.retrySnapshot,
    hotIndex: first.hotIndex, budgets: { staleRelativeDays: 0 } });
  assert.deepEqual(retry.pendingDelivery.capsule_ids, first.pendingDelivery.capsule_ids);
  assert.equal(relative ? retry.e2.rejected[0].reason : retry.e1.rejected[0].reason,
    relative ? 'stale_relative_time' : 'hard_expired');
  assert.deepEqual(first.retrySnapshot.allowed_capsule_ids, first.pendingDelivery.capsule_ids);
  assert.ok(Object.isFrozen(first.retrySnapshot.allowed_capsule_ids));
});

test('H2 cloned and scopeless snapshots cannot use history', t => {
  const run = fixture(t), first = run();
  for (const retrySnapshot of [{ turn_id, now_ts }, { ...first.retrySnapshot }, { turn_id, now_ts, scope:'other' }]) {
    assert.equal(run({ retrySnapshot, now_ts: midnight, hotIndex:first.hotIndex }).e1.rejected[0]?.reason,'hard_expired');
  }
});

for (const ack of [true,false]) test('M6 invalidate on '+(ack?'ack':'eviction'), t => {
  const run = fixture(t), first = run(), { retrySnapshot } = first;
  let hotIndex = ack ? api.ackInjected(first).hotIndex : first.hotIndex;
  const check = () => {
    const r = run({ retrySnapshot, hotIndex, now_ts: midnight });
    assert.equal(r.pendingDelivery, null);
    assert.deepEqual(r.hotIndex.usage, hotIndex.usage);
  };
  if (ack) check();
  for (let i=0; i<100; i++) hotIndex = api.ackInjected(run({ turn_id:String(i), hotIndex })).hotIndex;
  check();
  assert.equal(hotIndex.usage.A.injected_count, ack ? 101 : 100);
});

test('M1 digest literal is distinct across ledger, shadow, cooldown and receipt', t => {
  const run = fixture(t), long = 'x'.repeat(300);
  const literal = 'sha256:'+createHash('sha256').update(long).digest('hex');
  const first = run({ turn_id:long }), hotIndex = api.ackInjected(first).hotIndex;
  const opts = { turn_id: literal, hotIndex };
  assert.equal(run({ ...opts, cooldownMs:60000 }).e1.rejected[0]?.reason,'cooldown_active');
  const other = run(opts);
  assert.notEqual(other.pendingDelivery.turn_id, first.pendingDelivery.turn_id);
  assert.notEqual(other.shadow_record.turn_id, first.shadow_record.turn_id);
  assert.equal(api.ackInjected(other).hotIndex.usage.A.injected_count,2);
});

test('M7 atomic whole batch acknowledgement', t => {
  const first = fixture(t)({ text:'alpha beta' }), before = structuredClone(first.hotIndex.usage);
  assert.equal(first.pendingDelivery.capsule_ids.length,2);
  for (const capsule_ids of [['A'],['A','C'],['A','A'],[]]) {
    assert.equal(api.ackInjected({ ...first, capsule_ids }).code,'partial_ack_not_supported');
    assert.deepEqual(structuredClone(first.hotIndex.usage),before);
  }
  const result = api.ackInjected({ ...first, capsule_ids:['B','A'] });
  for (const id of ['A','B']) assert.equal(result.hotIndex.usage[id].injected_count,1);
});

test('H3 ignore hidden characters in words and phrases', () => {
  for (const text of ['w\uFE0Fork','foo\u034F bar','foo\uFE0F bar','w\u180Bork','w\uFE0Eork']) {
    const r = api.matchHotEntries([{ scope,capsule_id:'A',keys:['alpha'],exclude:['work','foo bar'] }],
      { scope,text:'alpha '+text });
    assert.equal(r.rejected[0]?.reason,'exclude_matched');
  }
});
test('H3 preserve emoji sequences and neutralize disguised delimiters', () => {
  assert.equal(api.sanitizeReadonlyText('<\uFE0F!--a\u034Fb\uFE0F-->👩‍💻👨‍👩‍👧‍👦❤️'), '&lt;!--ab--&gt;👩‍💻👨‍👩‍👧‍👦❤️');
});

test('H1 final renderer trim cannot be replayed with a larger budget', t => {
  const run = fixture(t), text = 'alpha beta';
  const limit = run({ text }).rendered.estimated_tokens - 1;
  const first = run({ text, turn_id:'budget', budgets:{ e2MaxTokens:limit } });
  assert.equal(first.e2.accepted.length,2);
  assert.equal(first.pendingDelivery.capsule_ids.length,1);
  const r = run({ text, turn_id:'budget', retrySnapshot:first.retrySnapshot, now_ts:midnight, hotIndex:first.hotIndex });
  assert.deepEqual(r.pendingDelivery.capsule_ids, first.pendingDelivery.capsule_ids);
});

test('H3 reject arbitrary pictograph pairs and stray VS16', () => {
  assert.equal(api.sanitizeReadonlyText('🍕‍🍕1️a️1️⃣'), '🍕🍕1a1️⃣');
});

test('M6 reusing the ID after eviction cannot revive its original receipt', t => {
  const run = fixture(t), first = run();
  let hotIndex = first.hotIndex;
  for (let i=0; i<100; i++) hotIndex = run({ hotIndex, turn_id:String(i) }).hotIndex;
  hotIndex = run({ hotIndex }).hotIndex;
  const r = run({ hotIndex, retrySnapshot:first.retrySnapshot, now_ts:midnight });
  assert.equal(r.injectText,'');
});

test('H2 genuine snapshot still requires explicit matching scope', t => {
  const run = fixture(t), { retrySnapshot } = run();
  assert.equal(run({ scope:undefined, now_ts:midnight, retrySnapshot }).injectText,'');
});

test('H1 retry cannot refresh the original TTL or outlive a sibling ack', t => {
  const run = fixture(t), first = run();
  const retry = run({ retrySnapshot:first.retrySnapshot, now_ts:midnight });
  assert.equal(run({ retrySnapshot:retry.retrySnapshot, now_ts:'2026-12-18T00:05:00Z' }).injectText,'');
  assert.ok(api.ackInjected(retry).ok);
  assert.equal(run({ retrySnapshot:first.retrySnapshot, now_ts:midnight }).injectText,'');
});
