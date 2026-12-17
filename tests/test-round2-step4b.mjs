import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as api from '../src/index.mjs';
import * as hot from '../src/hot-index.mjs';
import { createEmptyManifest, resolveArchivePath } from '../src/archive-manifest.mjs';
import { mergeMemoryBundle, renderTrnaBlock } from '../src/renderer.mjs';
import { readColdEventsFile } from '../src/cold-unpack.mjs';

const scope = 's1', ids = { stream_id: scope, archive_id: 'a' };
const event = { ts: '2026-12-14T12:00:00Z', role: 'user', text: 'alpha' };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Trna4B-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = name => path.join(dir, name);
  const file_path = file('Cold');
  fs.writeFileSync(file_path, [1,2].map(seq => JSON.stringify({ ...event, seq })).join('\n'));
  const manifest = api.registerArchive(createEmptyManifest(), { ...ids, file_path });
  const { d_ref } = api.sealColdSegment(manifest, { ...ids, seq_start: 1, seq_end: 1 });
  const entry = { capsule_id: 'A', scope, keys: ['alpha'], d_ref };
  const paths = { manifest, l2Path: file('L2'), hotIndexPath: file('Hot'), watermarkPath: file('Wm') };
  const commit = (next, newCapsules = []) => api.commitIndexedCapsules({ ...paths, allowCreate: true,
    newCapsules, nextSeqByArchive: { 's1::a': next } });
  const item = { entry, unpacked: { all_events: [{ ...event }] } };
  return { dir, file, file_path, manifest, entry, paths, commit, item };
}

for (const n of [65, 1000]) test('M2 prioritize last linked claim among '+n, t => {
  const { item, entry } = fixture(t);
  const obItems = Array.from({ length: n-1 }, (_, i) => ({ scope, bucket_id: String(i), summary: 'other' }));
  const core = { scope, bucket_id: 'core', summary: 'core', linked_d_refs: [{ ...entry.d_ref, scope }] };
  obItems.push(core, { ...core, scope: 'other' });
  const start = performance.now();
  const b = mergeMemoryBundle({ scope, trnaItems: [item], obItems });
  const ms = performance.now() - start;
  t.diagnostic(n+' OB '+ms.toFixed(3)+' ms');
  assert.ok(ms < 100);
  assert.equal(b.summary_stats.merged_same_origin_count, 1);
  assert.equal(b.summary_stats.ob_truncated_count, n-64);
  assert.equal(b.groups[0].ob_claims[0].summary, 'core');
  assert.equal(b.groups.at(-1).ob_claims[0].bucket_id, '62');
});

const child = spawnSync(process.execPath, ['-e','process.exit(0)']);
assert.equal(child.status, 0);
const dead = String(child.pid);
function stale(file, body) {
  fs.writeFileSync(file, body);
  const old = new Date(Date.now()-120000);
  fs.utimesSync(file, old, old);
}
for (const body of [dead, '', '{bad']) test('M3 recover stale lock '+JSON.stringify(body), t => {
  const file = fixture(t).paths.hotIndexPath, lock = file+'.lock';
  stale(lock, body);
  if (body === dead) stale(lock+'.recover', '');
  hot.withStorageLocks([file], () => {
    const owner = JSON.parse(fs.readFileSync(lock,'utf8'));
    assert.equal(owner.pid, process.pid);
    assert.ok(owner.nonce && owner.timestamp);
  });
  assert.ok(!fs.existsSync(lock) && !fs.existsSync(lock+'.recover'));
});
test('M3 live owner, fresh dead owner and active guard block takeover', t => {
  const file = fixture(t).paths.hotIndexPath, lock = file+'.lock';
  const blocked = () => assert.throws(() => hot.withStorageLocks([file], () => assert.fail()), { code:'storage_busy' });
  fs.writeFileSync(lock, dead);
  blocked();
  stale(lock, JSON.stringify({ pid:process.pid, timestamp:1, nonce:'live' }));
  blocked();
  stale(lock, dead);
  stale(lock+'.recover', String(process.pid));
  blocked();
});
test('M3 standalone guard must respect lease and recover after expiry', t => {
  const file = fixture(t).paths.hotIndexPath, guard = file+'.lock.recover';
  const body = JSON.stringify({ pid:child.pid, timestamp:Date.now()-120000, nonce:'old' });
  fs.writeFileSync(guard, body);
  assert.throws(() => hot.withStorageLocks([file], () => {}), { code:'storage_busy' });
  stale(guard, body);
  hot.withStorageLocks([file], () => {});
  assert.equal(fs.existsSync(guard), false);
});
test('M4 Windows aliases share lock and writer token', { skip:process.platform !== 'win32' }, t => {
  const file = fixture(t).paths.hotIndexPath, alias = file.toLowerCase();
  hot.withStorageLocks([file, alias], () => {});
  hot.withStorageLocks([alias], token => hot.saveHotIndexAtomic(file, hot.createEmptyHotIndex(), token));
  assert.ok(hot.loadHotIndex(file).existed);
});

for (const persistUsage of [true,false]) test('M5 date-only ack and reload persist='+persistUsage, t => {
  const { paths, file, entry } = fixture(t);
  hot.saveL2AssetsAtomic(paths.l2Path, hot.upsertManualCapsule(hot.createEmptyL2Assets(), entry).assets);
  const r = api.runTrnaTurn({ ...paths, scope, mode:'active', now_ts:'2026-12-14', text:'alpha',
    turn_id:'T', persistUsage, shadowLogPath:file('log') });
  assert.ok(r.injectText);
  const ack = api.ackInjected(r);
  assert.ok(ack.ok, ack.code);
  if (!persistUsage) hot.saveHotIndexAtomic(paths.hotIndexPath, ack.hotIndex);
  const iso = '2026-12-14T23:59:59.999Z';
  assert.equal(hot.loadHotIndex(paths.hotIndexPath).hotIndex.usage.A.last_injected_at, iso);
  assert.equal(r.pendingDelivery.now_ts, iso);
  assert.equal(r.retrySnapshot.now_ts, iso);
  assert.equal(JSON.parse(fs.readFileSync(file('log'),'utf8')).ts, iso);
});
test('L1 empty jump must not write', t => {
  const { commit, paths } = fixture(t);
  assert.throws(() => commit(2), { code:'watermark_invalid' });
  assert.ok(!fs.existsSync(paths.watermarkPath));
});
test('L1 partial batch cannot skip first event', t => {
  const { manifest, entry, commit } = fixture(t);
  const { d_ref } = api.sealColdSegment(manifest, { ...ids, seq_start:2, seq_end:2 });
  assert.throws(() => commit(2, [{ ...entry, d_ref }]), { code:'watermark_invalid' });
});
test('L1 rollback rejected', t => {
  const { commit } = fixture(t);
  assert.ok(commit(1).ok);
  assert.throws(() => commit(0), { code:'watermark_invalid' });
});
test('L2 getter failure writes only safe metadata', t => {
  const shadowLogPath = fixture(t).file('log');
  const r = api.runTrnaTurn({ shadowLogPath, text:'PRIVATE', get retrySnapshot() { throw Error('SECRET'); } });
  assert.equal(r.code, 'unexpected_error');
  const log = fs.readFileSync(shadowLogPath,'utf8');
  assert.doesNotMatch(log,/SECRET|PRIVATE/);
  assert.deepEqual(JSON.parse(log).errors, [{ code:'unexpected_error', stage:'pipeline_catch', capsule_id:null }]);
});
test('L2 reject nested retry accessor without exposing exception', t => {
  const shadowLogPath = fixture(t).file('log');
  const r = api.runTrnaTurn({ shadowLogPath, retrySnapshot: { get turn_id() { throw Error('SECRET'); } } });
  assert.equal(r.code, 'unexpected_error');
  assert.equal(JSON.parse(fs.readFileSync(shadowLogPath,'utf8')).errors[0].stage, 'pipeline_catch');
});
test('L2 log path captured before mode getter', t => {
  const shadowLogPath = fixture(t).file('log');
  api.runTrnaTurn({ shadowLogPath, get mode() { throw Error('SECRET'); } });
  assert.equal(JSON.parse(fs.readFileSync(shadowLogPath,'utf8')).errors[0].code, 'unexpected_error');
});
test('L3 skip missing allowed root', t => {
  const { file, dir, manifest, file_path } = fixture(t);
  assert.equal(resolveArchivePath(manifest, scope, 'a', { allowedRoots:[file('missing'), dir] }), fs.realpathSync(file_path));
});
test('L4 injected text survives UTF-8 transport', t => {
  const { item } = fixture(t);
  item.unpacked.all_events[0].text = '\ud800x\udc00\ud83d\ude00';
  const { injectText } = renderTrnaBlock(mergeMemoryBundle({ scope, trnaItems:[item] }), { scope });
  assert.ok(injectText.includes('\ud83d\ude00'));
  assert.equal(Buffer.from(injectText).toString(), injectText);
});
for (const sep of ['\n','\r\n']) test('L5 8 MiB body '+JSON.stringify(sep), t => {
  const file = fixture(t).file_path;
  const row = JSON.stringify(event).padEnd(8*1024*1024);
  fs.writeFileSync(file, row+sep);
  assert.equal(readColdEventsFile(file).events.length, 1);
  fs.writeFileSync(file, row+' '+sep);
  assert.throws(() => readColdEventsFile(file), { code:'cold_scan_limit_exceeded' });
});
