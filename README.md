# tRNA Memory

[中文文档 (README_CN.md)](./README_CN.md)

A lightweight, **frontend-agnostic**, zero-dependency **verbatim memory scheduling companion** designed to work alongside OB-style (summary-based) long-term memory systems.

Inspired by how transfer RNA (tRNA) pairs anticodons strictly and carries the actual amino acid payload, `trna-memory` keeps **only deterministic match keys and immutable pointers** in its hot layer and unpacks **verified original quotes** on demand from append-only cold archives—preventing multi-round "summary of a summary" drift without modifying your OB engine or tying you to any specific UI shell.

---

## Why This Exists

Summary-based memory systems (OB) excel at organizing long-term impressions and profiles, but summaries inevitably lose phrasing, caveats, and exact reversals ("I planned to subscribe" → "never mind, too expensive"). Asking the model to make extra tool calls for raw logs rarely happens in practice.

`trna-memory` sits beside OB and your short-term buffer as an optional plug-in layer:

- **Frontend-agnostic**: Web UI, desktop client, terminal, or custom bridge are just shells; `trna-memory` exposes a pure Node.js ESM pipeline (`>= 20`) with zero external runtime dependencies.
- **Zero edits to OB**: Never modifies OB source code or storage; supports same-origin provenance deduplication when OB summaries are passed in so the same quote is never double-counted as "multi-source corroboration."
- **Fail-closed & one-switch revert**: `off / shadow / active` modes, hard `200ms` per-turn deadline, safe degradation (`injectText: ""`), and redacted metadata-only shadow logs.

---

## Architecture (7-Step Core Spine)

```text
User turn
  -> 1. Hot Match (C)        Deterministic keys, aliases, min_hits, hard exclude, scope isolation
  -> 2. Pre-Gate (E1)        Hard valid_until expiry, cooldown, controlled retry receipt, <=5 candidates
  -> 3. Cold Unpack (D)      Fail-closed range read from append-only JSONL + SHA-256 verification
  -> 4. Post-Gate (E2)       Decision reversal chains, relative-time mismatch guard, <=1200 token budget
  -> 5. Render (G)           Same-origin OB priority merge, read-only boundary escaping, time headers
  -> 6. Delivery Ack         Two-phase atomic receipt (ackInjected) separating candidate vs delivered counts
  -> 7. Shadow Observer      Metadata-only JSONL diagnostics (zero raw quote leakage)
```

### Storage Separation (By Rebuildability)
- **L1 · Cold Archive (`events.jsonl`)**: Append-only source of truth; `trna-memory` is strictly read-only.
- **L2 · Curated Assets**: Manually confirmed keys, aliases, excludes, and tombstones (atomic write, never overwritten by rebuilds).
- **L3 · Derived Hot Index & Runtime State**: Reconstructible index, watermark cursor, cooldown/usage ledgers, and multi-process atomic file locks.

---

## Quick Start (Node.js >= 20)

Zero installation required—no `node_modules`:

```bash
node -v               # >= 20.0.0
node scripts/ci-check.mjs
```

### Minimal Node.js Host Example

```js
import {
  createEmptyManifest,
  registerArchive,
  sealColdSegment,
  commitIndexedCapsules,
  runTrnaTurn,
  ackInjected,
} from './src/index.mjs';

// 1. Register an append-only cold archive & seal a segment
let manifest = registerArchive(createEmptyManifest(), {
  stream_id: 's1',
  archive_id: 'a1',
  file_path: '/var/lib/trna/events.jsonl',
});
const { d_ref } = sealColdSegment(manifest, {
  stream_id: 's1',
  archive_id: 'a1',
  seq_start: 1,
  seq_end: 2,
});

// 2. Commit curated hot-index capsule (zero quote text stored in hot index)
commitIndexedCapsules({
  allowCreate: true,
  manifest,
  l2Path: '/var/lib/trna/l2.json',
  hotIndexPath: '/var/lib/trna/hot.json',
  watermarkPath: '/var/lib/trna/watermark.json',
  newCapsules: [{
    capsule_id: 'cap-01',
    scope: 's1',
    keys: ['stm-buffer', 'shadow-test'],
    aliases: { 'stm-buffer': ['stm'] },
    exclude: ['unrelated-topic'],
    temporal_scope: 'long_term',
    d_ref,
  }],
  nextSeqByArchive: { 's1::a1': 2 },
});

// 3. Run one turn (start with mode: 'shadow', then switch to 'active')
const turn = runTrnaTurn({
  mode: 'active',
  scope: 's1',
  text: 'How is the stm shadow-test going?',
  now_ts: new Date().toISOString(),
  turn_id: 'turn-001',
  manifest,
  l2Path: '/var/lib/trna/l2.json',
  hotIndexPath: '/var/lib/trna/hot.json',
  shadowLogPath: '/var/lib/trna/shadow.jsonl',
});

// 4. Confirm delivery only after the host actually attaches turn.injectText to the prompt
if (turn.ok && turn.pendingDelivery) {
  ackInjected(turn);
}
```

---

## Using from a Python Host / Local Bridge

If your local host or VPS bridge is written in **Python**, you can call `trna-memory` without porting the engine:

1. **Subprocess JSON-in / JSON-out** (simplest, crash-isolated, ~25–40 ms per turn including Node startup):
   ```python
   import json, subprocess

   payload = {
       "mode": "shadow",
       "scope": "s1",
       "text": "How is the stm shadow-test going?",
       "now_ts": "2026-12-17T12:00:00Z",
       "turn_id": "turn-001",
       "manifestPath": "/var/lib/trna/manifest.json",
       "l2Path": "/var/lib/trna/l2.json",
       "hotIndexPath": "/var/lib/trna/hot.json",
       "shadowLogPath": "/var/lib/trna/shadow.jsonl",
   }
   script = (
       "import { runTrnaTurn } from './src/index.mjs';"
       "const input = JSON.parse(await new Response(process.stdin).text());"
       "const res = runTrnaTurn(input);"
       "process.stdout.write(JSON.stringify({ ok: res.ok, injectText: res.injectText, shadow_record: res.shadow_record }));"
   )
   out = subprocess.run(
       ["node", "--input-type=module", "-e", script],
       input=json.dumps(payload),
       text=True,
       capture_output=True,
       cwd="/path/to/trna-memory",
       check=True,
   )
   result = json.loads(out.stdout)
   ```
   *(For two-phase `ackInjected` across turns or sub-2 ms latency, wrap `src/index.mjs` in a tiny localhost HTTP / UNIX-socket Node sidecar process so in-process delivery receipts remain live.)*

---

## Linux VPS Verification & Shadow Rollout Guide

> This guide covers baseline Linux VPS deployment and can be updated as your host bridge evolves.

1. **Check Node.js version (`>= 20.0.0`)**:
   ```bash
   node -v
   ```
   `trna-memory` uses `String.prototype.toWellFormed()`, `Object.hasOwn()`, and built-in `node:test`.

2. **Place data directories on a local POSIX filesystem (`ext4` / `xfs`)**:
   - Multi-process writer locks use atomic hard-link lease publishing (`fs.linkSync`) and `fs.renameSync`. Keep `l2.json`, `hot.json`, `watermark.json`, and `manifest.json` on local disk rather than network/FUSE mounts that disallow hard links.
   - Pass `allowedRoots: ['/your/data/root']` to confine archive reads strictly within your data directory.

3. **Run the full 17-gate CI suite directly on the VPS**:
   ```bash
   git clone <repo-url> && cd trna-memory
   node scripts/ci-check.mjs
   ```
   All 17 gates (including 8-process concurrent stale-lock recovery and atomic writes) run natively on Linux; 6 Windows-only alias/EPERM assertions are automatically skipped on POSIX.

4. **Roll out in three stages**:
   - **Stage 1 (`mode: 'shadow'`)**: Hook into your turn pipeline with `injectText` disabled; inspect `shadow.jsonl` for match precision, rejection reasons, and latency (`<= 200ms`).
   - **Stage 2 (`mode: 'active'`)**: Inject the independent `<!-- trna-memory ... -->` block adjacent to your short-term buffer block (outside its 400-token cap) via `composeWithStmHeader()`, and call `ackInjected()` after prompt assembly.
   - **Instant Kill Switch**: Flip `mode: 'off'` (no process restart required) to return empty immediately with zero cold-disk IO.

---

## Security, Hardening & Verification

Across initial auditing and **3 rounds of independent blind red-teaming** (152+ adversarial scenarios), **62 distinct edge cases** were uncovered and locked into automated regression gates:

- **17 / 17 CI gates** in [`scripts/ci-check.mjs`](./scripts/ci-check.mjs) (CI runs on both **Ubuntu Linux** and **Windows**, Node 20 & 22)
- **Zero external runtime dependencies**
- Key defenses verified:
  - Prompt injection & comment boundary escaping (`<!-- /trna-memory -->`, BiDi, ANSI, NUL, lone UTF-16 surrogates, non-Emoji VS16/ZWJ stripping while preserving valid Emoji sequences)
  - Unicode ignorable character defense (`\p{Cf}` + `\p{Default_Ignorable_Code_Point}` in `exclude` & key matching)
  - Hard expiry + process-bound short-TTL retry receipts (blocks forged snapshots, cross-day replay, budget-dropped replay, and namespace collisions)
  - Multi-process atomic hard-link lock recovery (8 concurrent writers racing stale/corrupt `.lock` and `.recover` files with zero overlap and zero orphan locks)
  - Cold-layer fail-closed SHA-256 verification on both commit and unpack, 8 MiB single-line memory guard (LF/CRLF parity), and `allowedRoots` symlink boundary enforcement
  - Per-item OB fault isolation (throwing getters or malformed OB entries never break the tRNA main path)

---

## Related Work & Positioning

`trna-memory` was designed independently from first principles around summary-drift and injection-safety pain points. Two concurrent 2026 studies in LLM agent memory help position where this companion layer sits:

- **Ground-truth preservation vs. lossy summarization** — *MemMachine: A Ground-Truth-Preserving Memory System for Personalized AI Agents* (Wang et al., [arXiv:2604.04853](https://arxiv.org/abs/2604.04853), 2026) demonstrates on large-scale benchmarks (LoCoMo, LongMemEvalS) that retaining raw conversational episodes alongside contextualized retrieval and an adaptive retrieval agent avoids compounding summarization loss.
- **Filesystem organization, cost, and drift** — *Filesystem-Based Memory for LLM Agents: Organization, Evolution, and Sustainability* (Zhou et al., [arXiv:2607.26637](https://arxiv.org/abs/2607.26637), 2026) systematically evaluates Markdown directory-tree memory maintained by LLM agents, showing that structured hierarchies reduce search cost substantially, yet taxonomy cleanliness degrades over time for weaker management models and depends heavily on the surrounding tool harness.

**Where `trna-memory` fits (complementary, not a replacement):**

| Dimension | End-to-End Episodic / Filesystem Memory (e.g., MemMachine, Agentic FS) | `trna-memory` (Phase 1 Companion Layer) |
| --- | --- | --- |
| Primary role | Full memory storage, organization, and open-ended semantic/agentic retrieval | Deterministic, zero-LLM **verbatim dispatch & boundary-safety sidecar** beside an existing summary engine (OB) |
| Core mechanism | LLM-assisted retrieval routing, contextual expansion, or agent-maintained file trees | Strict hot-key/alias/hard-exclude matching -> pre/post gates (`E1`/`E2`) -> SHA-256 verified read-only cold JSONL unpack |
| Specific failure modes targeted | Recall loss, search cost scaling, long-horizon taxonomy erosion | Summary-of-summary drift, partial-quote **decision reversals** (`linked_d_refs`), **relative-time mismatch**, same-origin double-counting, and prompt-injection boundary escapes |
| Current trade-off & status | Evaluated on full public benchmarks; higher runtime model/infra footprint | Zero runtime dependencies & `< 200ms` fail-closed envelope, **at the explicit Phase 1 cost of manual `L2` key curation**; full public benchmark scores are not yet claimed |

---

## Project Layout

- [`src/`](./src/) — 10 pure Node.js ESM modules (`contracts`, `archive-manifest`, `cold-unpack`, `hot-index`, `incremental-indexer`, `matcher`, `gate`, `renderer`, `shadow-observer`, `index`)
- [`tests/`](./tests/) — 17 unit, golden-replay, and red-team regression suites
- [`scripts/ci-check.mjs`](./scripts/ci-check.mjs) — One-command 17-gate CI runner
- [`docs/`](./docs/) — Golden sample specification and desensitized audit / red-team reports

## License

MIT
