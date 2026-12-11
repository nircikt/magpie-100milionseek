// 1.4.2 审计修复回归测试（docs/AUDIT-20261211.md 的 P1/P2 逐条红→绿）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _internal, HundredMillionSeekPlugin } from "../index.mjs";
import { quotaFromHeaders } from "../src/auth.mjs";
import { exhaustedUsage, createUsage, resetUsageCache } from "../src/usage.mjs";
import { createKeyHealth } from "../src/key-health.mjs";
import { markFellBack, staticModelTable } from "../src/models.mjs";
import { parseCredentialBlob } from "../src/bulk-import.mjs";
import { createGate, releaseOnEnd } from "../src/limit.mjs";
import { isQuotaExhaustedText } from "../src/http.mjs";

const KEY = "hms-aaa111bbb222";
const authBody = (k = KEY) => ({ key: k });
const chatUrl = "https://100milionseek.top/v1/chat/completions";
const jsonRes = (status, obj, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });

// P1-1：null/""/布尔/数组不得伪造成 0
test("P1-1 quotaFromHeaders：缺头/空串/布尔 → null，绝不伪造 0/0", () => {
  assert.equal(quotaFromHeaders({}), null);
  assert.equal(quotaFromHeaders({ "x-quota-limit": "", "x-quota-used": "", "x-quota-remaining": "" }), null);
  assert.equal(quotaFromHeaders({ "x-quota-limit": null, "x-quota-used": false, "x-quota-remaining": [] }), null);
  const ok = quotaFromHeaders({ "x-quota-limit": "100000000", "x-quota-used": "1401", "x-quota-remaining": "99998599" });
  assert.equal(ok.limit, 100000000);
  assert.equal(ok.used, 1401);
});

// P1-2：额度耗尽 used=100%（排队尾），不再 used:0% 排队首
test("P1-2 exhaustedUsage：used=100 / remaining=0，limit 缺省则省略", () => {
  const u = exhaustedUsage(100000000, Date.now() + 86400000);
  assert.equal(u.windows[0].used, 100);
  assert.equal(u.windows[0].remaining, 0);
  assert.equal(u.windows[0].limit, 100000000);
  const noLimit = exhaustedUsage(null, Date.now());
  assert.equal(noLimit.windows[0].used, 100);
  assert.equal(noLimit.windows[0].limit, undefined);
});

test("P1-2 createUsage：429 额度耗尽 → used:100，且不当成功钉住（短负缓存）", async () => {
  let calls = 0;
  const usage = createUsage(() => authBody(), {
    fetchImpl: async () => { calls++; return jsonRes(429, { error: { message: "daily quota exceeded", code: "daily_quota_exceeded" } }); },
    now: () => 1000000,
  });
  const u = await usage();
  assert.equal(u.windows[0].used, 100);
  assert.equal(u.windows[0].remaining, 0);
  // 5s 内负缓存命中，不再打上游
  await usage();
  assert.equal(calls, 1, "失败 5s 负缓存：第二次不打上游");
});

// P1-3：getAuth 抛错 → fetch 仍返回 Response（503+kept），绝不抛
test("P1-3 createFetch：getAuth 抛错 → 503 Response + kept，不抛异常", async () => {
  const fetchFn = _internal.createFetch(() => { throw new Error("auth store down"); }, {
    fetchImpl: async () => jsonRes(200, { choices: [] }),
  });
  const res = await fetchFn(chatUrl, { method: "POST", body: "{}" });
  assert.ok(res instanceof Response);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept");
});

// P1-4：RPM/WAF 类 429（含 exceeded）归 rate，不锁到次日零点
test("P1-4 createFetch：Rate limit exceeded 429 → rate 冷却（分钟级），非 quota", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hms-rate-"));
  const health = createKeyHealth({ file: join(dir, "h.json") });
  const fetchFn = _internal.createFetch(() => authBody(), {
    health,
    fetchImpl: async () => jsonRes(429, { error: { message: "Rate limit exceeded", code: "rpm_limit_reached" } }),
  });
  const res = await fetchFn(chatUrl, { method: "POST", body: "{}" });
  assert.equal(res.status, 429);
  const snap = health.snapshot();
  assert.equal(snap.cooling, 1);
  assert.equal(snap.rows[0].kind, "rate", "RPM 类必须记 rate，不能记 quota 锁到次日");
  assert.ok(snap.rows[0].secondsLeft <= 120, "rate 冷却应��分钟级");
});

test("P1-4 createFetch：daily_quota_exceeded 429 → quota 冷却", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hms-quota-"));
  const health = createKeyHealth({ file: join(dir, "h.json") });
  const fetchFn = _internal.createFetch(() => authBody(), {
    health,
    fetchImpl: async () => jsonRes(429, { error: { message: "daily quota exceeded", code: "daily_quota_exceeded" } }),
  });
  await fetchFn(chatUrl, { method: "POST", body: "{}" });
  assert.equal(health.snapshot().rows[0].kind, "quota");
});

// P1-5：闸/缓存挂 globalThis，跨模块实例共享
test("P1-5 globalThis 单例：二次 import（?copy=）共享同一闸 Map", async () => {
  const a = await import("../index.mjs");
  const b = await import("../index.mjs?copy=1");
  const sym = Symbol.for("magpie-100milionseek.gates.v1");
  assert.ok(globalThis[sym] instanceof Map);
  // 两份模块实例引用同一个 globalThis Map（模块级 Map 会各自新建 → 此断言失败）
  assert.equal(a._internal.PROVIDER, b._internal.PROVIDER);
  const usageSym = Symbol.for("magpie-100milionseek.usage.v1");
  const modelSym = Symbol.for("magpie-100milionseek.models.v1");
  assert.ok(globalThis[usageSym] && globalThis[modelSym]);
});

// P2-1：clampInt "" → 回退默认（readOptions maxInflight 不为 0）
test("P2-1 readOptions：空串数字选项回退默认，不静默关闸", () => {
  const opts = _internal.readOptions({ maxInflight: "", sessionRetry: "", queueMaxWaitMs: "" });
  assert.ok(opts.maxInflight > 0, "maxInflight 空串必须回退默认而非 0");
  assert.ok(opts.sessionRetry >= 0);
});

// P2-2：非 session 429 读上游 Retry-After 头
test("P2-2 createFetch：额度 429 透传上游 retry-after 头", async () => {
  const fetchFn = _internal.createFetch(() => authBody(), {
    fetchImpl: async () => jsonRes(429, { error: { message: "quota exceeded", code: "daily_quota_exceeded" } }, { "retry-after": "45" }),
  });
  const res = await fetchFn(chatUrl, { method: "POST", body: "{}" });
  assert.equal(res.headers.get("retry-after"), "45");
});

// P2-3：额度耗尽文案命中宿主 credit+broke 词
test("P2-3 createFetch：额度耗尽 body 含「余额不足」命中 brokeWords", async () => {
  const fetchFn = _internal.createFetch(() => authBody(), {
    fetchImpl: async () => jsonRes(429, { error: { message: "daily quota exceeded", code: "daily_quota_exceeded" } }),
  });
  const res = await fetchFn(chatUrl, { method: "POST", body: "{}" });
  const body = await res.json();
  assert.match(body.error.message, /余额不足/);
  assert.match(body.error.message, /额度/);
});

// P2-5：网络失败 → 503 + kept（不是 502）
test("P2-5 createFetch：上游连接失败 → 503 + kept", async () => {
  const fetchFn = _internal.createFetch(() => authBody(), {
    fetchImpl: async () => { const e = new Error("fetch failed"); e.cause = { code: "ECONNRESET" }; throw e; },
  });
  const res = await fetchFn(chatUrl, { method: "POST", body: "{}" });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept");
});

// P2-6：span 单位是秒
test("P2-6 usage span：单位为秒（86400），不是毫秒", () => {
  const u = exhaustedUsage(1000, Date.now());
  assert.equal(u.windows[0].span, 86400);
});

// P2-7：模型能力按实测声明（vision+reasoning+toolcall+free+modalities）
test("P2-7 staticModelTable：能力声明含 vision/reasoning/toolcall/free/modalities", () => {
  const table = staticModelTable();
  const m = table["deepseek-v4.1-flash-free"];
  assert.ok(m, "默认模型存在");
  assert.equal(m.tool_call, true);
  assert.equal(m.toolcall, true);
  assert.equal(m.reasoning, true);
  assert.equal(m.attachment, true);
  assert.equal(m.free, true);
  assert.deepEqual(m.modalities.input, ["text", "image"]);
  assert.equal(m.capabilities.input.image, true);
  assert.equal(m.capabilities.toolcall, true);
});

// P2-8：回退表打 fellBack 标记
test("P2-8 markFellBack：打上 magpie.fellBack symbol", () => {
  const t = markFellBack({ x: { id: "x" } });
  assert.equal(t[Symbol.for("magpie.fellBack")], true);
});

// P2-14：账本 merge-on-save 不丢键；markSuccess ��被磁盘旧记录复活
test("P2-14 key-health：并发写合并保键 + 成功清除不复活", () => {
  const dir = mkdtempSync(join(tmpdir(), "hms-merge-"));
  const file = join(dir, "h.json");
  const h1 = createKeyHealth({ file });
  const h2 = createKeyHealth({ file });
  h1.markFailure("hms-aaa111bbb222", "rate", {});
  h2.markFailure("hms-bbb222ccc333", "rate", {});
  const disk = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(Object.keys(disk).length, 2, "两个实例各写一键，合并后两键都在（不整份覆盖）");
  // 成功清除后，merge 不得从磁盘复活旧失败
  h1.markSuccess("hms-aaa111bbb222");
  const disk2 = JSON.parse(readFileSync(file, "utf8"));
  const fps = Object.keys(disk2);
  assert.equal(fps.length, 1, "成功清除的键不被磁盘旧记录复活");
});

// P2-15：quota 冷却封顶到次日零点
test("P2-15 key-health：远未来 reset_at 的 quota 冷却封顶 ≤ 次日 UTC 零点", () => {
  const dir = mkdtempSync(join(tmpdir(), "hms-cap-"));
  const h = createKeyHealth({ file: join(dir, "h.json") });
  const farFuture = Date.now() + 260 * 365 * 86400000; // 260 年
  const until = h.markFailure(KEY, "quota", { resetAt: farFuture });
  const nextMidnight = (() => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.getTime(); })();
  assert.ok(until <= nextMidnight, "quota 冷却不得超次日零点");
  assert.ok(until > Date.now());
});

// P2-16：bulk-import 剥尾部 -/_ 分隔符
test("P2-16 parseCredentialBlob：Key 尾部 -/_ 分隔符被剥掉", () => {
  const r = parseCredentialBlob("hms-abc123def456-备注名");
  const keys = r.entries.map((e) => e.apiKey);
  assert.ok(keys.includes("hms-abc123def456"), "尾部 - 应剥掉：" + JSON.stringify(keys));
  assert.ok(!keys.some((k) => k.endsWith("-")), "不得保留尾部 -");
});

// P3：__proto__ id 跳过
test("P3 parseModelList：__proto__/constructor id 跳过", () => {
  const t = _internal.parseModelList({ data: [{ id: "__proto__" }, { id: "constructor" }, { id: "deepseek-v4.1-flash-free" }] });
  assert.ok(!Object.prototype.hasOwnProperty.call(t, "__proto__") || t.__proto__ === Object.prototype);
  assert.ok(t["deepseek-v4.1-flash-free"]);
});

// ---- 第二轮（发布前）修复回归 ----

const enc = new TextEncoder();
const sseRes = (body) => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
// 产帧流：frame 每 intervalMs 一帧，stopAfter 后正常关；cancel 时清定时器
const frameStream = (frame, intervalMs, stopAfter) => {
  let iv = null;
  let to = null;
  return new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(frame));
      iv = setInterval(() => { try { c.enqueue(enc.encode(frame)); } catch { /* 已关 */ } }, intervalMs);
      iv.unref?.();
      to = setTimeout(() => { clearInterval(iv); try { c.close(); } catch { /* 已关 */ } }, stopAfter);
      to.unref?.();
    },
    cancel() { clearInterval(iv); clearTimeout(to); },
  });
};
const drain = async (body) => {
  const rd = body.getReader();
  let err = null;
  let n = 0;
  try {
    for (;;) { const s = await rd.read(); if (s.done) break; n++; }
  } catch (e) { err = e; }
  return { err, n };
};

test("P2-10 SSE 空闲看门狗：首字节后挂死 → 掐断（504 语义）并释放槽位", async () => {
  const mkHang = () => new ReadableStream({ start(c) { c.enqueue(enc.encode('data: {"choices":[]}\n\n')); /* 永不关闭 */ } });
  const fetchFn = _internal.createFetch(() => authBody(), {
    streamIdleMs: 60,
    maxInflight: 1,
    fetchImpl: async () => sseRes(mkHang()),
  });
  const res = await fetchFn(chatUrl, { method: "POST", body: "{}" });
  assert.equal(res.status, 200);
  const { err } = await drain(res.body);
  assert.ok(err, "空闲超时必须 error 掉流，不能永远挂住");
  assert.equal(err.code, "stream_idle_timeout");
  assert.equal(err.status, 504);
  // 槽位已释放：第二个请求能立刻过闸（maxInflight=1）
  const res2 = await fetchFn(chatUrl, { method: "POST", body: "{}" });
  assert.equal(res2.status, 200);
  await res2.body.cancel();
});

test("P2-10 keepalive 注释帧不续期；真实 data: 帧续期", async () => {
  const f1 = _internal.createFetch(() => authBody(), {
    streamIdleMs: 80,
    fetchImpl: async () => sseRes(frameStream(": ping\n\n", 20, 500)),
  });
  const r1 = await f1(chatUrl, { method: "POST", body: "{}" });
  const { err: e1 } = await drain(r1.body);
  assert.equal(e1?.code, "stream_idle_timeout", "keepalive 不续期，照样掐断");

  const f2 = _internal.createFetch(() => authBody(), {
    streamIdleMs: 120,
    fetchImpl: async () => sseRes(frameStream('data: {"x":1}\n\n', 40, 300)),
  });
  const r2 = await f2(chatUrl, { method: "POST", body: "{}" });
  const { err: e2, n } = await drain(r2.body);
  assert.equal(e2, null, "data: 帧续期，不得误杀正常流");
  assert.ok(n >= 3, "正常流完整读完");
});

test("P2-10 readOptions：streamIdleMs 空串回退默认 90s，0=关", () => {
  assert.equal(_internal.readOptions({ streamIdleMs: "" }).streamIdleMs, 90000);
  assert.equal(_internal.readOptions({ streamIdleMs: 0 }).streamIdleMs, 0);
  assert.equal(_internal.readOptions({}).streamIdleMs, 90000);
});

test("P3/R12 Request input：method/body 不丢，GET /models 本地应答", async () => {
  let seen = null;
  const fetchFn = _internal.createFetch(() => authBody(), {
    fetchImpl: async (url, init) => { seen = { method: init.method, body: init.body }; return jsonRes(200, { choices: [] }); },
  });
  const req = new Request(chatUrl, { method: "POST", body: JSON.stringify({ model: "x", messages: [] }) });
  const res = await fetchFn(req);
  assert.equal(res.status, 200);
  assert.equal(seen.method, "POST", "Request 的 POST 不能丢成 GET");
  const sent = typeof seen.body === "string" ? seen.body : await new Response(seen.body).text();
  assert.match(sent, /"model":"x"/, "Request body 必须透传");
  // GET /models 的 Request input 也走本地应答
  const models = await fetchFn(new Request("https://100milionseek.top/v1/models"));
  assert.equal(models.status, 200);
  const list = await models.json();
  assert.ok(Array.isArray(list.data));
});

test("P2-12 keyOnlyLogin：proxy direct 归一 false 透传；已取消 signal 立刻失败", async () => {
  let seenProxy = "unset";
  const r = await _internal.keyOnlyLogin({ key: KEY }, {
    fetchImpl: async (url, init) => { seenProxy = init.proxy; return jsonRes(200, { data: [] }); },
    proxy: "direct",
  });
  assert.equal(r.type, "success");
  assert.equal(seenProxy, false, "direct 必须归一成 Bun 的 proxy:false");
  const ac = new AbortController();
  ac.abort();
  const r2 = await _internal.keyOnlyLogin({ key: KEY }, {
    fetchImpl: async () => jsonRes(200, { data: [] }),
    signal: ac.signal,
  });
  assert.notEqual(r2.type, "success", "已取消的登录不得成功");
});

test("守卫统一：usage/auth 共用 http.numberOrNull（千分位串也认）", async () => {
  const { numberOrNull } = await import("../src/http.mjs");
  assert.equal(numberOrNull("1,000,000"), 1000000);
  assert.equal(numberOrNull(null), null);
  assert.equal(numberOrNull(""), null);
  assert.equal(numberOrNull(false), null);
  assert.equal(numberOrNull([]), null);
  const q = quotaFromHeaders({ "x-quota-limit": "100,000,000", "x-quota-used": "1,401" });
  assert.equal(q.limit, 100000000);
  assert.equal(q.used, 1401);
});

// ---- 第三轮（1.4.3）回归 ----

test("P2-10b data: 帧被拆成两半（da+ta:）也续期，不误杀健康慢流", async () => {
  const mk = () => {
    let to = null;
    let stopped = false;
    return new ReadableStream({
      start(c) {
        let i = 0;
        const tick = () => {
          if (stopped) return;
          try { c.enqueue(enc.encode("da")); } catch { return; }
          to = setTimeout(() => {
            if (stopped) return;
            try { c.enqueue(enc.encode('ta: {"x":1}\n\n')); } catch { return; }
            i += 1;
            if (i >= 5) { try { c.close(); } catch { /* 已关 */ } return; }
            to = setTimeout(tick, 30);
            to.unref?.();
          }, 30);
          to.unref?.();
        };
        tick();
      },
      cancel() { stopped = true; clearTimeout(to); },
    });
  };
  const f = _internal.createFetch(() => authBody(), { streamIdleMs: 100, fetchImpl: async () => sseRes(mk()) });
  const r = await f(chatUrl, { method: "POST", body: "{}" });
  const { err, n } = await drain(r.body);
  assert.equal(err, null, "拆帧的健康流不得被误杀（行缓冲续期）");
  assert.ok(n >= 10, "两半 chunk 都原样透传");
});

test("P2-10b data 帧之后的纯 keepalive 不靠陈旧缓冲续期（照样掐断）", async () => {
  const mk = () => {
    let iv = null;
    let to = null;
    return new ReadableStream({
      start(c) {
        c.enqueue(enc.encode('data: {"x":1}\n\n'));
        iv = setInterval(() => { try { c.enqueue(enc.encode(": ping\n\n")); } catch { /* 已关 */ } }, 20);
        iv.unref?.();
        to = setTimeout(() => { clearInterval(iv); try { c.close(); } catch { /* 已关 */ } }, 400);
        to.unref?.();
      },
      cancel() { clearInterval(iv); clearTimeout(to); },
    });
  };
  const f = _internal.createFetch(() => authBody(), { streamIdleMs: 80, fetchImpl: async () => sseRes(mk()) });
  const r = await f(chatUrl, { method: "POST", body: "{}" });
  const { err } = await drain(r.body);
  assert.equal(err?.code, "stream_idle_timeout", "data 帧后的 keepalive 不续期");
});

test("R12b Request 流式 body 直接消费（不 clone，不 tee 缓冲）", async () => {
  let seenBody = null;
  const fetchFn = _internal.createFetch(() => authBody(), {
    fetchImpl: async (url, init) => { seenBody = init.body; return jsonRes(200, { choices: [] }); },
  });
  const streamBody = new ReadableStream({
    start(c) { c.enqueue(enc.encode(JSON.stringify({ model: "s", messages: [] }))); c.close(); },
  });
  const req = new Request(chatUrl, { method: "POST", body: streamBody, duplex: "half" });
  const res = await fetchFn(req);
  assert.equal(res.status, 200);
  const sent = await new Response(seenBody).text();
  assert.match(sent, /"model":"s"/, "流式 body 透传");
});

test("陷阱#95 createFetch：maxInflight/queueMaxWaitMs 空串不静默关闸", async () => {
  const fetchFn = _internal.createFetch(() => authBody(), {
    maxInflight: "",
    queueMaxWaitMs: "",
    fetchImpl: async () => jsonRes(200, { choices: [] }),
  });
  const res = await fetchFn(chatUrl, { method: "POST", body: "{}" });
  assert.equal(res.status, 200, "空串回退默认闸，请求正常");
});

// ---- 第四轮（1.4.4）回归 ----

test("R13 流式 body 转发补 duplex:half（Request input 与 init 直传都补）", async () => {
  const mkStream = () => new ReadableStream({ start(c) { c.enqueue(enc.encode("{}")); c.close(); } });
  let seenInit = null;
  const fetchFn = _internal.createFetch(() => authBody(), {
    fetchImpl: async (url, init) => { seenInit = init; return jsonRes(200, { choices: [] }); },
  });
  // Request input：duplex 在 Request 上，不会随 {...init} 带过来
  await fetchFn(new Request(chatUrl, { method: "POST", body: mkStream(), duplex: "half" }));
  assert.equal(seenInit.duplex, "half", "Request 流式 body 必须补 duplex");
  // init 直传流式 body 但漏了 duplex
  await fetchFn(chatUrl, { method: "POST", body: mkStream() });
  assert.equal(seenInit.duplex, "half", "init 流式 body 漏 duplex 也补");
  // 字符串 body 不需要 duplex
  await fetchFn(chatUrl, { method: "POST", body: "{}" });
  assert.equal(seenInit.duplex, undefined, "字符串 body 不补 duplex");
});

test("P2-10c 宿主弃读 SSE：看门狗 onIdle 主动放槽（不永久泄漏）", async () => {
  const gate = createGate(1);
  const hanging = new ReadableStream({ start() {}, pull() { return new Promise(() => {}); } });
  const fetchFn = _internal.createFetch(() => authBody(), {
    gate,
    streamIdleMs: 60,
    fetchImpl: async () => sseRes(hanging),
  });
  const res = await fetchFn(chatUrl, { method: "POST", body: "{}" });
  assert.equal(res.status, 200);
  assert.equal(gate.stats.active, 1, "拿到响应即占槽");
  // 故意不读不取消 res.body（模拟宿主丢掉 Response）
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(gate.stats.active, 0, "弃读后看门狗 onIdle 必须放槽");
});

test("P2-10d releaseOnEnd maxHoldMs：非 SSE 弃读到点强制放槽", async () => {
  let released = false;
  const hanging = new ReadableStream({ start() {}, pull() { return new Promise(() => {}); } });
  releaseOnEnd(hanging, () => { released = true; }, 60);
  assert.equal(released, false, "未到点不放");
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(released, true, "maxHoldMs 到点强制放槽");
});

test("P1-4b usage 429 限流文案不再误判日额度耗尽（与 relay 同口径���", async () => {
  resetUsageCache();
  const usage = createUsage(() => authBody(), {
    fetchImpl: async () => jsonRes(429, { error: { message: "Rate limit exceeded", code: "rpm_limit_reached" } }),
    now: () => 1000000,
  });
  const u = await usage();
  // 限流 → 走 error/stale 路径，绝不是 used:100 的耗尽窗口
  assert.notEqual(u.windows?.[0]?.used, 100, "Rate limit 不得当日额度耗尽");
  assert.equal(u.windows.length, 0, "无旧值时是 error 空窗口");
});

test("P1-4c isQuotaExhaustedText：限流措辞排除，额度措辞命中", () => {
  assert.equal(isQuotaExhaustedText("Rate limit exceeded"), false);
  assert.equal(isQuotaExhaustedText("rpm_limit_reached"), false);
  assert.equal(isQuotaExhaustedText("session_limit_reached"), false);
  assert.equal(isQuotaExhaustedText("WAF blocked"), false);
  assert.equal(isQuotaExhaustedText("请求过快"), false);
  assert.equal(isQuotaExhaustedText("daily quota exceeded"), true);
  assert.equal(isQuotaExhaustedText("账号每日额度已耗尽（余额不足）"), true);
  assert.equal(isQuotaExhaustedText("free models limit_reached"), true);
});

test("P1-2b 额度耗尽 resetsAt 归一到次日 UTC 零点（不是 now+24h）", async () => {
  resetUsageCache();
  const fixed = Date.UTC(2026, 11, 11, 10, 30, 0); // 2026-12-11 10:30 UTC
  const usage = createUsage(() => authBody(), {
    fetchImpl: async () => jsonRes(429, { error: { message: "daily quota exceeded", code: "daily_quota_exceeded" } }),
    now: () => fixed,
  });
  const u = await usage();
  const expectMidnight = Date.UTC(2026, 11, 12, 0, 0, 0);
  assert.equal(u.windows[0].resetsAt, expectMidnight, "重置时刻=次日 UTC 零点");
});

test("P1-4d translateError：单账号 Rate limit 429 不冠额度耗尽前缀（第三处口径统一）", async () => {
  // 无备用号（fallbackKeys 缺省）→ 429 直接走 translateError，最常见的单账号路径
  const rateFetch = _internal.createFetch(() => authBody(), {
    fetchImpl: async () => jsonRes(429, { error: { message: "Rate limit exceeded", code: "rpm_limit_reached" } }),
  });
  const r = await rateFetch(chatUrl, { method: "POST", body: "{}" });
  assert.equal(r.status, 429);
  const j = await r.json();
  assert.ok(!/额度已耗尽|余额不足/.test(j.error.message), "限流不得冠额度耗尽前缀（宿主会 failCredit 误判）");

  const quotaFetch = _internal.createFetch(() => authBody(), {
    fetchImpl: async () => jsonRes(429, { error: { message: "daily quota exceeded", code: "daily_quota_exceeded" } }),
  });
  const q = await quotaFetch(chatUrl, { method: "POST", body: "{}" });
  const qj = await q.json();
  assert.match(qj.error.message, /余额不足/, "真额度耗尽仍冠 broke 命中词让宿主 failCredit");
});

test("import 钩子契约：success 顶层 key + failed 形态 + 去重（宿主真支持 auth.import）", async () => {
  // keyFailover:false → 不读真实 plugin-auth.json，避免测试碰用户登录态
  const plugin = await HundredMillionSeekPlugin({}, { keyFailover: false });
  assert.equal(typeof plugin.auth.import, "function", "auth.import 钩子在场");
  assert.ok(plugin.auth.importFrom, "importFrom 文案在场");
  const blob = "hms-aaa111\nhms-aaa111\nhms-bbb222\nnot-a-key\nhms-ccc333";
  const results = await plugin.auth.import([blob], { verify: false });
  const ok = results.filter((r) => r.type === "success");
  const bad = results.filter((r) => r.type === "failed");
  assert.equal(ok.length, 3, "三把合法 Key 去重后成功（aaa111 重复只算一次）");
  // BUG#3 铁律：import 成功项 key 必须在顶层，不能塞进 {auth:{key}}（keptAs 只认顶层 key）
  assert.ok(ok.every((r) => typeof r.key === "string" && r.key.startsWith("hms-")), "success 顶层 key");
  assert.ok(ok.every((r) => r.type === "success"), "type 字段为 success");
  assert.ok(bad.length >= 1, "非法形态/未识别行报 failed");
  assert.ok(bad.every((r) => typeof r.error === "string" && r.error), "failed 带 error 文案");
});