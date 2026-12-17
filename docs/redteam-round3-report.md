# tRNA Memory 三轮双通道非重叠盲测汇总报告（Round 3 Blind Red-Team）

> 测试时间：2026-12-17  
> 执行策略：双通道非重叠 + 控量提速（纯只读，原仓库 **34 个文件** SHA-256 零变动，既有 CI **15/15 全绿**）  
> - **通道 A（并发锁恢复与新接缝审计）**：实测 **22 组** → **7 个新缺口（高 2 / 中 3 / 低 2）**，13 组通过（9 组异常归并自 7 根因）  
> - **通道 B（轻量异构边界审计）**：OB 极限 / 日历与 Unicode / 极端对象，实测 **14 组** → **4 个新缺口（高 0 / 中 1 / 低 3）**，10 组通过  
> **合计**：实测 **36 组**，收敛出 **11 个独立新缺口（高 2 / 中 4 / 低 5）**，两通道零重复；异构通道已降至 **0 高危**。

---

## 一、全部新缺口清单（11 项，按严重度排序）

### 高危（2 项）

1. **R3-A01｜多进程争抢过期 `.recover` 的非原子窗口与异常回滚缺口** `[通道A]`
   - **位置**：`src/hot-index.mjs:466-503`
   - **现象**：8 进程并发争抢过期 `.recover` 且拉开检查与删除间隔时，旧恢复者会误删新 guard；胜出者拿到主锁后释放 guard 抛错，未回滚主锁导致残留主锁，超过 120 秒仍 `storage_busy`。
   - **根因**：检查与删除 `.recover` 非原子（未核验 nonce/owner），且主锁获取后清理 guard 的异常路径缺少主锁回滚释放。
   - **修法**：接管/删除 `.recover` 与 `.lock` 前校验唯一标识（或采用基于唯一路径重命名再删除的原子摘除），且在拿到主锁后的任意异常分支用 `try/finally` 保证主锁补偿释放。

2. **R3-A02｜封存后冷文件原位篡改，提交旧胶囊仍推进 watermark** `[通道A]`
   - **位置**：`src/incremental-indexer.mjs:417-435`
   - **现象**：封存 `seq 1–2` 后篡改冷文件正文（保留序号），再提交旧胶囊仍成功并把 watermark 推到 2；后续解包才报 `d_ref_hash_mismatch`。
   - **根因**：提交前覆盖校验仅核对了 `seq` 序号，未重新校验胶囊 `d_ref` 对应区间的内容摘要是否与当前冷文件一致。
   - **修法**：`prepareCommit` 校验新增胶囊 `d_ref` 时同步复算并比对当前冷文件区间哈希（复用 `unpackColdSegment` / 哈希校验），不匹配则以 `d_ref_hash_mismatch` 拒绝提交且不推进 watermark。

### 中危（4 项）

3. **R3-A03｜冷文件含坏 JSON 行或乱序 seq 时，分步提交可绕过整体连续性检查** `[通道A]`
   - **位置**：`src/incremental-indexer.mjs:421`、`src/cold-unpack.mjs:231-245`
   - **现象**：冷文件 `[1, 坏JSON, 2]` 或 `[2, 1]` 一次性从 0 提交至 2 会被拒，但先提交 1 再提交 2 均成功。
   - **修法**：校验本次推进区间及相邻游标边界时检查冷文件完整行序与严格递增 `seq`，遇到坏 JSON 行或乱序 `seq` 直接拒绝。

4. **R3-A04｜`ackInjected` 对动态 Proxy `capsule_ids` 多次读取可伪造整批确认** `[通道A]`
   - **位置**：`src/index.mjs:117-130`
   - **现象**：期望 `[A, B]` 时传入底层 `[A, A]` 但读取变异的 Proxy，反复 `includes` 绕过校验导致 B 被错误记账。
   - **修法**：入口单次快照读取 `capsule_ids` 为普通静态数组，校验长度、无重复及与 `pendingDelivery.capsule_ids` 集合严格相等。

5. **R3-A05｜Windows 多进程并发写盘出现瞬时 `renameSync EPERM`** `[通道A]`
   - **位置**：`src/hot-index.mjs:47-72`
   - **现象**：Windows 8 进程高频写入下，`renameSync` 偶发 `EPERM`（40 次目标仅完成 36–38 次）。
   - **修法**：在原子替换写入处对 Windows 瞬时文件锁错误（`EPERM`/`EACCES`/`EBUSY`）增加有界短退避重试（如最多 5 次、总耗时极短），超限再失败关闭。

6. **R3-B01｜单条 OB 对象的抛错 getter 击穿整轮，连带丢弃有效 tRNA 原话** `[通道B]`
   - **位置**：`src/renderer.mjs:83-95, 154-171`、`src/index.mjs:649-655`
   - **现象**：某条 OB 的 `linked_d_refs` 为抛错 getter 时，整轮返回 `unexpected_error` 且 `injectText=''`，连完全正常的 tRNA 原话都被丢弃。
   - **修法**：用 own data descriptor 单次只读投影每条 OB（拒绝 accessor），并将单条 OB 的解析/授权隔离在独立 `try/catch` 中；坏 OB 丢弃并计入诊断（如 `invalid_ob_dropped`），绝不影响 tRNA 主链路。

### 低危（5 项）

7. **R3-A06｜`gatesForTurn` 公开导出允许直接调用者注入任意重试时间** `[通道A]`（`src/gate.mjs:28-31` — 无法通过 `runTrnaTurn` 触发；建议通过内部令牌/私有能力符号收紧导出边界）。
8. **R3-A07｜`commitIndexedCapsules` 在 `cursor=0` 提交新胶囊时跳过 `allowedRoots` 校验** `[通道A]`（`src/incremental-indexer.mjs:392-419` — 统一对所有新增胶囊 `d_ref` 校验 `allowedRoots`，不以 `next > 0` 为条件）。
9. **R3-B02｜OB `linked_d_refs` 未严格校验字符串/64 位 hex，允许 `{ toString() }` 对象冒充同源证据** `[通道B]`（`src/renderer.mjs:19-22, 83-95` — 复用 `validateDRef` 严格校验且 `canonicalDRefKey` 禁止隐式对象强转）。
10. **R3-B03｜`shadow-observer.mjs` 时间戳校验与 `contracts.validTime` 漂移** `[通道B]`（`src/shadow-observer.mjs:57-59` — 放过 `'2026-02-30T12:00:00Z'` 且 7 位小数秒被替换为系统当前时间；改为直接复用 `validTime`）。
11. **R3-B04｜`nextSeqByArchive` 含 `__proto__`/`constructor` 键时抛裸 `TypeError` 缺错误码** `[通道B]`（`src/incremental-indexer.mjs:406-408`、`src/contracts.mjs:45-55` — 统一归一化为 `{ code: 'watermark_invalid' }`）。

---

## 二、重要已验证防线（23 组通过亮点）

- **内存与凭据防线稳固**：5000 次连续未 ACK 签发强 GC 后仅剩 1 个弱引用（零泄漏）；TTL `299999 / 300000 / 300001 ms` 与时钟回拨精准判定；144 次多进程落盘零重叠/零损坏。
- **OB / 日历 / Unicode / 代理对象防线稳固**：80 条同源 OB 稳定保留前 64 条；5000 字节超大 OB 耗时 `< 0.1ms` 无死循环；`+08:00` 跨日、`NFKC` 膨胀、`raw:abc` 前缀碰撞、深冻结/只读 Proxy 输入、`shadowLogPath` getter 抛错全部安全通过。

---

## 三、分步收口进度（Step 5）

- **Step 5A（2 高危 + 4 中危，共 6 项）**：`R3-A01`、`R3-A02`、`R3-A03`、`R3-A04`、`R3-A05`、`R3-B01` — **✅ 已完成并独立验收通过**（新增 `tests/test-round3-step5a.mjs` 12/12 全过，含 8 进程争抢过期锁 + 40/40 并发写盘实测，全套 CI **16/16 门禁全绿**，T3 保持纯函数零 `fs`/隐式时钟/零外部依赖；注：并发锁压测为本机 Windows 实测，尚未跨平台验证）。
- **Step 5B（5 个低危收尾）**：`R3-A06`、`R3-A07`、`R3-B02`、`R3-B03`、`R3-B04` — **✅ 已完成并独立验收通过**（新增 `tests/test-round3-step5b.mjs` 12/12 全过，全套 CI **17/17 门禁全绿**，退出码 0；全库零外部依赖。备注：`gate.mjs` 为收紧内部重试能力边界从 `index.mjs` 引入了 `isGateAuthority` 循环导入，当前 Node ESM 运行正常；Linux VPS 兼容性需在真实 Linux + Node >= 20 上复跑 `node scripts/ci-check.mjs` 最终确认）。
