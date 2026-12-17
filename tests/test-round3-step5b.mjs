import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as api from '../src/index.mjs';
import { createEmptyManifest } from '../src/archive-manifest.mjs';
import { mergeMemoryBundle } from '../src/renderer.mjs';

const scope = 's1', ids = { stream_id: scope, archive_id: 'a' };
const event = { ts: '2026-12-14T12:00:00Z', role: 'user', text: 'alpha' };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Trna5B-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = name => path.join(dir, name);
  const file_path = file('Cold');
  fs.writeFileSync(file_path, [1,2].map(seq => JSON.stringify({ ...event, seq })).join('\n'));
  const manifest = api.registerArchive(createEmptyManifest(), { ...ids, file_path });
  const { d_ref } = api.sealColdSegment(manifest, { ...ids, seq_start: 1, seq_end: 1 });
  const entry = { capsule_id: 'A', scope, keys: ['alpha'], d_ref };
  const paths = { manifest, l2Path: file('L2'), hotIndexPath: file('Hot'), watermarkPath: file('Wm') };
  return { dir, file, entry, paths };
}


import * as gate from '../src/gate.mjs';
import { validTime, validateUsageRecord } from '../src/contracts.mjs';
import { buildShadowRecord } from '../src/shadow-observer.mjs';

const precise = '2026-12-17T12:00:00.1234567Z';
const impossible = '2026-02-30T12:00:00Z';
test('A06 no caller-supplied retry clock', () => {
  const candidate = { scope, capsule_id: 'A', valid_until: '2026-12-15' };
  const retryTime = () => event.ts;
  const result = gate.runGateE1([candidate], { scope, now_ts: precise, retryTime });
  assert.equal(result.rejected[0].reason, 'hard_expired');
  assert.equal(gate.gatesForTurn, undefined);
  assert.equal(api.gatesForTurn, undefined);
  for (const fake of [undefined, retryTime, {}, Symbol('verified turn')]) {
    assert.throws(() => gate.bindRetryGates(fake, retryTime), TypeError);
  }
});

for (const nextSeqByArchive of [{ 's1::a': 0 }, {}]) {
  test('A07 reject outside roots ' + JSON.stringify(nextSeqByArchive), t => {
    const { dir, file, entry, paths } = fixture(t);
    fs.mkdirSync(file('allowed'));
    const opts = { ...paths, allowCreate: true, newCapsules: [entry], nextSeqByArchive };
    assert.throws(() => api.commitIndexedCapsules({ ...opts, allowedRoots: [file('allowed')] }),
      { code: 'archive_not_found' });
    assert.deepEqual(fs.readdirSync(dir).sort(), ['Cold', 'allowed']);
    assert.ok(api.commitIndexedCapsules({ ...opts, allowedRoots: [dir] }).ok);
  });
}

const hash = 'ab'.repeat(32);
const ref = { ...ids, scope, seq_start: 1, seq_end: 1, content_sha256: hash };
function dropped(patch) {
  return mergeMemoryBundle({ scope, obItems: [{ scope, summary: 'claim',
    linked_d_refs: [{ ...ref, ...patch }] }] }).summary_stats.invalid_ob_dropped_count ?? 0;
}
test('B02 validate every projected OB source', () => {
  assert.equal(dropped({}), 0);
  for (const patch of [{ stream_id: ' ' }, { archive_id: '' }, { seq_start: 2 },
    { seq_start: 0 }, { seq_end: Number.MAX_SAFE_INTEGER + 1 }, { seq_end: 1.5 },
    { content_sha256: hash.toUpperCase() }, { content_sha256: 'g'.repeat(64) },
    { content_sha256: hash.slice(1) }]) assert.equal(dropped(patch), 1, JSON.stringify(patch));
});
test('B02 no implicit conversion in provenance keys', () => {
  let calls = 0;
  const fake = { toString() { calls++; return hash; }, toJSON() { calls++; return hash; } };
  for (const key of ['content_sha256', 'stream_id', 'archive_id']) {
    assert.equal(dropped({ [key]: fake }), 1);
    assert.throws(() => api.canonicalDRefKey({ ...ref, [key]: fake }), TypeError);
  }
  assert.equal(calls, 0);
});

for (const ts of [impossible, precise]) test('B03 shared timestamp ' + ts, () => {
  const valid = ts === precise;
  assert.equal(validTime(ts), valid);
  assert.equal(validateUsageRecord({ last_injected_at: ts }).ok, valid);
  assert.equal(gate.runGateE1([{ scope }], { scope, now_ts: ts }).passed.length, Number(valid));
  const record = buildShadowRecord({ ts, mode: 'shadow' });
  assert.equal(record.ts === ts, valid);
  assert.ok(validTime(record.ts));
});

for (const key of ['__proto__', 'constructor', 'bad', 's::a::b', '["","a"]']) {
  test('B04 structured invalid key ' + key, t => {
    const { dir, paths, entry } = fixture(t);
    assert.throws(() => api.commitIndexedCapsules({ ...paths, allowCreate: true,
      newCapsules: [entry], nextSeqByArchive: { [key]: 0 } }), { code: 'watermark_invalid' });
    assert.deepEqual(fs.readdirSync(dir), ['Cold']);
  });
}
