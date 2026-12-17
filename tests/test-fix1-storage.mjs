import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as api from '../src/index.mjs';
import * as hot from '../src/hot-index.mjs';
import * as archive from '../src/archive-manifest.mjs';
import { validateHotEntry, validateUsageRecord } from '../src/contracts.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trna-storage-'));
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
  return { file, manifest, write, range, entry, d_ref, l2Assets, index, paths, run };
}

test('B-01 missing L2 or tombstones never authorizes old L3', t => {
  const { paths, index, run, l2Assets, manifest } = fixture(t);
  hot.saveHotIndexAtomic(paths.hotIndexPath, index);
  assert.equal(run().code, 'tombstone_state_unknown');
  assert.equal(hot.loadL2Assets(paths.l2Path, { allowCreate: true }).existed, false);
  delete l2Assets.tombstones;
  fs.writeFileSync(paths.l2Path, JSON.stringify(l2Assets));
  assert.equal(run().code, 'tombstone_state_unknown');
  assert.throws(() => hot.rebuildHotIndexFromL2(l2Assets, manifest), { code: 'tombstone_state_unknown' });
});

test('B-02 no source can mask a tombstone or authorize manifest-only reads', t => {
  const { manifest, range, d_ref, l2Assets } = fixture(t);
  const dead = hot.addL2Tombstone(l2Assets, range);
  for (const options of [
    { l2Assets: dead, l2Tombstones: [] },
    { l2Assets: dead, tombstoneState: { ok: true, tombstones: [] } },
    { l2Assets: {}, l2Tombstones: [] },
    { allowManifestOnlyTombstones: true },
  ]) assert.equal(api.unpackDRef(manifest, d_ref, options).ok, false);
});

test('B-03 stale or forged L3 cannot authorize another scope', t => {
  const { paths, index, l2Assets, run } = fixture(t);
  hot.saveHotIndexAtomic(paths.hotIndexPath, index);
  l2Assets.capsules.c.scope = 's2';
  hot.saveL2AssetsAtomic(paths.l2Path, l2Assets);
  assert.equal(run().injectText, '');
  assert.match(index.l2_digest, /^[a-f0-9]{64}$/);
  const forged = hot.rebuildHotIndexFromL2(l2Assets, paths.manifest);
  forged.entries[0].scope = 's1';
  assert.equal(run({ hotIndex: forged }).injectText, '');
  assert.ok(run({ scope: 's2' }).injectText.includes('PRIVATE_01'));
});

test('B-06 reject extra fields and invalid times before persistence', t => {
  const { paths, index, l2Assets, manifest, range, entry, d_ref, file } = fixture(t);
  assert.throws(() => hot.saveHotIndexAtomic(paths.hotIndexPath, { ...index, memo: 'raw' }));
  assert.throws(() => hot.saveL2AssetsAtomic(paths.l2Path, { ...l2Assets, memo: 'raw' }));
  assert.throws(() => hot.saveL2AssetsAtomic(paths.l2Path, {
    ...l2Assets, ob_evidence_map: { b: [{ d_ref, memo: 'raw' }] },
  }));
  assert.throws(() => api.saveManifestAtomic(file('manifest'), {
    ...manifest, tombstones: [{ ...range, memo: 'raw' }],
  }));
  assert.equal(validateHotEntry({ ...entry, aliases: { other: ['x'] } }).ok, false);
  assert.equal(validateUsageRecord({ last_injected_at: '2026-02-30T00:00:00Z' }).ok, false);
});

test('B-07 require physical continuity for sealing and reading', t => {
  const { write, range, manifest, d_ref, l2Assets } = fixture(t);
  for (const seqs of [[1, 3, 2], [1, null, 2]]) {
    write(seqs);
    assert.equal(api.sealColdSegment(manifest, range).ok, false);
    assert.equal(api.unpackDRef(manifest, d_ref, { l2Assets }).ok, false);
  }
});

test('B-09 stale snapshots cannot replace newer usage', t => {
  const { paths, l2Assets, index, run } = fixture(t);
  hot.saveL2AssetsAtomic(paths.l2Path, l2Assets);
  for (const turn_id of ['A', 'B', 'B']) {
    const result = run({ turn_id, hotIndex: index });
    assert.equal(result.ok, true);
    assert.ok(api.composeWithStmHeader('', result.injectText));
    assert.equal(api.ackInjected(result).ok, true);
  }
  const read = () => hot.loadHotIndex(paths.hotIndexPath).hotIndex.usage.c;
  assert.deepEqual(read().last_injected_turn_ids, ['A', 'B']);
  assert.equal(read().candidate_count, 2);
  assert.throws(() => hot.saveHotIndexAtomic(paths.hotIndexPath, index));
  assert.equal(read().injected_count, 2);
});

test('B-10 tuple keys and migration are collision safe', t => {
  const { manifest, paths, file } = fixture(t);
  let m = manifest;
  const pairs = [['a::b', 'c'], ['a', 'b::c']];
  for (const [stream_id, archive_id] of pairs) {
    m = api.registerArchive(m, { stream_id, archive_id, file_path: file('cold') });
  }
  assert.equal(Object.keys(m.archives).length, 3);
  const keys = pairs.map(pair => JSON.stringify(pair));
  const nextSeqByArchive = { [keys[0]]: 1, [keys[1]]: 2, 's1::a1': 1 };
  const { d_ref } = api.sealColdSegment(m, {
    stream_id: pairs[1][0], archive_id: pairs[1][1], seq_start: 1, seq_end: 2,
  });
  const newCapsules = [{ capsule_id: 'tuple', scope: 'a', keys: ['alpha'], d_ref }];
  const { watermark } = api.commitIndexedCapsules({ ...paths, manifest: m, newCapsules, nextSeqByArchive, allowCreate: true });
  assert.equal(watermark.archives[keys[0]].last_processed_seq, 1);
  assert.equal(watermark.archives[keys[1]].last_processed_seq, 2);
  assert.equal(watermark.archives['["s1","a1"]'].last_processed_seq, 1);
  assert.throws(() => api.commitIndexedCapsules({ ...paths, manifest: m, nextSeqByArchive: { 'a::b::c': 2 } }));
});

test('B-11 invalid watermarks or unregistered archives leave no state', t => {
  const { paths, entry, file } = fixture(t);
  for (const nextSeqByArchive of [{ 's1::a1': -1 }, { 's1::unknown': 2 }]) {
    assert.throws(() => api.commitIndexedCapsules({
      ...paths, newCapsules: [entry], nextSeqByArchive, allowCreate: true,
    }));
    assert.deepEqual(fs.readdirSync(file('.')), ['cold']);
  }
});

// The caller may cache both assets. An explicit path always wins, even
// during a read-only replay with no usage commit.
test('B-01/B-03 disk L2 outranks stale in-memory assets', t => {
  const { paths, index, l2Assets, run, range } = fixture(t);
  const replay = () => run({ l2Assets, hotIndex: index, persistUsage: false });
  assert.equal(replay().code, 'tombstone_state_unknown');
  hot.saveL2AssetsAtomic(paths.l2Path, hot.addL2Tombstone(l2Assets, range));
  assert.equal(replay().injectText, '');
  assert.throws(() => hot.saveL2AssetsAtomic(paths.l2Path, l2Assets));
});

test('B-09 protect live owners and recover an abandoned lock', t => {
  const { paths, l2Assets, run } = fixture(t);
  hot.saveL2AssetsAtomic(paths.l2Path, l2Assets);
  const lock = paths.hotIndexPath + '.lock';
  const old = new Date(Date.now() - 120000);
  fs.writeFileSync(lock, String(process.pid));
  fs.utimesSync(lock, old, old);
  assert.equal(run().code, 'storage_busy');
  assert.equal(fs.existsSync(paths.hotIndexPath), false);
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(child.status, 0);
  fs.writeFileSync(lock, String(child.pid));
  fs.utimesSync(lock, old, old);
  assert.equal(run().ok, true);
  assert.equal(fs.existsSync(lock), false);
});

test('B-10 legacy manifests and watermarks migrate without alias overwrite', t => {
  const { file, manifest } = fixture(t);
  const tuple = JSON.stringify(['s1', 'a1']);
  const rec = manifest.archives[tuple];
  const legacy = { ...manifest, archives: { 's1::a1': rec } };
  fs.writeFileSync(file('manifest'), JSON.stringify(legacy));
  assert.deepEqual(api.loadManifest(file('manifest')).manifest, manifest);
  legacy.archives[tuple] = rec;
  assert.throws(() => api.saveManifestAtomic(file('manifest'), legacy));
  const wm = { schema_version: 1, archives: { 's1::a1': { last_processed_seq: 1 } } };
  fs.writeFileSync(file('wm'), JSON.stringify(wm));
  const migrated = api.loadWatermark(file('wm')).watermark;
  assert.deepEqual(Object.keys(migrated.archives), [tuple]);
  api.saveWatermarkAtomic(file('wm'), migrated);
  assert.deepEqual(JSON.parse(fs.readFileSync(file('wm'), 'utf8')), migrated);
});

test('B-11 bad pointers, aliased paths and invalid cursors do not start writes', t => {
  const { entry, paths, file } = fixture(t);
  const wrong = { ...entry, d_ref: { ...entry.d_ref, stream_id: 'unknown' } };
  for (const bad of [
    { newCapsules: [wrong] }, { hotIndexPath: paths.l2Path },
    { nextSeqByArchive: { 's1::a1': 1, '["s1","a1"]': 2 } },
    { nextSeqByArchive: { 's1::a1': 999 } },
  ]) {
    assert.throws(() => api.commitIndexedCapsules({ ...paths, allowCreate: true, ...bad }));
    assert.deepEqual(fs.readdirSync(file('.')), ['cold']);
  }
});

test('B-12 lockIdentity stays canonical through aliased ancestor before nested parent exists', t => {
  const { entry, manifest, file } = fixture(t);
  const realRoot = file('real-root');
  const aliasRoot = file('alias-root');
  fs.mkdirSync(realRoot, { recursive: true });
  fs.symlinkSync(realRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');

  const nested = path.join(aliasRoot, 'uncreated-parent', 'sub');
  const l2Path = path.join(nested, 'l2.json');
  const hotIndexPath = path.join(nested, 'hot.json');
  const watermarkPath = path.join(nested, 'wm.json');

  const before = hot.lockIdentity(l2Path);
  const realExpected = hot.lockIdentity(path.join(realRoot, 'uncreated-parent', 'sub', 'l2.json'));
  assert.equal(before, realExpected);

  const res = api.commitIndexedCapsules({
    allowCreate: true,
    manifest,
    l2Path,
    hotIndexPath,
    watermarkPath,
    newCapsules: [entry],
    nextSeqByArchive: { 's1::a1': 1 },
  });
  assert.equal(res.ok, true);
  assert.equal(hot.lockIdentity(l2Path), before);
});
