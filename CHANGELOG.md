# Changelog

## 1.4.23（2026-12-12）— P2-63：503 忙号先换 Key，杜绝空屏白等 2/4/8s

- 现象：`503 upstream_busy`（站点过载）虽回得快（实测 0.4~8s），旧链路却在**当前忙号**上先按
  `busyRetryBaseMs` 退避（默认 2s→4s→8s，最多白等 14s），池里明明有健康 Key 也不接管。
  与 `429 session_limit_reached` 分支「先换号、没号才退避」的口径不一致。
- 实测（VM 真源码，注入时钟/按键序列）：
  - 旧：`A(busy) → sleep 2000ms → A → failover B`，两次调用间隔 ≥2000ms。
  - 新：`A(busy) → 立刻 B(200)`，间隔 **0.75ms**；无备用账号时仍退避
    （300ms 基线实测 **294ms**，保留故障兜底）。
  - 真机延迟归因（同 prompt）：裸上游 23.2s / 19.7s，插件单请求 39.6s；
    网关 vs 直连对照 19.8s vs 19.7s，插件净开销 ≈0.1s —— 30s 级耗时来自上游生成，
    本修复只消除**可避免的插件内等待**，不承诺缩短上游生成时间。
- 修复：`src/relay.mjs` 的 503 busy 分支把 `failoverKey()` 提到 `busyRetry` 退避前；
  变更 `tests/plugin.test.mjs` 旧顺序断言为 `[A,B,B]`；新增 `tests/round19.test.mjs` 2 例。
- 验证：全套 **174/174**（上一版 172），`scripts/check.mjs` CHECK PASS，`git diff --check` 干净。

## 1.4.22（2026-12-12）— 第十九轮：一次性全量自检，18 条一次修完

按用户要求「全面自检下还有没有 bug，一次性修完」：两条独立审计线（① 请求/额度/流式链路 ② CLI 与诊断面）
各自全量扫描，**lead 逐条独立复现后才动手**（子代理结论一律不直接采信）。
共修 **1×P1 + 7×P2 + 10×P3 = 18 条**；新增 `tests/round19.test.mjs` 22 例 + `tests/cli.test.mjs` 6 例，
全套 **172/172**（上一版 144），`scripts/check.mjs` CHECK PASS，`git diff --check` 干净。

### P1-8 导入 CLI 用开头的快照回写 → 校验窗口内宿主新写的账号被静默抹掉
- 第 13 轮 P1-6 宣称「写前重读 merge」，实际只做了 tmp+rename 与时间戳备份，**重读从未落地**：
  `readAuthFile` 在 L181，在线校验每把最长 20s（百把可达分钟级），写回时仍用 `{ ...authFile }`。
- 实测（VM 真源码 + 校验期并发改盘）：旧版宿主新写的 `hms` 主账号被覆盖；
  新版 `{hms.key:"hms-hostduringverify", hms.label:"host-added", hms#…:新导入键, other:保留}`，
  且宿主窗口内写入的同键不会被重复写第二份。
- 修复：写前 `readAuthFile(configPath)` 重读，按 reset 后的实际态算去重集合，`report.written` 报真实写入数。

### P2-51 上游超时被当成宿主取消 → 5s 负缓存失效，故障期每次轮询都实打上游
- `isAbort` 用消息子串 `includes("abort")` 兜底，undici 的超时文案正是
  `The operation was aborted due to timeout` → 判成宿主取消 → 走「不写负缓存」分支。
  这是第 18 轮 P2-46 加 abort 分支时暴露的回归。
- 实测：旧 `{upstreamCalls:2, negativeCacheWorked:false, stats:{miss:2,error:2}}`、
  `isAbort(TimeoutError)=true` → 新 `{upstreamCalls:1, negativeCacheWorked:true, stats:{hit:1,miss:1,error:1}}`、
  `isAbort(TimeoutError)=false`。
- 修复：`isAbort` 只认 `name==="AbortError"` 与 `code==="ABORT_ERR"`，删掉消息子串分支。

### P2-52 宿主契约第三参 asked / printOnly 被丢 → 点「刷新」5 分钟内拿回旧值
- `index.mjs` 的 usage 钩子只传 `{signal}`，`usage()` 也不看 `asked/printOnly`：
  手动刷新与打印都命中 TTL 缓存 / 负缓存，零上游请求。
- 实测：旧 `{calls:1, staleOnManualRefresh:true}`（used 恒 10）→ 新 `{calls:2, first:10, afterAsked:90}`；
  负缓存同理：旧故障后 `asked:true` 仍返回错误 → 新 `{calls:2, windows[0].used:7}`。
- 修复：钩子透传 `{signal, asked, printOnly}`；`usage()` 以 `force` 跳过 TTL、负缓存与锁内二次检查，
  在途仍走 singleflight 合流，连点刷新不放大上游压力。

### P2-58 200 但没有额度头被当成功缓存 → 一次降级响应摧毁 last-good
- `quotaOf(res)==null` 时照样 `buildUsage(null)` 写缓存并刷新时刻：空窗口成为「最新成功值」，
  之后上游真挂，stale 兜底捞回的是空壳（models 空目录纪律的孪生漏洞）。
- 实测：旧 `{r1limit:100, r2windows:0, r3windows:0, lastGoodDestroyed:true}` →
  新 `{r1limit:100, r2windows:1, r3windows:1, r3limit:100, lastGoodDestroyed:false}`。
- 修复：无额度头一律走失败路径（有 stale 用 stale，否则 `usageError("上游未提供额度头","kept")`），绝不写成功缓存。

### P2-59 singleflight 加入者继承首个调用方的取消（usage + models 孪生）
- 并发加入者直接拿首个调用方的 promise：A 取消 → B 也拿到「已取消」，而 B 自己的 signal 根本没取消。
- 实测：旧 `{upstreamCalls:1, Aerror:"已取消", Berror:"已取消", Bwindows:0}` →
  新 `{upstreamCalls:2, Aerror:"已取消", Berror:null, Bwindows:1, coalesced:1}`。
- 修复：取消结果打标记，公共包装层发现「自己没被取消却吃到取消」就用自己的 signal 强制重跑一次（只一次）。
  标记只在**克隆体**上剥掉——就地 delete 会让先返回的调用方把共享对象上的标记抹掉，后一个加入者就看不见了。
  `models` 同款：`result.aborted && !options.signal?.aborted` 时带 `__joinerRetry` 重入一次。

### P2-60 Node 下 --proxy 静默直连（init.proxy 是 Bun 专有字段）
- `apiFetch` 只设 `reqInit.proxy`，Node 的 undici fetch 不认它；插件仓库不装依赖，`undici` 也不在场，
  于是 CLI 用系统 node 跑 `--proxy` 时**全部直连**，代理-only 网络里校验全失败且用户以为流量走代理。
- 实测：旧 `{node:"24.21.0", targetHits:1, proxyHits:0, proxyIgnored:true}` →
  新 `{targetHits:0, proxyHits:1, proxyIgnored:false}`；https 目标另测 CONNECT 隧道 `{connects:1}`。
- 修复：真 fetch 路径上，有 undici 就翻成 `ProxyAgent` dispatcher；没有就用 `node:http/https` 兜底——
  http 目标绝对形式转发、https 目标先 CONNECT 再 TLS，带代理鉴权与 abort 穿透。stub fetch 不受影响。

### P2-61 短 Key 掩码等于没掩 + CLI 自造掩码绕过守卫
- CLI 用 `key.slice(0,8)…key.slice(-4)`：12 位键露 10 位，重叠合并即可还原全键；
  `maskKey` 的守卫 `length <= head+tail` 也只藏 2 位。
- 实测：旧 `fullRevealed:[true,true]`（`hms-abc123`/`hms-abcd1234` 均被还原）→
  新 CLI 报告 `{key:"**********"}` / `{key:"************"}`，`maskKey` 同口径。
- 修复：CLI 两处改用 `maskKey`；守卫收紧为 `length <= head+tail+2`（至少藏 3 位）。

### P2-62 跨实例清除被复活：B markSuccess 清掉的冷却，A 下一次 save 又写回来
- 清除墓碑只记在本实例内存 `cleared` Map 里，磁盘合并只认自己的墓碑；
  A 的 3s 内存缓存里还留着旧记录 → 整条复活，新实例读到还在冷却。
- 实测：旧 `{afterBsuccess_diskEmpty:true, resurrected:true, freshInstanceCoolingX:true}` →
  新 `{resurrected:false, freshInstanceCoolingX:false}`。
- 修复：墓碑落盘共享（`<health>.cleared.json`，24h 过期），load/save 都先读墓碑并按 `at` 过滤内存与磁盘记录。

### P3-53 usage 缓存对象按引用外泄 → 消费方就地写污染该账号后续所有读取
- 浅 spread 只护住 `plan`，`windows` 数组与元素仍是缓存内同一引用。
- 实测：旧 `{sameArrayRef:true, pollutedAfterMutation:true}` → 新 `{sameArrayRef:false, pollutedAfterMutation:false}`。
- 修复：`cloneUsage()` 深拷 windows 后交出。

### P3-54 并发闸按 providerId::limit 建键 → 改限额即分叉、双实例各建闸等于没闸
- 实测：旧 `{peakUpstreamInflight:5, configuredNewLimit:4, exceeded:true}`、
  双 provider `{total:8, peak:8, siteWideExceeded:true}` → 新 `{peak:4, exceeded:false}`、`{total:8, peak:4, siteWideExceeded:false}`。
- 修复：闸键改为 `site::${BASE}`（同站点共享一把），限额变大时 `gate.setLimit(n)` 就地扩容，不新建闸。

### P3-55 retry-after 裸 Number() 把 60s 兜底打成 1s 重试风暴
- `Number(true)=1`、`Number([45])=45`；HTTP-date 形式的 `Retry-After` 被 `Number()` 打成 NaN。
- 实测：旧 `true→"1"`、`[45]→"45"`、HTTP-date→NaN → 新 `true→"60"`（quota 兜底）、`[45]→"60"`、
  HTTP-date→`"119.8"`（真实剩余秒数）；session 类 `true→"2"`。
- 修复：`retryRawOf` 先定型（有限 number / 非空白数字串）再转换，字符串走 `Date.parse` 换算成秒。

### P3-56 CR-only SSE 被空转看门狗误杀
- `noteFrame` 只按 `\n` 切帧：上游用 `\r` 分行时 pending 永远找不到换行 → 帧数停在半路、
  `stream_idle_timeout` 504 误杀健康流。
- 实测：旧 LF `{frames:13, sawDone:true}` vs CR `{frames:7, sawDone:false, err:stream_idle_timeout/504}` →
  新 LF/CRLF/CR 三种均 `{frames:13, sawDone:true, err:null}`。
- 修复：切帧前把 `\r\n?` 归一为 `\n`，pending 超 64KiB 截断兜底。

### P3-57 chat 200 + JSON 错误信封原样透传，还给坏 Key 记 success
- 上游把 `session_expired` / 额度耗尽装在 HTTP 200 里时，relay 直接透传：宿主当成功、
  健康账本记 success，坏 Key 不会被换掉。
- 实测：旧 `{status:200, signIn:null, ledger:[["success","hms-veri"]]}` →
  新 `{status:401, signIn:"expired", ledger:[]}`；额度类信封 → 429；正常 200 正文原样保留。
- 修复：chat 的 JSON 响应先限量预读，识别错误信封后按 401/429/502 翻译（401 带 `signIn:"expired"`），
  无信封则把读到的 body 原样包回，成功尾段统一改用预读后的响应。

### P3-61 注入假时钟时 stale 窗口仍用真实 Date.now
- `getStale` 用闭包 `now`，而 `usageStore.set` 不传 `at`（写真实时刻）→ 假时钟下 stale 判定口径分裂。
- 实测：旧 `{fakeElapsedMin:31, staleWindowMin:30, r2limit:100, staleReturnedBeyondWindow:true}` →
  新 `{r2error:"请求失败：upstream down", r2limit:null, staleReturnedBeyondWindow:false}`。
- 修复：`getStale(key, nowMs)` 支持显式时钟，usage 五处调用与写入都传注入的 `now()`。

### P3-63 全部 Key 校验失败仍退出 0
- 实测：旧 `exit=0, written=0, statuses=invalid` → 新 `exit=1, written=0, report.failed=1`。
- 修复：有输入、全无效、零写入 → `process.exitCode=1`；报告新增 `failed` 计数。退出码纪律不变（坏 JSON 1 / 未知选项 2 / 无输入 2）。

### P3-64 doctor 硬编码 homedir，与池子/CLI 的路径派生链不一致
- 池子认 `MAGPIE_AUTH_FILE`，doctor 只认 `~/.config`：同一台机器 doctor 报「登录态文件不存在」而池子实际读到 key。
- 实测：旧 `exit=1` + `[bad] 登录态文件` + `[info] 账号池: 只有 1 个账号`（实际 2 把）→
  新 `✓ 登录态：2 个 hms 账号` / `✓ 账号池：2 把全部健康`；0 条目另有独立文案「没有 hms 账号」。
- 修复：`MAGPIE_AUTH_FILE → XDG_CONFIG_HOME → homedir` 同一派生链，健康账本同源。

### P3-65 doctor 额度头裸 Number()：空头编成「0/0 全耗尽」、坏头编成「上游异常」
- 实测：`{missing: Number→0/finite→true, numberOrNull→null}`、`{empty: 0→null}`、`{garbage: NaN/finite→false→null}`、`{valid:"42"→42}`。
- 修复：三处改 `numberOrNull`；200 但无额度头单独走 `[info] 上游未提供额度头（x-quota-*）`，不再误诊。

### P3-66 --provider 不校验形状、单横线值被当成合法值
- 实测：旧 `--provider "Bad ID!"` → `exit=0` 且写出 `Bad ID!#…` 账号；`--provider -x` 被当值吞掉。
  新：非法 provider（含空格/大写/单字符/超 41 位/首位横线）一律 `exit=2` 零写盘；单横线值 `exit=2`。
- 修复：`parseArgs` 用 `PROVIDER_ID_RE` 校验，值守卫从 `startsWith("--")` 收紧为 `startsWith("-")`。

## 1.4.21（2026-12-12）— 第十八轮自检：取消穿透 / 观测隔离 / 目录数据完整性

新角度专审「请求被取消或观测出错时，主链路会不会被带坏」+「上游/宿主给的坏数据会不会污染共享目录」。
共修 3×P2 + 3×P3，全部带可复现 before/after；新增 `tests/round18.test.mjs` 10 例，全套 **144/144**。

### P2-46 宿主取消额度轮询 → 5s 负缓存被「已取消」污染
- `usage()` 的 catch 无 abort 分支：宿主关卡片/切页触发 abort → `usageError("已取消")` 被 `rememberFail` 钉进 5s 负缓存，
  期间**正常**调用直接命中这份错误，零上游请求。`models` 的 P3-33 早已修，`usage` 是漏掉的孪生。
- 实测：旧 `{r1.error:"已取消", r2.error:"已取消", calls:1}` → 新 `{r1.error:"已取消", r2.windows[0].limit:100, calls:2}`。
- 修复：内外两层 catch 都先判 `callSignal?.aborted || isAbort(e)`，有 stale 用 stale，否则返回 `signIn:"kept"` 且**不写负缓存**。

### P2-47 合并模型表把 live 条目嵌套对象按引用外泄 → 宿主就地写污染进程级缓存
- `mergeModelTables` 有 base 分支只深拷 `limit`，`capabilities/modalities/cost` 仍是缓存内同一引用（P3-34 的 copyEntry 纪律只覆盖了静态表与无 base 分支）。
- 实测：改一次返回表 → 旧 `{cap:false, mod:["text","image","audio"], cost:99}` 且缓存命中条目 `toolcall:false` 被持久污染；
  新 `{cap:true, mod:["text","image"], cost:0}`、缓存 `toolcall:true` 完好。
- 修复：base 分支与旧形态 prevMap 分支都走 `copyEntry()` 整条深拷。

### P2-48 响应体读取不认取消信号：body 挂住时请求永不收敛、连接被占死
- 第十七轮加了限量与失败上报，但 `readBodyLimited` 只 `await reader.read()`：响应头已到、body 挂住时，
  外部 abort 与 `timeoutMs` 都穿不透读取器；relay 的 10s race 落定后对 **locked** body 调 `cancel()` 必然失败。
- 实测：旧 `{result:"hung after 150ms", cancelled:false, locked:true}` → 新 `{result:"AbortError", cancelled:true, locked:false}`；
  仅靠 `timeoutMs:60` 也在 ~60ms 收敛并 cancel。
- 修复：helper 接 `signal`，`Promise.race([reader.read(), aborted])`，abort 时取消 **reader**（非 locked body）、
  `finally` 里摘监听 + `releaseLock()`；`getReader()` 抛（body 已锁）返回 `readError` 而非崩；
  relay 错误体改用 `timeoutSignal(10_000, signal)` 交给同一 helper，删掉对 locked body 的 cancel。

### P3-47 自定义计时 sink 抛错会把成功 body 变成错误流
- `timing.finish()` 直接调 `sink(...)`：宿主/诊断注入的 sink 抛错 → `tapStream` 的 flush 抛 → 整条响应变错误。
- 实测：旧 `{result:"sink failed"}`（正文 hello 丢失）→ 新 `{result:"hello"}`；同步抛与返回 rejected Promise 两种都已隔离。

### P3-48 modelEntry 裸 Number() 把坏形状打成 1 token 上下文
- `Math.max(1, Number(v) || …)`：`context_length:-5` → 1、`true` → 1、`max_output_tokens:[7]` → output 7。
  宿主据此认为窗口只有 1 token，提前压缩/拒绝长输入。
- 实测：旧 `{neg:{context:1}, bool:{context:1}, arr:{output:7}}` → 新全部回退 `{context:198000, output:64000}`；
  合法数字串 `"32000"` 仍正确采纳。
- 修复：`positiveNum`/`nonNegNum` 只认有限 number 与非空白数字串，按语义过滤（与 P1-1「先定型再转换」同族）。

### P3-49 旧形态 prevMap 缺原型名守卫 → 返回表原型被改写
- `merged["__proto__"]` 经原型链恒 truthy，旧守卫拦不住；`parseModelList` 与新形态 id 列表都已跳过原型名，唯独这里漏。
- 实测：旧 `{polluted:true, inherited:true, ownKeys:[]}` → 新 `{polluted:false, inherited:false, keys:[]}`。
- 修复：跳过 `__proto__/constructor/prototype`，并改用 `hasOwnProperty` 判存在。

### P3-50 usage 注入时钟口径不一致（测试/诊断面）
- 负缓存用 `opts.now()`，新鲜度却用 `createTtlCache` 内部真实 `Date.now`：注入假时钟推进 60s 后仍命中旧值。
- 实测：旧 `{hit:1, upstream:1}` → 新 `upstream:2`（按假时钟正确刷新）。
- 修复：新增 `SHARED.at` 记录上次成功时刻，新鲜度与负缓存共用同一个 `now()`；`resetUsageCache()` 一并清理。

### 未计入缺陷（已核对，避免误报）
- `apiFetch`/`relay` 对 `"DIRECT"` 大小写的差异：`index.readOptions` 已统一归一成 `"direct"`，
  生产各调用点（usage/models/verify/import 显式归一，relay 内部处理）均不可达该差异，故不改。
- `auth.mjs` 全量复核未发现新缺陷。


## 1.4.20（2026-12-12）— 第十七轮自检：响应体读取路径专项

新角度专审「上游响应体怎么读」这一层：`http.apiFetch` 的小请求读取 + `relay.createFetch` 的错误体读取 +
错误信封解析。共修 1×P2 数据级 + 2×P2 + 3×P3，全部带回车可复现的 before/after。

### P2-40 200 响应 body 断流被吞成「成功但空数据」
- `apiFetch` 旧写法 `await response.text().catch(() => "")`：上游发一半就断连时返回 `text=""`、`data=null`，
  函数**正常 resolve**，调用方拿到一个 200 的空结果。
- 实测（ReadableStream 发首段后 `error()`）：旧版 `{threw:false, status:200, data:null, textLen:0}`。
- 影响：`/models` 目录刷新拿到空表仍会当成功缓存；额度探测拿到空 body 走 `buildUsage(null)` 得到空窗口——
  全链路静默降级，无任何错误信号。
- 修复：新增 `readBodyLimited()`（reader 直读 + 限量 + 失败上报），200 读取失败抛 `ApiError(status:0)`。

### P2-41 小请求 body 无体积上限
- 旧版 `response.text()` 全量物化：实测 8 MiB body 原样吃进内存（`textLen:8388608`）。
- 修复：`MAX_BODY_BYTES = 4 MiB`；按 `content-length` 预检 + reader 累计字节双闸，超限 `cancel()` 上游流并按失败抛出。

### P2-45 relay 错误体读取无上限、超时不 cancel
- 旧版 `res.text().catch(() => "")` 配 10s `Promise.race`：超时分支只是让 race 落定，**上游流仍在被读**。
- A/B 实测（同一假上游持续吐 64 KiB 块直到 6 MiB）：旧版拉取 **6,295,296 字节**、`cancelled:false`；
  新版拉取 **327,880 字节**后 `cancel()`、`cancelled:true`。10s 内可被灌进数 GB。
- 修复：错误体走同一 `readBodyLimited(res, ERROR_BODY_MAX_BYTES=256 KiB)`；超时分支显式 `res.body.cancel()`；
  读取失败/截断在错误上打 `bodyReadFailed:true`。

### P2-44 错误体读不到时丢掉上游分类信息且不告知
- 旧版错误体读取失败 → `text=""` → `parsed=null` → `translateError` 只看到 `HTTP 429`，`isQuotaExhaustedText("")`
  为假、`session_limit` 判据也拿不到 → 额度耗尽/槽位满全部退化成通用 429。
- 实测：`apiFetch` 429 + 断流 → 旧版 `{status:429, message:"上游返回 HTTP 429"}`；新版
  `{status:429, bodyReadFailed:true, message:"上游返回 HTTP 429（响应体读取失败，分类信息不可用）"}`。
- 修复：`apiFetch` 与 relay 双处标注 `bodyReadFailed`，文案明示分类不可用（不是空字符串冒充正常文案）。

### P3-42 parseJson 不容 UTF-8 BOM
- 上游偶发带 BOM 的 JSON：`JSON.parse` 直接抛，错误体 `code`/`message` 全丢。实测旧版 `parseJson("\uFEFF{…}")=null`。
- 修复：剥首字符 BOM（仅 U+FEFF）后再 parse；坏 JSON 仍返回 null。

### P3-43 数组信封错误体丢字段
- 上游错误体是 `[{error:{message,code}}]` 时，旧版 `body?.error` 为 undefined → message 退化成 `HTTP 401`、code 为空。
  实测旧版 `{message:"上游返回 HTTP 401", code:""}`；新版 `{message:"invalid_api_key", code:"invalid_api_key"}`。
- 修复：`apiErrorFromResponse` 与 relay 都先展开数组信封取首个对象元素；`error.body` 仍保留原始 payload。

### 复核无问题
- `timeoutSignal` 双路合成与监听器清理（1.4.9 修复在）、`isAbort`/`abortError` 语义、`redact` 五条规则、
  `numberOrNull` 守卫、`maskKey`/`maskTail` 边界、`errorResponse`/`jsonResponse` 头处理、`apiFetch` 的 proxy/dispatcher 透传。
- 覆盖缺口实测（脚本对全部 112 个 export 做真实引用扫描）：69 个零测试触达，其中 config.mjs 常量 45 个、
  其余为内部工具；本轮新增 `tests/http.test.mjs` 覆盖 http.mjs 9 个此前零覆盖的导出。

测试：+9（tests/http.test.mjs 全新文件），合计 **134/134 pass + CHECK PASS**。

## 1.4.19（2026-12-12）— 纠正 1.4.18 的两处交付缺陷

1.4.18 发布时带着两个真实缺陷，本轮实测复现并修复（1.4.18 的「125/125」当时并不成立）。

### P1-38 测试文件重复 import，整套 plugin.test.mjs 无法加载
- 1.4.18 新增用例时又写了一遍 `import { buildUsage, ... } from "../src/usage.mjs"`，与文件第 9 行原有导入冲突。
- 实测：`node --test tests/plugin.test.mjs` → `SyntaxError: Identifier 'buildUsage' has already been declared`，整文件零用例执行；全量套件 `tests 63 / pass 62 / fail 1`（失败项就是该文件本身）。
- 修复：合并 usage/auth 的导入各一处。修复后全量 **125/125 pass**。

### P2-39 buildUsage 未守「极远未来」上限，直传 resetsAt 绕过防护
- 1.4.18 只在 `readQuota → normalizeReset` 里做了 400 天上限；`buildUsage` 仅校验 `> now`。
- 实测：`buildUsage({limit:100,used:10,resetsAt:1e15}).windows[0].resetsAt` → `1000000000000000`（公元 33658 年）原样交给宿主；调用方直传（exhaustedUsage / 宿主自带 quota）完全绕过防护。
- 修复：提取共享常量 `RESET_MAX_AHEAD_MS`，`buildUsage` 用同一区间 `(now, now+400天]` 校验，越界兜底次日 UTC 零点。

### 测试自身口径纠正
- `buildUsage` 的 window 不含 `remaining` 字段（只有 display 里的剩余文案），原断言 `win.remaining === 0` 属误判，改为断言 display 全文。
- `quotaFromHeaders` 三字段全无效时整体返回 `null`，原断言 `r3?.limit === null` 实际拿到 undefined，改为断言整体 null，并补「另一字段有效时 limit 为 null」的用例。
- P2-35 补端到端断言：假上游回 `x-quota-reset: "3600"`（旧版当 1970 年）→ 窗口 resetsAt 必须等于次日 UTC 零点且在未来。

验证：**125/125 pass + CHECK PASS**（真实输出，非估计）。

## 1.4.18（2026-12-12）— 第十六轮自检：额度解析专项

新角度专审 `src/usage.mjs` + `src/auth.mjs` 的配额/重置时间解析。修复 1×P2 + 2×P3。

### P2-35 resetsAt 无有效性校验，接受过去/极远未来时间
- `readQuota` 的 reset 解析只在 `num()` 返回 null 时才走 `Date.parse`，两条分支都没有「必须 > now」校验。
- 相对秒 `"3600"` → 3600000ms（1970年）、负数 `"-5"` → -5000（1969年）、超大值 `"1e15"` → 公元 33658 年全部原样进入 window。
- `buildUsage` 用 `??` 只在 null/undefined 时兜底 `nextUtcMidnight`，任何被解析出的异常时间戳都绕过兜底。
- 影响：宿主按 resetsAt 判定重置——过去时间让已耗尽账号被当「已重置」提前放行，极远未来让账号永不重置。
- 修复：提取 `normalizeReset(raw, nowMs)`，与 `key-health.toMs` 同口径；拒绝 ≤now、≤0、NaN、Infinity；超远未来（>400天）兜底次日零点；`buildUsage` 二次校验 `resetsAt > now`。

### P3-36 负 limit/used/remaining 原样进展示文案
- `buildUsage` 对负数无钳位：`{limit:-100, used:50, remaining:-150}` → display `"50 / -100 tokens · -150 tokens left"`。
- 修复：`clampNonNeg()` 将负数/NaN/Infinity 归一为 null 或 0。

### P3-37 quotaFromHeaders 普通对象 fallback 大小写敏感
- `headers[name]` 对 `{"X-QUOTA-LIMIT":"100"}` 返回 undefined（键名大写），而 Headers 实例正常。
- 另：重复同名头合并出 `"100, 200"` 经 `numberOrNull` 去逗号得 NaN→null，该字段被丢弃（正确行为，但之前无覆盖）。
- 修复：`headerGet()` 对普通对象做大小写不敏感遍历。

### 复核无问题
- `numberOrNull`（http.mjs）：`50%`/`Infinity`/`NaN`/空白/布尔/数组一律 null，千分位逗号正确处理。
- `limit=0` 除零：truthy 判断 `limit ?` 为 false，无除零。
- `nextUtcMidnight`：`Date.UTC` 算 UTC 日界，跨月/跨年正确。
- `exhaustedUsage`、error envelope、key-health.toMs/cap 逻辑自洽。

测试：+3，合计 **125/125 pass + CHECK PASS**。

## 1.4.17（2026-12-12）— 第十五轮自检：配置收口 + 宿主契约 + 模型目录

新角度审 index.mjs 的 options/工具钩子契约、src/models.mjs 的目录合并与冻结对象，复验 http.mjs / auth.mjs / relay.mjs 后半段 / limit.mjs / timing.mjs。修复 1 个 P2 + 6 个 P3。

### P2-28 `options: null` 让整个供应商不加载
- `HundredMillionSeekPlugin(input, options)` 只有 `options = {}` 默认值，`null` 不走默认 → `readOptions(null)` 读 `raw.providerId` 抛 `TypeError: Cannot read properties of null`，工厂 promise reject，宿主拿不到 config/auth/provider 三个 hook。
- 修复：`readOptions` 先把 `null`/数组/标量归一成 `{}`；回归断言 `readOptions(null|42|"x"|[])` 与默认值深相等，且 `HundredMillionSeekPlugin({}, null)` 不再 reject。

### P3-29 providerId 大小写归一顺序反了
- 先跑 `PROVIDER_ID_RE`（只许小写）再 `toLowerCase()` → `"HMS2"` / `"Hms-Free"` 校验失败 → 静默回退默认 id，用户配的 provider id 完全不生效。
- 修复：先 trim+toLowerCase 再校验。实测 `"HMS2" → "hms2"`、`" Hms-Free " → "hms-free"`。

### P3-30 proxy `"DIRECT"` 被当成代理 URL
- 只认精确小写 `"direct"`；大写/混合大小写原样写进 `reqInit.proxy`，Bun 下全量请求走非法代理。
- 修复：trim 后忽略大小写比较；代理 URL 原样保留（不改大小写）。

### P3-31 布尔选项三套口径
- `liveModelList`/`keyFailover` 用 `!== false`、`debugTiming` 用 `=== true` → `"false"`、0 仍为开，`"true"`、1 仍为关。
- 修复：统一 `boolOpt()` 接受真布尔与 `"true"/"false"/"1"/"0"/"on"/"off"/"yes"/"no"`。

### P3-32 宿主传来的模型 id 列表被当字符表
- 本机 providers.json 实测 `hms.models = "deepseek-v4.1-flash-free"`（字符串）、`pickedFrom = [id,...]`（数组）。`mergeModelTables` 第三参按「id→条目对象」`Object.entries`，字符串被拆成 `"0"/"1"/…` 字符键 → 用户挑选/新增的模型 id 永远不并入，宿主选了目录里没有的模型。
- 修复：第三参兼容三种形态；字符串/数组按 id 列表处理，未知 chat 模型补 `modelEntry(id)`，judge 模型仍绝不进 chat 表。

### P3-33 宿主取消模型表刷新被记成上游故障
- 取消 → `fetchModelTable` 吞掉 abort 返回 null → 照样写 30s 失败退避 → 紧接着的正常刷新被跳过。A/B 实测：旧版「取消+正常」只打 1 次上游（第二次被退避吞掉），新版打 2 次。

### P3-34 冻结条目外泄给宿主
- `STATIC_TABLE` 内层 `Object.freeze`，`staticModelTable()` 只浅拷贝外层、`mergeModelTables` 又原样透传 → `cfg.provider.hms.models[id]` 与 `models()[id]` 是同一个冻结对象，宿主就地写即 `TypeError`。
- 修复：`copyEntry()` 逐层拷贝 limit/cost/modalities/capabilities，静态表与合并结果都交出可写副本；静态表本体仍冻结。

### 复核无问题
http.mjs（ApiError/脱敏/timeoutSignal/apiFetch）、auth.mjs（verify 429/retryable/apiKeyOf）、relay.mjs 后半段（槽位释放/401 换号/429 三分支/503 退避/idleGuard）、limit.mjs（FIFO/overCommit/releaseOnEnd）、timing.mjs、package.json magpie 元数据。面 A 无 tools 钩子（status/quota/key 一类本插件不存在）。

测试：+5，合计 **122/122 pass + CHECK PASS**。

## 1.4.16（2026-12-12）— 第十四轮自检：连接池 + 缓存层 + 压测脚本

全面复检 src/pool.mjs、src/cache.mjs、src/bulk-import.mjs、src/usage.mjs、src/relay.mjs、scripts/bench-*.mjs、scripts/loadtest-gateway.mjs，修复 2 个 P3 + 3 个 P2 缺陷（其中 P2-25 属数据破坏级）。

### P3-23 pool.mjs Node ESM 连接池永远建不起来
- `getUpstreamDispatcher()` 在 Node ESM（`typeof require === "undefined"`）下同步失败，但把 `poolProbed = true`。
- `ensureUpstreamDispatcher()` 第一行 `if (poolProbed) return cachedPool` → 直接返回 undefined，异步 `import("undici")` 永远不执行。
- A/B 实测（同一临时目录 + undici 可解析）：旧版 `after ensure = undefined → enabled=false`；新版 `after ensure = agent → enabled=true`。
- 修复：拆成 `syncProbed` / `asyncProbed` 两个独立标志，同步失败不阻止异步再试；`ensureUpstreamDispatcher(importer)` 留出可注入的 import 口给回归测试。

### P3-24 cache.mjs getStale staleMs=0 语义反转
- `if (staleMs && now() - entry.at > staleMs) return null`：staleMs=0 时 `0 && ...` 为 falsy，跳过 return null → 返回旧值。
- 语义应为「staleMs=0 = 不开启 stale 兜底」，实际变成「永久兜底」。
- A/B 实测：旧版 `getStale(staleMs=0) = "v"`；新版 `= null`。
- 修复：改为 `if (!staleMs || now() - entry.at > staleMs) return null`。

### P2-25 bench-keys.mjs 压测直接读写生产账号健康账本（数据破坏）
- `createKeyPool("hms")` 不传 `healthFile` → key-health 默认 `~/.config/magpie/100milionseek-health.json`（persist 默认开），且 `pool.health` 交给了 `createFetch`。
- 于是压测的每个 429/401 都把真号写进冷却（quota 到次日 UTC 0 点、auth 6h），而**任一 200 走 markSuccess 会删掉该号真实的冷却记录**。
- 实测机制：`markFailure(k,'quota',{resetAt:+1h})` → `isCooling=true`；随后 `markSuccess(k)` → 账本 `[]`、`isCooling=false`。脚本自己文档推荐的 `--n 24 --inflight 0` 就能把 18 把真号写成冷却，或抹掉已有冷却。
- 修复：`healthFile` 强制落到 `tmpdir()/hms-bench-health-<pid>.json` 并在横幅打印；读 Key 与 key-pool 同源（`MAGPIE_AUTH_FILE`）；auth 读取加 try/catch（坏 JSON 不再抛栈）。

### P2-26 bench-distinct.mjs 空池崩进程 / 半截响应挂死 / 参数不校验
- `keys[i % keys.length]` 空池 → `undefined`，回调里 `key.slice(-4)` 抛 TypeError（uncaught，exit 1）。
- 只监听 `res 'end'`：上游发完响应头就断时不 end 也不把错误交给 req → Promise 永不 settle，keepAlive agent 吊着事件循环。
- `--mode` 不校验：`pinnedd` 静默按 spread 跑，两臂同模式，对照实验结论作废；`port: 443` 写死且只用 https，BASE 带端口/http 时打错地址。
- 修复：`--mode` 白名单 + 空池/spread 单 Key 守卫；补 `res 'error'`/`'aborted'` 与一次性 settle 守卫；端口/协议按 URL 解析；`--n/--stagger` 整数校验；退出码按成功数给出。

### P2-27 loadtest-gateway.mjs `--n 0` 零请求假绿
- `N = Number(argOf("--n","8"))` 无下限：`--n 0` → rows=[] → `ok===N` 即 `0===0` → exit 0「合计 0/0 成功」；`--n 1e9` 一次性物化十亿 Promise 直接 OOM。
- 修复：`--n` 限 1..64、`--port` 限 1..65535，非法即 exit 2 并给出提示。

### 复核无问题的模块
- bulk-import.mjs：解析/去重/截断/脱敏/标签提取全部正确。
- usage.mjs：缓存键隔离/TTL/negative-cache/coalesce/stale 兜底正确。
- relay.mjs：候选遍历/401/429 三分支/503 重试/session 退避 `ci--` 数学正确。
- cache.mjs singleflight：settle 幂等 + 死 promise 防护正确。

测试：+3（P3-23 用注入 importer 证明异步 import 真被执行且只执行一次；P3-24 staleMs=0/超窗/窗内三态；P2-25~27 三个脚本的隔离与校验守卫），合计 **117/117 pass** + CHECK PASS。

## 1.4.15（2026-12-12）— 第十三轮发布复核补充

- 修正 package.json 的 test 命令与 README：CLI VM 回归需 `--experimental-vm-modules`，默认测试入口现在带 flag；漏 flag 时测试给出明确纠正命令。README 用例数更新为 114。
- doctor 响应流补 `error` 收尾，与 end/close 共用一次性 settle，避免响应错误成为未处理事件。
- 全量测试 114/114 + CHECK PASS。

## 1.4.14（2026-12-12）— 第十三轮自检：CLI 批量导入四项数据安全隐患 + doctor 探针永久挂死

新角度审计 CLI 通道（cli/import-keys.mjs）与 scripts/doctor.mjs HTTP 探针，子代理只读审计发现、主会话逐行复核确认，5 个真实缺陷全部修复。

### P1-19 CLI --reset 会覆盖「明确保留」的主账号
- `primaryFree = !next[provider] || opt.reset`：--reset 时 retryable 抖动号被保留在主键 `hms` 后，`|| opt.reset` 仍判定主键空闲，第一个新 Key 直接覆盖被保留账号 —— 报告显示 KEEP 但账号实际被替换。
- 修复：`primaryFree = !next[provider]`（主键被占一律走 `hms#slot`）。

### P1-20 CLI 读坏登录态静默吞成 {} → 整文件被覆盖
- `readAuthFile` 把读取失败/坏 JSON/非对象一律吞成 `{}`，后续写入以 `{...authFile}` 为底 → **其他所有 provider 的登录态被一并抹掉**，退出码还是 0。
- 修复：读取失败/坏 JSON/非对象分别抛错终止（exit 1），绝不写盘覆盖；文件不存在仍按空对象首导。

### P2-21 CLI 等号形式选项空值不校验
- `--config=`（空值）静默回落默认真实路径；`--config=--dry-run` 会把 flag 当路径真写盘（空格形式早已校验，等号形式漏了）。
- 修复：`--provider=` / `--config=` / `--proxy=` 等号形式与空格形式同一校验：空值/后接 flag → exit 2。

### P2-22 CLI 未知选项静默忽略
- `--dryrun`（拼错）不报错，dryRun 保持 false → 用户以为只预览，实际已写盘。
- 修复：任何未知 `-`/`--` 选项 → exit 2 并提示 --help。

### P2-18 doctor HTTP 探针在上游半关闭时永久挂死
- `httpRequest` 只监听 `res 'end'`：上游声明 content-length 后发部分 body 再 FIN（半关闭），Node 不触发 end、req error 也不响 → Promise 永不落定，整条 doctor 命令卡死。
- 修复：统一 resSettler，end 之前先到 close = 截断 → reject 明确错误；正常 end 路径不变。doctor.mjs 同时导出 httpRequest + main 守卫（测试可导入不联网）。

测试：新增 tests/cli.test.mjs 9 例（vm 执行真实 CLI 源码，fs/verify 全 mock）+ tests/doctor.test.mjs 2 例（本地服务器半关闭截断），合计 **114/114 pass** + CHECK PASS。before/after：CLI 旧源码 7/9 fail（覆盖/吞错/空值/未知选项全复现）；doctor 摘掉 close 收尾 → PENDING 复现挂死。

## 1.4.13（2026-12-12）— 第十二轮自检：Key 池 summary 虚报冷却 + TTL 假时钟失效

新角度逐行复核 key-pool.mjs（Key 池/候选排序）、key-health.mjs（健康账本）、timing.mjs（打点/流 tap）、config.mjs（常量表），103/103 测试绿 + CHECK PASS。

- **summary() 把池外死号的冷却算进「池 N/N 可用」（P3 显示虚低）**：`cooling: Math.min(snap.cooling, all.length)` 拿的是**账本全量**冷却数——用户删除账号后，账本里该号的冷却记录还会留到到期（auth 冷却长达 6h），Math.min 只是钳位不是交集。结果：池内全健康却显示「池 2/3 可用」。改为按「池内 Key ∩ 冷却账本」逐把 `health.isCooling` 统计。
- **allKeys() TTL 用真实 Date.now，opts.now 假时钟无效（P3 可测性/口径分裂）**：opts.now 只传给了 health，池缓存自己用 Date.now——注入假时钟的调用方（测试/诊断）对池 TTL 完全失控。改为 `const clock = opts.now || Date.now` 与 health 同源。
- **回归测试 +2（before/after 实证）**：①池外死号 auth 冷却进账本，summary.cooling 必须 0（旧版 1≠0 失败）、池内一把真冷却必须 1（旧版 2）；②假时钟 ttlMs=1000，TTL 内不重读、TTL 过后必须看到新号（旧版假时钟无效 → 永远 1，1≠2 失败）。
- 复核无问题：key-health merge-on-save+tombstone+唯一 tmp+3s RELOAD+quota 封顶次日零点；timing 关闭零开销/首 chunk 只记一次/tapStream locked 回退；config KEY_RE/CLAMP/CHAT_ENDPOINT_RE/ICON 与 README 一致。

## 1.4.12（2026-12-12）— 第十一轮自检补漏：import 路径 proxy 退化修复 + 源码级守卫

1.4.11 修了 `usageFor`/`providerHook.models` 两处 `opts.proxy || undefined`，复核时遗漏了第三处 `authHook.import` 的 `proxyOpt`（index.mjs L337）。本轮补上，并加源码级守卫防再漏。101/101 测试绿 + CHECK PASS。

- **import 路径 proxy 空串退化（P3 口径一致性，1.4.11 漏网补修）**：`authHook.import` 里 `const proxyOpt = opts.proxy === "direct" ? false : opts.proxy || undefined;`，空串 proxy 时退化为 undefined，与 fetchFor/usageFor/models 三处已统一口径不一致。改为 `: opts.proxy`，四处 proxy 透传全部对齐。
- **源码级回归守卫 +1**：断言 index.mjs 源码不再出现 `opts.proxy || undefined`（正则全文件扫描），从机制上杜绝同类遗漏。

## 1.4.11（2026-12-11）— 第十一轮自检：index.mjs proxy 空串退化修复

新角度逐行复核 index.mjs（插件入口 439 行）、usage.mjs（额度查询 232 行）、limit.mjs（并发闸 190 行），101/101 测试绿 + CHECK PASS。

- **index.mjs proxy 空串退化为 undefined（P3 口径一致性）**：`usageFor` 与 `providerHook.models` 两处写 `opts.proxy === "direct" ? false : opts.proxy || undefined`，当 `opts.proxy` 为 `""`（空串，语义「跟随环境变量」）时，`"" || undefined` 求值 `undefined`，与 `fetchFor` 直接传 `opts.proxy` 的口径不一致。下游 relay 对 `undefined` 走 `delete reqInit.proxy`（功能等价于跟随 env），但对 `false` 走 `reqInit.proxy = false`（强制直连），空串本应走 else 分支保留空串让 relay 自行 delete。去掉多余的 `|| undefined` fallback，三处 proxy 透传口径统一。
- **proxy 空串不退化回归测试 +1**：断言 `readOptions({proxy:""})` 产出空串，且 `opts.proxy === "direct" ? false : opts.proxy` 结果为 `""` 而非 `undefined`。
- 复核无问题：usage.mjs coalesced fn 外计数（1.4.8 修复确认）/ rememberFail 5s 负缓存 / exhaustedUsage 兜底 / buildUsage 三字段契约；limit.mjs overCommit active 配对 / pump abort 前置检查 / releaseOnEnd done 幂等 + maxHoldMs 弃读兜底。

## 1.4.10（2026-12-11）— 第十轮自检：models coalesced 死统计修复（usage 同款孪生）

新角度逐行复核 relay.mjs（转发核心 784 行）、bulk-import.mjs（批量导入）、models.mjs（模型表合并），100/100 测试绿 + CHECK PASS。

- **models `coalesced` 恒 0 假统计（P2 观测缺陷，1.4.8 usage 同款孪生）**：`cachedModelTable` 把 `if (already) modelTableStats.coalesced += 1` 放在 singleflight 的 fn **内部**，但 singleflight 只对**首个**调用者执行 fn（其余并发者直接拿现有 promise，fn 不跑）。首个调用者 `already=false` → 计数永不增，`modelTableStats.coalesced` 恒 0，诊断里「模型表并发合并次数」永远 0。1.4.8 修了 usage 的这一处，models 的同款当时漏网。把计数移到 fn **外**（already 判定后、singleflight 前），每个加入现有 inflight 的调用者各计一次；顺带删冗余的 `modelInflight.size > 0 &&`（has 已蕴含）。
- **models singleflight 并发回归测试 +1**：扣住上游让 5 个并发 `cachedModelTable()` 全挂同一 inflight，断言上游只打 1 次 / `coalesced===4` / 5 个都拿到模型表。**before/after 实证**：还原旧接线该测试失败（actual 0 ≠ expected 4），修复后通过。
- 复核无问题：relay 重试环各路径 dropSlot 无泄漏、闸槽位成功挂流结束/失败立刻放、idleGuard 行缓冲拆帧续期、duplex 按 body 形态补、dropToolsFromBody 异常回退原 body、translateError 三处额度口径统一；bulk-import 全局抓取/尾分隔符剥离/去重/上限截断/脱敏诊断；models 原型名 id 跳过/judge 硬过滤/merge 优先级（用户>在线>静态）/失败 30s 退避/proxy 透传。

## 1.4.9（2026-12-11）— 第九轮自检：timeoutSignal 手工合成监听器泄漏修复

新角度逐行复核此前未深审的基础层 http.mjs（apiFetch/timeoutSignal/redact/errorText/numberOrNull）、cache-key.mjs（指纹）、pool.mjs（连接池），99/99 测试绿 + CHECK PASS。

- **timeoutSignal 手工合成 abort 监听器泄漏（P2 内存）**：`AbortSignal.any` 缺失时的手工合成路径，给外部 `signal` 挂 `{once:true}` abort 监听，但**只在该 signal 自身 abort 时才摘**。请求正常完成（无 abort）时监听器永不释放——宿主若复用同一长寿 signal 跨多次请求，监听器逐个累积（EventTarget 内存增长 + 告警）。改为任一源 abort 即 `cleanup()` 摘掉双方监听；timer 必在 ms 后触发，借此把外部 signal 上的监听也摘掉，泄漏窗口从无限收敛到超时时长。
- **监听器泄漏回归测试 +1**：stub `AbortSignal.any=undefined` 逼手工路径，用 `events.getEventListeners` 断言 timer 触发后外部 signal 上 abort 监听数归 0。**before/after 实证**：还原旧接线该测试失败（actual 1 ≠ expected 0），修复后通过。
- 复核无问题：cache-key `keyFingerprint`=sha1→12 hex（48 bit，≤数百账号碰撞概率 ~1e-12，非安全用途足够）；pool.mjs 一次性探测（poolProbed 在 finally 置位，1.4.0 修复在）、pipelining:1 无队头阻塞、ESM require undefined 优雅降级；http numberOrNull 逗号/空白/布尔守卫、redact 五条规则 hms- 先行、apiErrorFromResponse 401/403 signIn=expired、apiFetch 小请求读全 body（非流式，正确）。

## 1.4.8（2026-12-11）— 第八轮自检：usage coalesced 死统计修复 + 测试假绿/恒真清理

新角度逐行复核两个主测试文件（plugin/limits）的假绿与恒真断言、usage singleflight 并发合并语义，98/98 测试绿 + CHECK PASS。

- **usage `coalesced` 恒 0 假统计（P2 观测缺陷）**：`createUsage` 把 `if (pending) usageStats.coalesced += 1` 放在 singleflight 的 fn **内部**，但 `singleflight`（cache.mjs）只对**首个**调用者执行 fn（其余并发调用者直接拿现有 promise，fn 根本不跑）。首个调用者 `pending=false` → 该计数永远不增，`usageStats.coalesced` 恒 0，doctor/诊断里「并发合并了几次」永远是 0，掩盖了真实发生的合并。把计数移到 fn **外**（`pending` 判定后、singleflight 调用前），每个加入现有 inflight 的调用者各计一次。
- **singleflight 并发回归测试 +1**：扣住上游让 5 个并发 `usage()` 全挂到同一 inflight，断言上游只打 1 次、`coalesced===4`、5 个调用者拿到同一份结果。**before/after 实证**：还原旧接线该测试失败（coalesced 0≠4），修复后通过。
- **uidOf 恒真断言清理（测试假绿）**：plugin.test.mjs 旧 `assert.equal(uidOf(KEY_A), uidOf(KEY_A))` 是恒真（自己等于自己，证明不了任何性质）。改为断言确定性（同 key 同 uid）、区分度（不同 key 不同 uid，账号去重靠它）、形态（hms- 前缀）、不含明文 key。
- 复核无问题：limits.test.mjs 全部真断言（闸峰值/换号顺序/超时值截获/clamp）；usage TTL/stale-while-error/负缓存/singleflight 成败都清 inflight（cache.mjs settle 双路）；readQuota 秒级 epoch×1000 与 ISO 兼容；buildUsage used 百分比口径；exhaustedUsage used=100 排队尾。

## 1.4.7（2026-12-11）— 第七轮自检：README 散文 import 纠偏补全 + check 防回归守卫

新角度复核 check.mjs 假绿风险、key-health 冷却语义、scripts 本机路径泄漏、loadtest 鉴权（实测），97/97 测试绿 + CHECK PASS。

- **README 散文 import 否认残留（1.4.6 纠偏补全）**：1.4.6 只改了 README options 表注释（:302），但「原理：为什么批量导入是独立 CLI」整节散文（:182/:194）仍写「Magpie 的 auth hook **没有** import 字段，宿主不会调用它」「绕过宿主没有批量 hook 的限制」——与契约 §P1.2 不符，且第一轮审计 :74 早已标记此矛盾却一直没修。整节重写为「批量导入：GUI 钩子 + CLI 双通道」，如实描述宿主支持 auth.import/importFrom、插件已实现 GUI 批量粘贴、CLI 是适合无 GUI/脚本化/旧宿主的另一条更快通道。
- **check.mjs 新增 §6 文档一致性守卫**：扫 README.md/index.mjs/cli 头注释，断言不再出现否认 import 钩子的措辞（`没有…import`/`无 import 字段`/`宿主无 import`/`不会调用它做批量`）。CHANGELOG/AUDIT 历史记录不扫（那里出现该措辞是正确的）。锁住 1.4.6/1.4.7 这类文档漂移，防止复发。
- 复核无问题（含实测反证）：key-health `COOLDOWN_MS.quota:0` 是哨兵值，`resolveUntil` 按 reset_at/次日零点算冷却、绝不拿 0 当时长；check.mjs §1-4 import 真实源码做真值断言（非假绿）；scripts 无 `C:\Users\` 硬编码（loadtest 用 127.0.0.1+端口参数、doctor/cli 用 homedir()）；**loadtest-gateway 不带 Authorization 实测仍 200**——网关信任 loopback，脚本未坏（先实测再下结论，不臆造）。

## 1.4.6（2026-12-11）— 第六轮自检：import 钩子文档纠偏 + 契约回归测试

新角度复核 config 常量/正则一致性、relay opts 解析、index readOptions 与 import 钩子，对照技能契约速查核实，97/97 测试绿 + CHECK PASS。

- **import 钩子文档纠偏（事实性错误）**：index.mjs 头注释、cli/import-keys.mjs 头注释、README options 表三处都写「Magpie 宿主没有 auth.import hook」——**与契约不符**。契约速查 §P1.2 明列 `import` / `importFrom` 为宿主私有 auth 字段（从本机/文件批量导入账号），插件 `authHook.import` 早已正确实现（success 顶层 key + failed 形态 + 去重）。改为如实描述：宿主支持该钩子（随版本漂移），GUI 批量粘贴可用，CLI 是另一条更快的批量通道。
- **import 契约回归测试 +1**：实例化插件工厂调 `auth.import`（verify:false 离线），断言三把合法 Key 去重后 success、key 在顶层（BUG#3 铁律：不能塞进 `{auth:{key}}`，否则宿主 keptAs 报 gave nothing to keep）、非法行 failed 带 error。锁住这条被文档误否认的真实能力。
- 复核无问题：config KEY_RE/KEY_GLOBAL_RE/key-pool KEY_RE 三处形态一致、CHAT_ENDPOINT_RE 正确剔 judge、DEFAULTS↔CLAMP 对齐；relay dropRules 已过滤非空字符串（`r.endsWith` 无抛错风险）、sessionRetry/busyRetry 等的空串陷阱由 index `clampInt` 在生产路径前置守卫（relay 宽解析仅 _internal 直调可达，非生产 bug）；readOptions 全部数字选项走 clampInt 空串回退；usage hook `{...base,plan}` 不就地改缓存对象；provider.models 无 key 回退静态表。

## 1.4.5（2026-12-11）— 第五轮自检：额度口径第三处统一 + 死代码清理

新角度逐行复核此前未深审的模块（pool/key-pool/cache/models/bulk-import/cli/timing/cache-key）与 relay 重试/故障转移环的槽位记账，96/96 测试绿 + CHECK PASS。

- **translateError 额度口径漂移（P1-4 第三处）**：relay 重试环与 usage 已在 1.4.4 统一到 `isQuotaExhaustedText`，但 `translateError` 的 `quotaExhausted` 仍是收紧前的宽正则（`exceeded|limit_reached`，无 rate 排除）。**单账号（无备用号）吃到「Rate limit exceeded」429** 会直接走 translateError，被冠上「账号每日额度已耗尽（余额不足）」前缀 → 宿主 failCredit 误判额度耗尽、错误路由。改用同一守卫，三处口径彻底一致。
- **死代码清理**：删 relay 里从未被调用的 `isTransient` / `suggestedWaitSec`。
- **debug 计时观测修正**：成功流式响应的 `tapStream` 此前未传 meta，计时行恒显示 `/ 0`；改传 `{path, status}`，debugTiming 输出真实路径与状态码。
- 复核无问题：cache TTL/LRU/singleflight、key-pool 健康排序/冷却兜底、pool 连接池探测、models 原型名守卫/judge 剔除/merge 优先级、bulk-import 全局抓取/去重/尾分隔符剥离、cli 原子写/时间戳备份/--reset 保留抖动号、relay 重试环各路径 dropSlot 无泄漏、timing/cache-key。
- 回归测试 +1：单账号 Rate limit 429 不冠额度耗尽前缀 / 真额度耗尽仍冠 broke 命中词。

## 1.4.4（2026-12-11）— 第四轮自检：请求构造 + 弃读放槽 + 额度口径统一

新角度逐行复核请求构造路径与宿主接线，95/95 测试绿 + CHECK PASS。

- **流式 body 缺 duplex（P2）**：Request input 的 body 是一次性流，`{...init}` 不会带上 Request 的 `duplex`，undici/Bun 发流必抛 TypeError「duplex option is required」。按 body 形态补 `duplex:"half"`（Request input 与 init 直传流都补；字符串 body 不补）。
- **弃读槽位永久泄漏（P2）**：`idleGuard`/`releaseOnEnd` 都是 pull 式——宿主丢掉 Response 既不读也不取消时，槽位永远不放（并发闸容量永久损失）。看门狗超时新增 `onIdle` 回调主动放槽（release 幂等）；`releaseOnEnd` 新增 `maxHoldMs` 兜底安全闸（createFetch 传 CHAT_TIMEOUT_MS），非 SSE 弃读 / 看门狗关闭时占槽也不超过请求自身超时预算。
- **usage 额度口径与 relay 漂移（P1-4 孪生）**：usage 的 `quotaLike` 仍是收紧前的宽正则（`exceeded|limit_reached`），`/models` 上「Rate limit exceeded」429 被误判日额度耗尽（used:100% 排队尾）。抽 `http.isQuotaExhaustedText` 单一守卫，relay 与 usage 共用（先排除 rate/rpm/waf/session/throttl/频率，再认额度措辞）。
- **重置时刻归一**：`exhaustedUsage`/`buildUsage` 缺 reset 时的兜底从 `now+24h` 改为**次日 UTC 零点**（站点按 UTC 日重置）；删 buildUsage 里未使用的 `span` 死变量。
- idleGuard 对 null body（204/HEAD）加守卫。
- 回归测试 +6：duplex 三态、弃读 SSE 放槽、releaseOnEnd maxHoldMs、usage 限流不误判、isQuotaExhaustedText 分档、resetsAt UTC 零点。

## 1.4.3（2026-12-11）— 第三轮自检：看门狗回归修复

复查 1.4.2 新代码引入的回归，89/89 测试绿 + CHECK PASS。

- **SSE 看门狗拆帧误杀（P2 回归）**：1.4.2 的 `idleGuard` 逐 chunk 正则匹配 `data:`，帧被 TCP 拆成两半（`…da` + `ta:…`）时两半都不匹配 → 健康慢流被误判空闲掐断。改为**行缓冲**：攒到完整行再判 `data:`，跨 chunk 拆帧正确续期；keepalive 注释行不续期（且不再靠陈旧缓冲误续期）；超长无换行时 pending 封顶 64K 防无界增长。
- **Request body 直接消费**：1.4.2 用 `reqInput.clone().body` 会 tee 出一条永不读的分支，把整个 body 缓冲在内存，且 body 已用时 clone 抛 TypeError。改为直接取 `reqInput.body`（fetch 语义本就消费它）。
- **陷阱 #95 补全**：`createFetch` 的 `maxInflight`/`queueMaxWaitMs` 空串/null 回退默认（`Number("")/Number(null)=0` 会静默关闸/零等待超发），与 `streamIdleMs` 同口径。
- 回归测试 +4：拆帧续期、data 后纯 keepalive 照样掐断、流式 body Request 透传、空串不关闸。

## 1.4.2（2026-12-11）— 全面审计修复版

两轮自检（39 项发现去重排序）后的修复合集。85/85 测试绿 + `scripts/check.mjs` 契约自检 PASS。

### 第一轮（P1×8 + P2×11）
- **P1-1 额度守卫**：`usage.num` / `auth.quotaNum` 不再被 `Number(null/""/false)=0` 骗过；缺 `x-quota-*` 头不再伪造 `0/0 tokens`。本轮统一为 `http.numberOrNull` 单一守卫（顺带认千分位串）。
- **P1 额度耗尽排序**：`daily_quota_exceeded` 的账号报 `used:100%`，路由排到队尾而不是当空号优先。
- **P1 失败缓存 5s**：额度探测失败不再缓存 60s（成功仍 60s 口径，失败 5s 快重试）。
- **P1 usage 契约**：`span` 改秒、`used` 百分比、`{plan,windows}` 形状对齐 magpie 契约；`callOpts.signal` 透传。
- **P1 429 换号措辞**：quota 429 错误体前缀「账号每日额度已耗尽（余额不足）」命中宿主 brokeWords，宿主自己的轮转才会切账号；删掉宿主根本不认的 `x-magpie-failover` / `x-magpie-retry` 死头。
- **P1 getAuth 异常**：两条路径都 try/catch → 503 + kept，不再抛穿 loader。
- **P1 translateError 分档**：网络失败 503；401 严格判（403 须带 authCode）；quotaLike 排除 rate/rpm/waf/频率措辞；retry-after 原样透传；failover-401 → 503+kept。
- **P2 并发闸/模型表进程级单例**：`globalThis[Symbol.for(...)]`，多模块实例不再各建一套闸。
- **P2 clampInt**：空串/null 回退默认（陷阱 #95），不再静默降 0 关闸。
- **P2 模型条目能力**：tool_call/toolcall/reasoning/attachment/free/modalities/capabilities 全声明（上游实测收图+工具）；`__proto__`/`constructor` id 跳过。
- **P2 模型表负缓存**：刷新失败 30s 退避，不再每请求打上游。
- **P2 markFellBack**：回退表打 `magpie.fellBack` symbol。
- **P2 账本 merge-on-save**：并发写不丢键；`markSuccess` 用 tombstone 防磁盘旧记录复活；quota 冷却封顶次日 UTC 零点。
- **P2 CLI 导入**：原子写（tmp+rename）+时间戳 .bak、retryable 保留原条目、flag 吞值守卫；bulk-import 剥尾部 `-/_` 分隔符。
- **P2 契约自检**：新增 `scripts/check.mjs`（manifest/icon/单工厂/_internal/契约字段/版本一致/无本机路径/无长 token）+ `package.json` 的 `magpie.providers` manifest。

### 第二轮（发布前收尾）
- **SSE 空闲看门狗（新选项 `streamIdleMs`，默认 90s，0=关）**：上游首字节后挂死时掐断流（504 语义 `stream_idle_timeout`）并经 `releaseOnEnd` 释放并发槽位；只有真实 `data:` 帧续期，keepalive 注释帧不续期。
- **Request input 支持**：`fetch(new Request(...))` 的 method/body/signal/headers 不再丢失（POST 不再变 GET，body 透传，GET /models 本地应答）。
- **authorize 代理/取消透传**：`keyOnlyLogin` 透传 proxy（`direct` 归一 Bun `proxy:false`）与 signal；`verifyApiKey` 对已取消 signal 提前返回，不再发校验请求。
- **死代码清理**：删 `src/transport.mjs`（整文件未引用）、`providerIdentity`、`IMPORT_CONCURRENCY`、`opts.healthFile` 死选项；`numberOrNull` 从死代码变唯一守卫。
- **测试假绿修复**：长超时测试改为截获 `AbortSignal.timeout` 实参断言真实超时值（旧断言 t=0 恒真）；doctor 泄漏检查加「与本机真实 Key 逐一比对」（旧正则只抓 ≥20 位，漏 16 位真 Key）。
- **README 纠偏**：旧账号 `cat-clash` 链接改 `nircikt`；failover 头描述与实现对齐；importMax 注释纠正（宿主无 import hook）；options 表补 `streamIdleMs`。

### 验证
- `node --test tests/plugin.test.mjs tests/limits.test.mjs tests/audit-fixes.test.mjs` → **85/85**。
- `node scripts/check.mjs` → CHECK PASS。
- 真机网关：chat 200（in=683/out=3）、tools `finish_reason=tool_calls`。
- 审计全文：`docs/AUDIT-20261211.md`。

## 1.4.1 及更早
见 git 历史（`fix(1.4.1)` 并发闸进程级单例、`fix(1.4.0)` 并发闸+饱和重试+记账纠偏、1.3.x 健康账本/doctor/503 重试链等）。
