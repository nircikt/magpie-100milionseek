// tests/limits.test.mjs — 1.4.0 新增：并发闸 / 过载与限流分档 / 记账正确性。
// 现场（2026-12-01 真机）：24 并发分散到 18 个账号 → 13×503 upstream_saturated + 5×524；
// 10 并发以内全 200。所以「换 Key」不是解药，「控并发 + 短退避多试 + 不误记账」才是。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { _internal } from "../index.mjs";
import { authBody } from "../src/auth.mjs";
import { createGate, releaseOnEnd } from "../src/limit.mjs";

const KEY_A = "hms-abcdef123456";
const KEY_B = "hms-zyxwvu987654";
const URL_CHAT = "https://100milionseek.top/v1/chat/completions";

const ok200 = () =>
  new Response(JSON.stringify({ choices: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

test("并发闸：在途峰值不超过 maxInflight，多余请求排队后全部完成", async () => {
  const { createFetch } = _internal;
  let inflight = 0;
  let peak = 0;
  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    inflight += 1;
    peak = Math.max(peak, inflight);
    await new Promise((r) => setTimeout(r, 5));
    inflight -= 1;
    return ok200();
  };
  const fetchFn = createFetch(() => authBody(KEY_A), {
    fetchImpl: fakeFetch,
    maxInflight: 3,
    sessionRetry: 0,
    keyFailover: false,
  });
  const results = await Promise.all(
    Array.from({ length: 12 }, () =>
      fetchFn(URL_CHAT, { method: "POST", body: "{}" }).then((r) => r.text())
    )
  );
  assert.equal(calls, 12);
  assert.ok(peak <= 3, `在途峰值必须 ≤3，实际 ${peak}`);
  assert.equal(results.length, 12);
});

test("并发闸：槽位挂到响应流结束才释放（流式请求的在途时长=整个生成）", async () => {
  const gate = createGate(1);
  const release = await gate.acquire();
  assert.equal(gate.stats.active, 1);

  const src = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode("a"));
      c.enqueue(new TextEncoder().encode("b"));
      c.close();
    },
  });
  const wrapped = releaseOnEnd(src, release);
  assert.equal(gate.stats.active, 1, "流还没读完，槽位必须还占着");

  const reader = wrapped.getReader();
  let text = "";
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    text += new TextDecoder().decode(step.value);
  }
  assert.equal(text, "ab");
  assert.equal(gate.stats.active, 0, "流读完必须释放槽位");
});

test("并发闸：排队中被取消 → 抛 AbortError 且不占槽位", async () => {
  const gate = createGate(1);
  const held = await gate.acquire();
  const ac = new AbortController();
  const queued = gate.acquire(ac.signal);
  ac.abort();
  await assert.rejects(() => queued, (e) => e?.name === "AbortError");
  assert.equal(gate.stats.queued, 0);
  held();
  assert.equal(gate.stats.active, 0);
});

test("并发闸：acquire 后可重复 release，不会把计数打成负数", async () => {
  const gate = createGate(2);
  const release = await gate.acquire();
  release();
  release();
  assert.equal(gate.stats.active, 0);
});

test("429 未知类型（WAF/HTML/无 code）：记 60s rate 冷却，绝不按日冷却，并且换号救回", async () => {
  const { createFetch, createKeyHealth } = _internal;
  const health = createKeyHealth({ file: join(mkdtempSync(join(tmpdir(), "hms-rate-")), "h.json") });
  const fakeFetch = async (url, init = {}) => {
    const key = String(init?.headers?.get?.("authorization") ?? "");
    if (key.includes(KEY_A.slice(-8))) {
      // Cloudflare / WAF 的 429：HTML body，没有 code，也没有 reset_at
      return new Response("<html><body>429 Too Many Requests</body></html>", {
        status: 429,
        headers: { "content-type": "text/html" },
      });
    }
    return ok200();
  };
  const fetchFn = createFetch(() => authBody(KEY_A), {
    fetchImpl: fakeFetch,
    health,
    fallbackKeys: (cur) => (cur === KEY_A ? [KEY_B] : []),
    sessionRetry: 0,
  });
  const res = await fetchFn(URL_CHAT, { method: "POST", body: "{}" });
  assert.equal(res.status, 200, "换号后宿主应拿到 200");

  const rows = health.snapshot().rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "rate", "未知 429 必须记成 rate，不是 quota");
  assert.ok(rows[0].secondsLeft <= 61, `rate 冷却应 ≤60s，实际 ${rows[0].secondsLeft}`);
});

test("429 额度类：仍然记 quota（冷却到 reset_at）", async () => {
  const { createFetch, createKeyHealth } = _internal;
  const health = createKeyHealth({ file: join(mkdtempSync(join(tmpdir(), "hms-quota-")), "h.json") });
  const resetAt = new Date(Date.now() + 3 * 3600_000).toISOString();
  const fakeFetch = async () =>
    new Response(
      JSON.stringify({ error: { message: "daily quota exceeded", code: "daily_quota_exceeded", reset_at: resetAt } }),
      { status: 429, headers: { "content-type": "application/json" } }
    );
  const fetchFn = createFetch(() => authBody(KEY_A), {
    fetchImpl: fakeFetch,
    health,
    fallbackKeys: () => [],
    sessionRetry: 0,
  });
  assert.equal((await fetchFn(URL_CHAT, { method: "POST", body: "{}" })).status, 429);
  const rows = health.snapshot().rows;
  assert.equal(rows[0].kind, "quota");
  assert.ok(rows[0].secondsLeft > 2 * 3600, "额度类要按站点 reset_at 冷却");
});

test("401：记账 + 用池子里另一把 Key 把这次请求救回来", async () => {
  const { createFetch, createKeyHealth } = _internal;
  const health = createKeyHealth({ file: join(mkdtempSync(join(tmpdir(), "hms-401-")), "h.json") });
  const seen = [];
  const fakeFetch = async (url, init = {}) => {
    const key = String(init?.headers?.get?.("authorization") ?? "");
    seen.push(key.slice(-8));
    if (key.includes(KEY_A.slice(-8))) {
      return new Response(JSON.stringify({ error: { message: "invalid_api_key", code: "invalid_api_key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    return ok200();
  };
  const fetchFn = createFetch(() => authBody(KEY_A), {
    fetchImpl: fakeFetch,
    health,
    fallbackKeys: (cur) => (cur === KEY_A ? [KEY_B] : []),
    sessionRetry: 0,
  });
  const res = await fetchFn(URL_CHAT, { method: "POST", body: "{}" });
  assert.equal(res.status, 200, "池子里有活号就别把 401 甩给宿主");
  assert.deepEqual(seen, [KEY_A.slice(-8), KEY_B.slice(-8)]);
  assert.equal(health.isCooling(KEY_A), true, "死号要记账，别反复用");
});

test("503 过载：短退避次数用完 → 503 透出（带 retry-after），且不写单账号账本", async () => {
  const { createFetch, createKeyHealth } = _internal;
  const health = createKeyHealth({ file: join(mkdtempSync(join(tmpdir(), "hms-busy2-")), "h.json") });
  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: "saturated", code: "upstream_saturated" } }), {
      status: 503,
      headers: { "content-type": "application/json", "retry-after": "20" },
    });
  };
  const fetchFn = createFetch(() => authBody(KEY_A), {
    fetchImpl: fakeFetch,
    health,
    busyRetryBaseMs: 1,
    busyRetry: 2,
    sessionRetry: 0,
    fallbackKeys: () => [],
  });
  const res = await fetchFn(URL_CHAT, { method: "POST", body: "{}" });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("retry-after"), "20");
  assert.equal(calls, 3, "busyRetry=2 → 共 3 次尝试");
  assert.equal(health.snapshot().cooling, 0, "全站过载不能把账号记成冷却");
});

test("超时 / 连接失败：翻成 504 + retry-after（不是 500）", async () => {
  const { createFetch } = _internal;
  const fakeFetch = async () => {
    const e = new Error("timeout 15000ms");
    e.name = "TimeoutError";
    throw e;
  };
  const fetchFn = createFetch(() => authBody(KEY_A), { fetchImpl: fakeFetch, sessionRetry: 0 });
  const res = await fetchFn(URL_CHAT, { method: "POST", body: "{}" });
  assert.equal(res.status, 504, "上游没答是 504，不是 500");
  assert.equal(res.headers.get("retry-after"), "5");
});

test("生成类端点（/systemone）走长超时，非生成类走短超时（断言真实超时值）", async () => {
  const { createFetch } = _internal;
  const { CHAT_TIMEOUT_MS, VERIFY_TIMEOUT_MS } = await import("../src/config.mjs");
  // 旧断言只看 t=0 时 signal.aborted===false —— 恒真，证明不了超时长度（假绿）。
  // 现在截获 AbortSignal.timeout 的实参，直接断言选用的超时值。
  const seen = [];
  const orig = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    seen.push(ms);
    return orig(ms);
  };
  try {
    const fakeFetch = async () => ok200();
    const fetchFn = createFetch(() => authBody(KEY_A), { fetchImpl: fakeFetch });
    await fetchFn("https://100milionseek.top/v1/systemone", { method: "POST", body: "{}" });
    assert.deepEqual(seen, [CHAT_TIMEOUT_MS], "/systemone 必须用长超时（600s），不是 15s");
    seen.length = 0;
    await fetchFn("https://100milionseek.top/v1/dashboard/billing/usage", { method: "GET" });
    assert.deepEqual(seen, [VERIFY_TIMEOUT_MS], "非生成类端点用短超时（15s）");
  } finally {
    AbortSignal.timeout = orig;
  }
});

test("模型表：judge 条目即使缺 endpoint 字段也被硬过滤", () => {
  const { parseModelList } = _internal;
  const table = parseModelList({
    data: [{ id: "jev-1.13-free" }, { id: "deepseek-v4.1-flash-free" }, { id: "other-free" }],
  });
  assert.equal(table["jev-1.13-free"], undefined, "judge 模型绝不能出现在 chat 模型表里");
  assert.ok(table["deepseek-v4.1-flash-free"]);
  assert.ok(table["other-free"]);
});

test("健康账本：外部删掉文件后 3s 内生效（不再进程内永久缓存）", async () => {
  const { createKeyHealth } = _internal;
  const dir = mkdtempSync(join(tmpdir(), "hms-reload-"));
  const file = join(dir, "h.json");
  let clock = 5_000_000;
  const health = createKeyHealth({ file, now: () => clock });
  health.markFailure(KEY_A, "auth", {});
  assert.equal(health.isCooling(KEY_A), true);

  rmSync(file, { force: true });
  clock += 4_000; // 超过 3s 软刷新窗口
  assert.equal(health.isCooling(KEY_A), false, "删掉账本文件必须真的生效");
});

test("并发闸：排队超过 maxWaitMs 就放行（超发），不把请求拖到被宿主掐断", async () => {
  const gate = createGate(1);
  const held = await gate.acquire();
  const queued = gate.acquire(undefined, { maxWaitMs: 20 });
  const release2 = await queued; // 槽位被占着，但 20ms 后必须放行
  assert.equal(gate.stats.active, 2, "超发后 active 允许超过 limit");
  assert.equal(gate.stats.overcommitted, 1);
  release2();
  held();
  assert.equal(gate.stats.active, 0);
});

test("并发闸：放行后原本的排队者仍能拿到槽位（不会漏唤醒）", async () => {
  const gate = createGate(1);
  const held = await gate.acquire();
  const fast = gate.acquire(undefined, { maxWaitMs: 10 }); // 超发
  const normal = gate.acquire(); // 不设超时，只能等真槽位
  const r1 = await fast;
  r1();
  held();
  const r2 = await normal; // held + r1 都释放后，队首必须被唤醒
  assert.equal(gate.stats.active, 1);
  r2();
  assert.equal(gate.stats.active, 0);
});

test("options 收口：maxInflight / busyRetry / busyRetryBaseMs 非法值按默认收回", () => {
  const { readOptions } = _internal;
  assert.equal(readOptions({}).maxInflight, 8);
  assert.equal(readOptions({ maxInflight: 999 }).maxInflight, 64);
  assert.equal(readOptions({ maxInflight: 0 }).maxInflight, 0, "0 = 关掉并发闸");
  assert.equal(readOptions({ busyRetry: 99 }).busyRetry, 6);
  assert.equal(readOptions({ busyRetryBaseMs: "abc" }).busyRetryBaseMs, 2000);
  assert.equal(readOptions({}).queueMaxWaitMs, 45_000);
  assert.equal(readOptions({ queueMaxWaitMs: -5 }).queueMaxWaitMs, 0);
  assert.equal(readOptions({ queueMaxWaitMs: 9_999_999 }).queueMaxWaitMs, 300_000);
});
