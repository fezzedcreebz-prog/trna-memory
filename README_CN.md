# tRNA Memory

[English Documentation (README.md)](./README.md)

一个轻量级、**前端无关**、零外部依赖的**原话记忆调度外挂层**，主要面向 **OB（摘要型长期记忆系统）** 作为独立补充配套使用。

灵感来自细胞内 tRNA 的工作方式——**反密码子只负责严格配对，氨基酸才是随身带到场的货物**。`trna-memory` 热层只存确定性钥匙与不可变指针（零原话正文），命中并通过双门控后才按指针从只增冷归档拆出经过 SHA-256 校验的完整原话，解决长期记忆“摘要的摘要复利失真”问题，同时**不改 OB 源码、不绑定任何前端外壳**。

---

## 为什么做这套补充系统

以 OB 为代表的摘要型记忆系统擅长整理长期印象与结构化认识，但每次压缩都会丢失原话细节、语境前提和决策翻转（比如“打算开通”→“算了不开通了”）；而把原话藏在二次工具调用后面时，模型在真实对话里往往不会去取。

`trna-memory` 作为外挂在 OB 与短期缓冲之外的独立补充层：

- **前端完全解耦**：网页版、桌面客户端、终端或自定义桥接都只是外壳；核心为纯 Node.js ESM（`>= 20`），零外部 npm 依赖。
- **零侵入 OB**：不修改 OB 源码和存储格式；当调用方传入 OB 摘要时支持同源出处归并（优先保留同源核心 OB），防止同一段原话被重复算成“多源印证”。
- **失败必安全降级 + 一键退回**：内置 `off / shadow / active` 三档开关、单轮 `200ms` 硬截止熔断、脱敏元数据影子日志，异常时一律降级为 `injectText: ""` 不拖垮主对话。

---

## 核心架构（7 步主干）

```text
当前对话输入
  -> 1. 热层配对 (C)      确定性主钥匙 / 别名归并 / min_hits / 硬排除词 exclude / 单范围隔离
  -> 2. 前门控 (E1)       硬过期 valid_until、冷却期、受控短 TTL 重试凭据、候选上限 <=5
  -> 3. 冷层拆包 (D)      只读消费 append-only JSONL，按显式 seq 区间拆包 + SHA-256 失败关闭校验
  -> 4. 后门控 (E2)       决策翻转链完整校验、相对时间错位守卫、<=1200 token 整组预算（宁弃不截）
  -> 5. 输出渲染 (G)      同源 OB 优先合并、只读历史边界防注入清洗、绝对日期与距今天数警示头
  -> 6. 两阶段送达确认    通过 ackInjected 区分“命中候选”与“真实送达”，防止未注入刷高计数
  -> 7. 影子观察日志      仅记录脱敏元数据与诊断原因（零原话、零异常堆栈泄漏）
```

### 存储分级（按“可否重建”隔离）
- **L1 · 冷层归档（`events.jsonl`）**：唯一原话真源，`trna-memory` 严格只读。
- **L2 · 人工资产**：已确认钥匙、别名、排除词与删除墓碑（原子落盘，重建索引绝不覆盖）。
- **L3 · 派生热层与运行态**：可随时从 L1+L2 重建的热索引、消费游标（watermark）、冷却去重账本与多进程原子文件锁。

---

## 快速开始（Node.js >= 20）

零安装、无 `node_modules`，直接运行全套 17 道门禁验证：

```bash
node -v                   # 确认 >= 20.0.0
node scripts/ci-check.mjs
```

### 最小 Node.js 宿主接入示例

```js
import {
  createEmptyManifest,
  registerArchive,
  sealColdSegment,
  commitIndexedCapsules,
  runTrnaTurn,
  ackInjected,
} from './src/index.mjs';

// 1. 注册只读冷归档并封存一段原话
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

// 2. 提交人工确认的热层胶囊（热层零原话正文）
commitIndexedCapsules({
  allowCreate: true,
  manifest,
  l2Path: '/var/lib/trna/l2.json',
  hotIndexPath: '/var/lib/trna/hot.json',
  watermarkPath: '/var/lib/trna/watermark.json',
  newCapsules: [{
    capsule_id: 'cap-01',
    scope: 's1',
    keys: ['stm-buffer', '影子测试'],
    aliases: { 'stm-buffer': ['stm'] },
    exclude: ['无关话题'],
    temporal_scope: 'long_term',
    d_ref,
  }],
  nextSeqByArchive: { 's1::a1': 2 },
});

// 3. 每轮执行（建议先用 mode: 'shadow' 暗跑观察，再切 'active'）
const turn = runTrnaTurn({
  mode: 'active',
  scope: 's1',
  text: 'stm 那个影子测试跑得怎么样了？',
  now_ts: new Date().toISOString(),
  turn_id: 'turn-001',
  manifest,
  l2Path: '/var/lib/trna/l2.json',
  hotIndexPath: '/var/lib/trna/hot.json',
  shadowLogPath: '/var/lib/trna/shadow.jsonl',
});

// 4. 仅在宿主真正把 turn.injectText 拼进 prompt 后再确认送达
if (turn.ok && turn.pendingDelivery) {
  ackInjected(turn);
}
```

---

## Python 本地 / VPS 宿主桥接说明

如果你的本地脚本或 VPS 桥接服务是用 **Python** 写的，可以直接复用本仓库，无需重写一套 Python 引擎：

1. **子进程 JSON 进 / JSON 出**（最轻量、零常驻进程、故障天然隔离，含 Node 启动单次约 25–40 ms）：
   ```python
   import json, subprocess

   payload = {
       "mode": "shadow",
       "scope": "s1",
       "text": "stm 那个影子测试跑得怎么样了？",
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
2. **本机 HTTP / UNIX Socket 常驻伴生进程**（若需要 `< 2 ms` 延迟或在跨轮调用间保留两阶段 `ackInjected` 进程内送达凭据，用约 30 行 Node `http` 包装 `src/index.mjs` 仅监听 `127.0.0.1` 即可）。

---

## Linux VPS 验收与灰度上线指南

> 本节为当前版本的 VPS 基线接入说明，后续随宿主桥接定型持续更新。

1. **确认 VPS 的 Node.js 版本 `>= 20.0.0`**：
   ```bash
   node -v
   ```
   渲染清洗依赖 `String.prototype.toWellFormed()`，自带测试套件依赖 `node:test`。

2. **将数据目录放在 VPS 本地 POSIX 文件系统（`ext4` / `xfs`）**：
   - 多进程写锁依赖原子硬链接发布（`fs.linkSync`）与 `fs.renameSync`，请把 `l2.json`、`hot.json`、`watermark.json`、`manifest.json` 放在本地磁盘目录，避免挂在不支持硬链接的网络卷或特殊 FUSE 卷上。
   - 调用时配置 `allowedRoots: ['/your/data/root']`，将冷归档读取严格锁死在允许根目录内（防符号链接与 `../` 越界）。

3. **在 VPS 真机一键跑通全套 17 道 CI 门禁**：
   ```bash
   git clone <repo-url> && cd trna-memory
   node scripts/ci-check.mjs
   ```
   全部 17 道门禁（含 8 子进程并发抢占过期锁与原子写盘压测）会在真实 Linux 内核上运行；6 个 Windows 专属路径别名 / `EPERM` 用例会自动跳过。

4. **三步灰度启用**：
   - **第 1 步（`mode: 'shadow'`）**：接入每轮消息入口但不向模型注入，持续观察 `shadow.jsonl` 里的命中率、拦截原因与单轮耗时（`<= 200ms`）。
   - **第 2 步（`mode: 'active'`）**：用 `composeWithStmHeader()` 将独立 `<!-- trna-memory ... -->` 块紧邻拼在短期缓冲块之后（不挤占其 400-token 预算），并在确认注入后调用 `ackInjected()`。
   - **一键关闭**：将 `mode` 切回 `'off'`（免重启），立刻零冷盘 IO 返回空串，100% 回到原链路。

---

## 红队加固与验证状态

经过基础工程审计与 **3 轮独立双通道盲测红队**（累计 152+ 极端场景），共发现并修复 **62 项安全与边界缺口**，全部固化为自动化回归门禁：

- [`scripts/ci-check.mjs`](./scripts/ci-check.mjs) **17 / 17 门禁全绿**（GitHub Actions 同步覆盖 **Ubuntu Linux** 与 **Windows**、Node 20 & 22）
- **零外部运行时依赖**
- 核心已验证防线：
  - 历史指令注入与边界逃逸中和（`<!-- /trna-memory -->`、BiDi、ANSI、NUL、孤立 UTF-16 代理字符、剥离非 Emoji `VS16/ZWJ` 同时保真组合 Emoji）
  - Unicode 不可见字符对抗（匹配层同时剥离 `\p{Cf}` 与 `\p{Default_Ignorable_Code_Point}`，封堵 `exclude` 绕过）
  - 受控短 TTL 重试凭据与硬过期守卫（防外部伪造快照、跨日/跨胶囊重放、预算剔除重放及 `turn_id` 摘要命名空间碰撞）
  - 多进程原子硬链锁自愈（8 进程并发争抢过期/损坏锁与 `.recover`，零重叠、零误删、零残锁）
  - 冷层提交与拆包双端 SHA-256 失败关闭校验、8 MiB 单行防 OOM 护栏（LF/CRLF 统一口径）与 `allowedRoots` 越界防护
  - 单条畸形/抛错 OB 隔离降级（单条坏 OB 记入诊断丢弃，绝不击穿 tRNA 主链路）

---

## 相关工作与定位（Related Work & Positioning）

`trna-memory` 是从“摘要复利失真”与“历史原话安全注入”的实际痛点独立推导出来的方案。将它与 2026 年两项同期代表性研究放在同一坐标系下对照，可以更清楚地看清它的边界与互补位置：

- **保留原话真源 vs. 有损摘要**：*MemMachine: A Ground-Truth-Preserving Memory System for Personalized AI Agents*（Wang 等，[arXiv:2604.04853](https://arxiv.org/abs/2604.04853)，2026）在 LoCoMo、LongMemEvalS 等公开基准上验证了保留原始对话片段（结合上下文扩展与自适应检索代理）对缓解摘要失真的价值。
- **文件系统记忆的成本、演化与退化**：*Filesystem-Based Memory for LLM Agents: Organization, Evolution, and Sustainability*（Zhou 等，[arXiv:2607.26637](https://arxiv.org/abs/2607.26637)，2026）系统评测了由大模型维护 Markdown 目录树的记忆范式，指出清晰目录结构可显著降低检索开销，但随着规模增长目录纪律容易退化，且外部工具形态对记忆结构的塑造作用不亚于更换底座模型。

**`trna-memory` 的互补定位（而非替代品）：**

| 对比维度 | 端到端原话库 / Agent 文件系统记忆（如 MemMachine、Agentic FS） | `trna-memory`（Phase 1 外挂伴生层） |
| --- | --- | --- |
| 核心定位 | 完整的记忆存储、目录演化与开放式检索系统 | 挂在既有摘要引擎（OB）旁的**零 LLM、确定性原话调度与安全边界外挂层** |
| 工作机制 | 依赖检索路由代理、语境扩展，或由模型持续改写/整理笔记树 | 确定性钥匙/别名/硬排除匹配 → 双门控（`E1`/`E2`）→ 只读冷归档 SHA-256 校验拆包 |
| 重点防线 | 长程召回、规模化检索成本、目录演化稳定性 | 复利摘要失真、**决策翻转断章取义**（`linked_d_refs`）、**相对时间错位**、同源重复印证与历史提示词注入边界逃逸 |
| 当前取舍与状态 | 已完成大规模公开基准评测，运行时依赖模型与基础设施 | 零外部依赖、`<= 200ms` 失败关闭熔断；**Phase 1 显式取舍为人工维护 `L2` 钥匙（宁漏勿错）**，暂未宣称全量公开榜单跑分 |

---

## 目录结构

- [`src/`](./src/) — 10 个纯 Node.js ESM 核心模块
- [`tests/`](./tests/) — 17 套单元、黄金样本回放与极端红队回归测试
- [`scripts/ci-check.mjs`](./scripts/ci-check.mjs) — 一键 17 门禁 CI 脚本
- [`docs/`](./docs/) — 脱敏黄金样本集与历轮审计/红队报告

## 许可证

MIT
