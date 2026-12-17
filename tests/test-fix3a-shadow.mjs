import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as api from '../src/index.mjs';
import { createEmptyManifest } from '../src/archive-manifest.mjs';
import { createEmptyL2Assets } from '../src/hot-index.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix3a-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const empty = { manifest: createEmptyManifest(), l2Assets: createEmptyL2Assets() };

test('B-04 failure record rejects object identifiers without walking them', () => {
  const turn_id = { memo: 'PRIVATE_01' };
  const result = api.runTrnaTurn({ turn_id, scope: turn_id });
  assert.equal(result.degraded, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  let deep = turn_id;
  for (let i = 0; i < 10000; i++) deep = { deep };
  assert.equal(api.runTrnaTurn({ turn_id: deep }).shadow_record.turn_id, null);
});

test('B-04 deep input on success and failure', () => {
  let deep = {};
  for (let i = 0; i < 10000; i++) deep = { deep };
  for (const args of [{}, empty]) {
    const result = api.runTrnaTurn({ ...args, turn_id: deep, scope: deep });
    assert.equal(result.shadow_record.turn_id, null);
  }
});

test('B-04 direct append whitelists fields, codes, types and lengths', () => {
  const file = path.join(dir, 'direct');
  const secret = 'PRIVATE_01';
  api.appendShadowRecord(file, {
    ts: secret, mode: secret, memo: secret, scope: secret, turn_id: secret.repeat(500),
    errors: [{ code: secret, stage: secret, capsule_id: secret }],
    elapsed_ms: Infinity, timed_out: 'true', injected_count: {}, estimated_tokens: -1,
    unpack_errors: [{ code: secret, d_ref_broken: {} }],
    e1_rejected: [{ reason: secret }], matched_capsule_ids: [{ memo: secret }],
  });
  const [rec] = api.readShadowRecords(file);
  assert.doesNotMatch(JSON.stringify(rec), /PRIVATE/);
  assert.equal(rec.errors[0].code, 'unknown_error');
  assert.equal(rec.timed_out, false);
  assert.equal(rec.elapsed_ms + rec.injected_count + rec.estimated_tokens, 0);
});

test('B-04 thrown code getter cannot break degradation', () => {
  const manifest = { get tombstones() { throw { get code() { throw Error('PRIVATE'); } }; } };
  const result = api.runTrnaTurn({ ...empty, manifest });
  assert.equal(result.code, 'unexpected_error');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test('B-12 failed writes visible on both fast and degraded paths', () => {
  const before = api.getShadowHealth().shadow_write_failed;
  for (const args of [empty, {}]) {
    const result = api.runTrnaTurn({ ...args, shadowLogPath: dir });
    assert.equal(result.ok, args === empty);
    assert.equal(result.diagnostics.errors.at(-1).code, 'shadow_write_failed');
    assert.ok(!JSON.stringify(result.diagnostics).includes(dir));
  }
  assert.equal(api.getShadowHealth().shadow_write_failed, before + 2);
});

test('B-13 only authorized IDs survive replay and disk append', () => {
  const cold = path.join(dir, 'events');
  fs.writeFileSync(cold, JSON.stringify({ seq: 1, ts: '2026-12-16T00:00:00Z', role: 'user', text: 'example' }) + '\n');
  const manifest = api.registerArchive(createEmptyManifest(), { stream_id: 's1', archive_id: 'a1', file_path: cold });
  const { d_ref } = api.sealColdSegment(manifest, { stream_id: 's1', archive_id: 'a1', seq_start: 1, seq_end: 1 });
  const paths = { manifest, l2Path: path.join(dir, 'l2'), hotIndexPath: path.join(dir, 'hot'),
    watermarkPath: path.join(dir, 'wm'), shadowLogPath: path.join(dir, 'log') };
  api.commitIndexedCapsules({ ...paths, allowCreate: true, newCapsules: [
    { capsule_id: 'foreign', scope: 's2', keys: ['example'], d_ref },
    { capsule_id: 'local', scope: 's1', keys: ['example'], d_ref },
  ] });
  for (const text of ['', 'example']) {
    const result = api.runTrnaTurn({ ...paths, scope: 's1', text });
    assert.equal(result.ok, true);
    const rec = api.readShadowRecords(paths.shadowLogPath).at(-1);
    assert.deepEqual(rec, result.shadow_record);
    assert.equal(rec.cross_scope_filtered_count, 1);
    assert.doesNotMatch(JSON.stringify(rec), /foreign/);
    if (text) assert.deepEqual(rec.matched_capsule_ids, ['local']);
  }
  const denied = api.buildShadowRecord({ scope: 's1', matched_capsule_ids: ['foreign'],
    e1_rejected: [{ capsule_id: 'foreign', reason: 'scope_mismatch' }] });
  assert.doesNotMatch(JSON.stringify(denied), /foreign/);
});

test('B-14 count each unpack event once per record and capsule', () => {
  const code = 'd_ref_hash_mismatch';
  const unpack_errors = ['a','b'].map(capsule_id => ({ code, capsule_id }));
  const rec = { unpack_errors, errors: unpack_errors.map(e => ({ ...e, stage: 'cold_unpack' })) };
  assert.equal(api.buildDiagnosticsSnapshot([rec, rec]).error_counts[code], 4);
});

test('B-14 malformed arrays ignored', () => {
  assert.deepEqual(api.buildDiagnosticsSnapshot([{ errors: {}, unpack_errors: 3, e1_rejected: true }]).error_counts, {});
});

test('B-14 preserve STM bytes and append only needed separator', () => {
  assert.equal(api.composeWithStmHeader('H  \r\n', 'T'), 'H  \r\n\nT');
  assert.equal(api.composeWithStmHeader('H\n\n\n', 'T'), 'H\n\n\nT');
});

test('B-04 overridden array methods and changing getters cannot bypass projection', () => {
  const file = path.join(dir, 'override');
  const errors = [];
  errors.map = () => [{ memo: 'PRIVATE' }];
  let reads = 0;
  api.appendShadowRecord(file, { errors, get mode() { return reads++ ? 'PRIVATE' : 'active'; } });
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /PRIVATE/);
});
