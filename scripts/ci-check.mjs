/**
 * tRNA Memory — Unified CI Gate Runner (Zero external deps)
 *
 * Runs all test gates in order and fails loudly on any single failure.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const GATES = [
  { name: 'Gate 1 · T1 Cold Unpack Unit Tests', script: 'tests/test-t1-cold-unpack.mjs' },
  { name: 'Gate 2 · T1 Audit Fixes Regression (6/6)', script: 'tests/test-t1-audit-fixes.mjs' },
  { name: 'Gate 3 · T2 Hot Index & Indexer Unit Tests', script: 'tests/test-t2-hot-index.mjs' },
  { name: 'Gate 4 · Round-2 Audit Fixes Regression (7/7)', script: 'tests/test-t2-audit-fixes.mjs' },
  { name: 'Fix-1 · Storage consistency regression', script: 'tests/test-fix1-storage.mjs' },
  { name: 'Gate 5 · T3 Core Pipeline Pure Unit Tests', script: 'tests/test-t3-core-pipeline.mjs' },
  { name: 'Fix-2 · T3 core regression', script: 'tests/test-fix2-t3-core.mjs' },
  { name: 'Gate 6 · T4 12 Golden Samples E2E Replay', script: 'tests/test-t4-golden-replay.mjs' },
  { name: 'Gate 7 · T4 Whole-System Extreme Red-Team', script: 'tests/test-t4-redteam.mjs' },
  { name: 'Fix-3a \u00b7 Shadow log and diagnostics', script: 'tests/test-fix3a-shadow.mjs' },
  { name: 'Fix-3b \u00b7 Deadline and delivery acknowledgement', script: 'tests/test-fix3b-deadline-ack.mjs' },
  { name: 'Step 3B-1 High-risk regressions', script: 'tests/test-step3-redteam-high.mjs' },
  { name: 'Step 3B-2 Edge regressions', script: 'tests/test-step3-redteam-edge.mjs' },
  { name: 'Step 4A Round 2 regressions', script: 'tests/test-round2-step4a.mjs' },
  { name: 'Step 4B Round 2 regressions', script: 'tests/test-round2-step4b.mjs' },
  { name: 'Step 5A Round 3 regressions', script: 'tests/test-round3-step5a.mjs' },
  { name: 'Step 5B Round 3 regressions', script: 'tests/test-round3-step5b.mjs' },
];

let failed = 0;
console.log('=== tRNA Memory CI Gate Suite ===\n');

for (const gate of GATES) {
  const start = performance.now();
  const proc = spawnSync(process.execPath, [path.join(rootDir, gate.script)], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  const ms = Math.round(performance.now() - start);
  const ok = proc.status === 0;
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${gate.name} (${ms}ms)`);
  if (!ok) {
    failed += 1;
    if (proc.stdout) console.log(proc.stdout);
    if (proc.stderr) console.error(proc.stderr);
  }
}

console.log(`\n=== CI Summary: ${GATES.length - failed}/${GATES.length} gates passed ===`);
if (failed > 0) {
  process.exit(1);
}
