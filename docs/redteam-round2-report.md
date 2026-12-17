# tRNA Memory 二轮双视角盲测汇总报告（Round 2 Blind Red-Team）

> 测试时间：2026-12-17  
> 执行角色：  
> - **独立审计通道 A**：新接缝与回归复检，纯只读盲测 **44 组**（10 缺口：3 高 / 4 中 / 3 低；34 组通过）  
> - **独立审计通道 B**：异构视角盲测，纯只读 **40 组**（10 缺口：2 高 / 6 中 / 2 低；23 组防住，17 组命中 10 根因）  
> 仓库完整性复核：原仓库 **31 个文件** 零修改、无残留 `.lock`/`.tmp`/`.recover`，既有 CI **13/13 全绿**。  
> **交叉去重汇总**：共实测 **84 组场景**，收敛出 **15 个独立新缺口（3 高危 / 7 中危 / 5 低危）**，其中 **5 项（含全部 3 个高危）被两模型独立交叉命中**。

---

## 一、双模型交叉命中（高置信度核心缺口 · 5 项）

### 高危（3 项 — Step 4A 必须先修）

1. **R2-H1｜已签发重试凭据跨日/跨胶囊/无 TTL 复放，绕过硬过期与相对时间守卫** `[通道A H-01 + 通道B #1]`
   - **位置**：`src/index.mjs:377-385, 545-554`、`src/gate.mjs:27-36, 99-107, 236-241`
   - **复现与后果**：首轮 `turn-1` 命中 `cap_alpha` 签发凭据后，跨月重放同一凭据，不仅能再次注入已过期的 `cap_alpha`，换输入文本 `'beta'` 甚至可把首轮从未匹配（或被预算剔除）且已过期的 `cap_beta` 注入出来，同时绕过 `staleRelativeTime` 保护。
   - **根因**：重试凭据仅绑定 `scope` 和 `turn_id`，无短 TTL、无获准胶囊集合/输入指纹绑定，且把旧时间直接覆盖给了硬过期与相对时间校验。
   - **修法**：
     - 硬过期（`valid_until`）与 `staleRelativeTime` 不得被旧凭据无限回拨绕过；
     - 重试凭据绑定短 TTL、原轮输入摘要及实际获准胶囊集合（仅限该集合内同回合重试幂等/冷却豁免），绝不允许拿 A 的凭据去跨日放行 B 或预算剔除胶囊。

2. **R2-H2｜未签发的伪造 `retrySnapshot` 仅凭 usage 历史 `turn_id` 即可回拨时钟绕过硬过期** `[通道A H-02 + 通道B #2]`
   - **位置**：`src/index.mjs:377-384`、`src/gate.mjs:27-36`
   - **复现与后果**：首轮执行过 `turn-1`（甚至无需 `ack`）后，外部自行构造普通对象 `{ turn_id: 'turn-1', now_ts: '2026-12-14T00:00:00Z' }`（甚至省略 `scope`），即可在下月绕过硬过期重新注入。
   - **根因**：`issuedRetries` 验签未通过后，代码仍把未验证的 `retrySnapshot` 透传进 `gate.mjs`；而 `gate.mjs` 只要看到 `last_candidate_turn_ids / last_injected_turn_ids` 包含该 `turn_id`，就信任调用方伪造的旧 `now_ts`，且 `scope` 为 `undefined` 时跳过比对。
   - **修法**：移除 `gate.mjs` 对外部可构造 `retrySnapshot` 的回退信任，仅认受控签发凭据（强校验 `scope` 与不可伪造来源；如保留跨进程重试则必须由服务端持久化原轮时间戳并受短 TTL 约束）。

3. **R2-H3｜非 `\p{Cf}` 不可见字符（`U+FE0F` 变体选择符、`U+034F` CGJ 等）绕过 `exclude` 硬排除词，且 HTML 中的 `FE0F` 被保留** `[通道A H-03 + 通道B #4]`
   - **位置**：`src/matcher.mjs:14-16, 27-41, 66-73`、`src/renderer.mjs:209-214`
   - **复现与后果**：`alpha w\uFE0Fork` 绕过 `exclude:['work']`；`foo\u034F bar` 与 `foo\uFE0F bar` 均绕过短语 `exclude:['foo bar']` 且仍命中 `keys:['foo','bar']`；渲染层 HTML 标记内插入的 `U+FE0F` 未被清除。
   - **根因**：`normalizeTerm` 仅剥离 `\p{Cf}`，漏掉了属于 `Mn`/`Default_Ignorable_Code_Point` 的 `U+034F`（CGJ）、`U+FE0F`/`U+FE0E`（变体选择符）、蒙古变体选择符等；渲染层无条件保留了所有 `U+FE0F`。
   - **修法**：匹配规范化同时剥离 `\p{Cf}` 与 `\p{Default_Ignorable_Code_Point}`（含 `U+034F`/`U+FE0E`/`U+FE0F` 等）；渲染清洗仅在合法 Emoji 序列中保留 `U+FE0F`/`U+200D`，普通文本与 HTML 标记里的非 Emoji 变体选择符一律清除。

### 中危（双模型共同命中 · 2 项）

4. **R2-M1｜`turn_id` 摘要命名空间碰撞：短 ID 可冒充超长 ID 的 `sha256:` 摘要** `[通道A M-02 + 通道B #3]`
   - **位置**：`src/contracts.mjs:25-29`、`src/gate.mjs:78, 109-114`、`src/hot-index.mjs:690-697, 730-753`
   - **复现与后果**：将超长 ID 的摘要字符串 `sha256:<hex>`（71 字符）作为另一个短 `turn_id` 传入，会被认作同一轮，绕过冷却并少计账。
   - **修法**：原始短 ID 与哈希摘要采用互斥命名空间（如 `raw:` 与 `sha256:`），全链路（gate/usage/receipt/shadow）共用同一归一化函数。

5. **R2-M2｜64 条 OB 上限先截断再同源归并，前置 64 条无关摘要可挤掉第 65 条同源核心 OB** `[通道A M-04 + 通道B #8]`
   - **位置**：`src/renderer.mjs:98, 104-111, 159-177`
   - **复现与后果**：同作用域前 64 条无关 OB 耗尽名额，导致第 65 条与当前 tRNA 组同源的 `linked` 摘要被静默丢弃，`corroboration` 降为 `single_source`。
   - **修法**：改为同源优先两阶段筛选——先保留所有已授权且能命中当前 tRNA 组的同源 OB，再用无关 OB 按原稳定顺序补足剩余名额（上限内）。

---

## 二、单模型独有发现（10 项：5 中危 / 5 低危）

### 中危（5 项）

6. **R2-M3｜崩溃残留 `.recover` 或空/损坏 PID 锁永久堵死所有写者（`storage_busy` 死锁）** `[通道B #5]`
   - **位置**：`src/hot-index.mjs:440-466`
   - **后果**：进程在写锁或写 `.recover` 中途崩溃，残留空/损坏锁或 `.recover` 后，即使租约过期 1 小时也永久 `storage_busy`，只能人工删文件恢复。
   - **修法**：锁文件与 `.recover` 均原子写入 `PID + 时间戳 + nonce`，租约过期且 owner 进程已死时允许安全接管回收；对超租约损坏锁纳入受保护回收流程。

7. **R2-M4｜Windows 路径大小写别名导致写锁自锁 `storage_busy`** `[通道B #6]`
   - **位置**：`src/hot-index.mjs:469-485, 498-499`
   - **后果**：Windows 下 `withStorageLocks([file, file.toLowerCase()])` 或持小写路径 token 写原始大小写路径，因 `path.resolve` 不折叠大小写而自撞锁。
   - **修法**：提取统一 `lockIdentity(p)`（win32 折叠小写并尽量叠加 `realpathSync.native`），用于去重、排序、加锁与 `held` 校验。

8. **R2-M5｜date-only `now_ts` 可过门控但 `ackInjected` 持久化必败（`hot_index_invalid`）** `[通道B #7]`
   - **位置**：`src/gate.mjs:18-20`、`src/index.mjs:379-380, 545-554`、`src/hot-index.mjs:742-746`、`src/contracts.mjs:326-331`
   - **后果**：传入 `now_ts:'2026-12-14'` 时回合正常产出 `pendingDelivery`，但调用 `ackInjected` 落盘必然因 `validateUsageRecord` 不认 date-only 格式而失败，导致 `injected_count` 永不入账。
   - **修法**：入口统一将合法 date-only 时间按 gate 语义归一化为完整 ISO 时间戳后再流转至 gate/receipt/usage。

9. **R2-M6｜百条去重窗口淘汰后，原始重试凭据仍可跨日重试并重复累加 `injected_count`（101 → 102）** `[通道A M-01]`
   - **位置**：`src/index.mjs:378-383`、`src/hot-index.mjs:693-694`
   - **修法**：结合 R2-H1 的凭据 TTL + 送达确认/窗口淘汰同步失效机制，已确认或超窗凭据不得再次复放刷账。

10. **R2-M7｜`ackInjected` 部分确认语义模糊（命中 A+B 仅传确认 A 时 B 仍被计入）** `[通道A M-03]`
    - **位置**：`src/index.mjs:89-104`
    - **修法**：明确契约——底层整批确认模式下，若调用方传入的确认集合与 `pendingDelivery` 不完全一致，直接返回明确错误码（拒绝静默多计账），或正式实现白名单逐项确认。

### 低危（5 项）

11. **R2-L1｜`commitIndexedCapsules` 允许 watermark 跳号漏事件，且回退 cursor 仅静默保留** `[通道B #9]`（`src/incremental-indexer.mjs:406-425`）
12. **R2-L2｜入口 `retrySnapshot` getter 抛错时安全降级零泄漏，但未落影子日志** `[通道B #10]`（`src/index.mjs:140-168`）
13. **R2-L3｜`allowedRoots` 列表中首个路径失效时，直接拒绝后续有效根目录** `[通道A L-01]`（`src/archive-manifest.mjs:180-190`）
14. **R2-L4｜孤立 UTF-16 代理字符能进入最终注入文本，UTF-8 往返失真（需 `toWellFormed()`）** `[通道A L-02]`（`src/renderer.mjs:196-215`）
15. **R2-L5｜冷层 8 MiB 单行边界 LF 通过、CRLF 被拒，换行符计费口径不统一** `[通道A L-03]`（`src/cold-unpack.mjs:167-173`）

---

## 三、分步收口进度（Step 4）

- **Step 4A（高危 + 重试/匹配/命名空间安全收口，6 项）**：`R2-H1`、`R2-H2`、`R2-H3`、`R2-M1`、`R2-M6`、`R2-M7` — **✅ 已完成并独立验收通过**（新增 `tests/test-round2-step4a.mjs` 20/20 全过，全套 CI **14/14 门禁全绿**，T3 保持纯函数零 `fs`/隐式时钟/零外部依赖）。
- **Step 4B（持久化可靠性 + OB 筛选 + 低危收尾，9 项）**：`R2-M2`、`R2-M3`、`R2-M4`、`R2-M5` + `R2-L1 ~ R2-L5` — **✅ 已完成并独立验收通过**（新增 `tests/test-round2-step4b.mjs` 20/20 全过，全套 CI **15/15 门禁全绿**，1000 条 OB 同源优先筛选实测 **0.260 ms**，T3 保持纯函数零 `fs`/隐式时钟/零外部依赖；注：锁恢复已在单机 Windows 验证，尚未跑多进程并发抢占锁恢复压测）。
