import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as api from '../src/index.mjs';
import * as hot from '../src/hot-index.mjs';
import { createEmptyManifest } from '../src/archive-manifest.mjs';
import { mergeMemoryBundle } from '../src/renderer.mjs';

const scope = 's1', ids = { stream_id: scope, archive_id: 'a' };
const event = { ts: '2026-12-14T12:00:00Z', role: 'user', text: 'alpha' };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Trna5A-'));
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
  return { dir, file, file_path, manifest, entry, paths, commit };
}


const stale = file => {
  fs.writeFileSync(file, '{}');
  fs.utimesSync(file, 1, 1);
};
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test('A01 guard cleanup fault rolls back the acquired lock', t => {
  const { hotIndexPath:file } = fixture(t).paths;
  const unlink = fs.unlinkSync;
  let fault = false;
  fs.unlinkSync = p => {
    if (!fault && p.endsWith('.lock.recover') && fs.existsSync(file+'.lock')) {
      fault = true;
      throw Error('cleanup');
    }
    unlink(p);
  };
  try { assert.throws(() => hot.withStorageLocks([file], () => assert.fail()), {code:'storage_busy'}); }
  finally { fs.unlinkSync = unlink; }
  assert.ok(fault && !fs.existsSync(file+'.lock') && !fs.existsSync(file+'.lock.recover'));
});

function writer() {
  const [file, start, n, writes] = process.argv.slice(1);
  const unlink = fs.unlinkSync, rename = fs.renameSync;
  function assertOwner(p) {
    const owner = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (owner.pid && owner.pid !== process.pid) process.exit(91);
  }
  fs.unlinkSync = p => {
    if (p.endsWith('.recover') || p.endsWith('.lock')) {
      if (fs.readFileSync(p, 'utf8') === '{}') pause(10 + Number(n) * 5);
      assertOwner(p);
    }
    unlink(p);
  };
  fs.renameSync = (p, q) => {
    if (p.endsWith('.recover')) pause(30);
    if (p.endsWith('.recover') || p.endsWith('.lock')) assertOwner(p);
    rename(p, q);
  };
  pause(Math.max(0, start - Date.now()));
  for (let i = 0; i < Number(writes);) {
    try {
      hot.withStorageLocks([file], token => {
        const marker = file + '.inside';
        fs.writeFileSync(marker, n, { flag:'wx' });
        try {
          const h = hot.loadHotIndex(file).hotIndex;
          pause(2);
          h.usage[n + '-' + i] = { candidate_count:1, injected_count:0 };
          hot.saveHotIndexAtomic(file, h, token);
        } finally { unlink(marker); }
      });
      i++;
    } catch (e) {
      if (e.code !== 'storage_busy' || Date.now() - start > 20000) throw e;
      pause(40 + Number(n) * 13);
    }
  }
}

async function contend(t, writes) {
  const { dir, file } = fixture(t), target = file('index');
  stale(target+'.lock.recover');
  stale(target+'.lock');
  const start = Date.now()+500;
  const program = [
    "import fs from 'node:fs'; import * as hot from './src/hot-index.mjs';",
    'const pause = ' + pause.toString() + ';',
    '(' + writer.toString() + ')();'
  ].join('\n');
  const results = await Promise.all(Array.from({length:8}, (_,i)=>new Promise(resolve=>{
    const proc=spawn(process.execPath,['--input-type=module','-e',program,target,String(start),String(i),String(writes)]);
    let errors='';
    proc.stderr.on('data',b=>errors+=b);
    proc.on('close',code=>resolve(code === 0 ? '' : errors || String(code)));
  })));
  assert.equal(results.join(''),'');
  assert.equal(Object.keys(hot.loadHotIndex(target).hotIndex.usage).length,8*writes);
  assert.deepEqual(fs.readdirSync(dir).filter(f=>f!=='Cold'),['index']);
}
test('A01 + A05 eight writers race stale leases and persist 40 unique updates', t=>contend(t,5));

test('A02 sealed content altered without changing sequence', t=>{
  const {file_path, paths, manifest, entry, commit}=fixture(t);
  const {d_ref}=api.sealColdSegment(manifest,{...ids,seq_start:1,seq_end:2});
  fs.writeFileSync(file_path,fs.readFileSync(file_path,'utf8').replace('alpha','bravo'));
  assert.throws(()=>commit(2,[{...entry,d_ref}]),{code:'d_ref_hash_mismatch'});
  for(const p of [paths.l2Path,paths.hotIndexPath,paths.watermarkPath]) assert.ok(!fs.existsSync(p));
});
for(const rows of [[1,'bad',2],[2,1]]) test('A03 batch and split '+rows,t=>{
  const {commit,paths,file_path,entry,manifest}=fixture(t);
  const {d_ref}=api.sealColdSegment(manifest,{...ids,seq_start:1,seq_end:2});
  const change=()=>fs.writeFileSync(file_path,rows.map(seq=>seq==='bad'?'bad':JSON.stringify({...event,seq})).join('\n'));
  change();
  assert.throws(()=>commit(2,[{...entry,d_ref}]),{code:'watermark_invalid'});
  if (rows[0] === 1) {
    commit(1);
    assert.throws(()=>commit(2),{code:'watermark_invalid'});
  } else assert.throws(()=>commit(1),{code:'watermark_invalid'});
  const split=fixture(t);
  split.commit(1);
  const wm=fs.readFileSync(split.paths.watermarkPath);
  fs.copyFileSync(file_path,split.file_path);
  assert.throws(()=>split.commit(2),{code:'watermark_invalid'});
  assert.deepEqual(fs.readFileSync(split.paths.watermarkPath),wm);
  if (rows[0] !== 1) assert.ok(!fs.existsSync(paths.watermarkPath));
});
function turn(t,obItems){
  const {paths,manifest,entry,commit}=fixture(t);
  const {d_ref}=api.sealColdSegment(manifest,{...ids,seq_start:2,seq_end:2});
  commit(2,[entry,{...entry,capsule_id:'B',keys:['beta'],d_ref}]);
  return api.runTrnaTurn({...paths,scope,mode:'active',now_ts:'2026-12-14',text:'alpha beta',turn_id:'T',obItems});
}
test('A04 proxy duplicate cannot acknowledge a second capsule', t=>{
  const r=turn(t), before=structuredClone(r.hotIndex.usage);
  assert.deepEqual(r.pendingDelivery.capsule_ids,['A','B']);
  let reads=0;
  const capsule_ids=new Proxy(['A','A'],{get:(a,k)=>k==='0'&&reads++?'B':a[k]});
  assert.equal(api.ackInjected({...r,capsule_ids}).code,'partial_ack_not_supported');
  const forged = new Proxy(['A','A'], {
    getOwnPropertyDescriptor(a,k) {
      const d = Object.getOwnPropertyDescriptor(a,k);
      return k === '1' ? { ...d, value:'B' } : d;
    }
  });
  assert.equal(api.ackInjected({...r,capsule_ids:forged}).code,'partial_ack_not_supported');
  const accessor = ['A','B'];
  Object.defineProperty(accessor, 1, { get(){ throw Error('unexpected read'); } });
  assert.equal(api.ackInjected({...r,capsule_ids:accessor}).code,'partial_ack_not_supported');
  assert.deepEqual(r.hotIndex.usage,before);
  assert.equal(api.ackInjected({...r,capsule_ids:['B','A']}).ok,true);
});
for(const code of ['EPERM','EACCES','EBUSY','EIO']) test('A05 bounded '+code,{skip:process.platform!=='win32'},t=>{
  const {dir,paths}=fixture(t), rename=fs.renameSync;
  let attempts=0;
  fs.renameSync=(p,q)=>{
    if(p.endsWith('.tmp') && ++attempts<=2) throw Object.assign(Error(code),{code});
    rename(p,q);
  };
  const save=()=>hot.saveHotIndexAtomic(paths.hotIndexPath,hot.createEmptyHotIndex());
  try {
    if(code==='EIO') {assert.throws(save,{code});assert.equal(attempts,1);}
    else {save();assert.equal(attempts,3);}
  } finally {fs.renameSync=rename;}
  assert.ok(!fs.readdirSync(dir).some(f=>f.endsWith('.tmp')));
});
test('A05 permanent EPERM exhausts six attempts and leaves no temp', {skip:process.platform!=='win32'}, t=>{
  const {dir,paths}=fixture(t), rename=fs.renameSync;
  let attempts=0;
  fs.renameSync=(p,q)=>{
    if(!p.endsWith('.tmp')) return rename(p,q);
    attempts++;
    throw Object.assign(Error('busy'),{code:'EPERM'});
  };
  try { assert.throws(()=>hot.saveHotIndexAtomic(paths.hotIndexPath,hot.createEmptyHotIndex()),{code:'EPERM'}); }
  finally { fs.renameSync=rename; }
  assert.equal(attempts,6);
  assert.deepEqual(fs.readdirSync(dir),['Cold']);
});
test('B01 isolate accessor and preserve both sources',t=>{
  let calls=0;
  const obItems=[{scope,bucket_id:'bad',summary:'bad',get linked_d_refs(){calls++;throw Error('BOOM_OB')}},{scope,bucket_id:'ok',summary:'valid claim'}];
  const b=mergeMemoryBundle({scope,obItems});
  assert.equal(b.summary_stats.invalid_ob_dropped_count,1);
  const r=turn(t,obItems);
  assert.equal(r.diagnostics.invalid_ob_dropped_count,1);
  assert.match(r.injectText,/alpha/);
  assert.match(r.injectText,/valid claim/);
  assert.doesNotMatch(JSON.stringify(r),/BOOM_OB/);
  assert.equal(calls,0);
});
