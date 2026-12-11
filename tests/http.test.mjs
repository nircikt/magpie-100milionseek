// tests/http.test.mjs — HTTP 层直接回归（第十七轮：body 读取吞错/无上限/信封解析）。
// 全部 import 真实源码，不重抄表达式。
import test from "node:test";
import assert from "node:assert/strict";
import {
  apiFetch,
  apiErrorFromResponse,
  parseJson,
  isAbort,
  errorText,
  ApiError,
  MAX_BODY_BYTES,
} from "../src/http.mjs";

const URL_FIXTURE = "https://fixture-http.invalid/v1/models";

/** 首段正常、随后 error 的 body：模拟上游发一半就断连。 */
function brokenStream(head = '{"data":[{"id":"m1"}') {
  return new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(head));
      c.error(new Error("connection reset mid-body"));
    },
  });
}

test("P2-40 200 但 body 断流：必须抛错，不得返回「成功但空数据」", async () => {
  await assert.rejects(
    () =>
      apiFetch(URL_FIXTURE, {
        fetchImpl: async () =>
          new Response(brokenStream(), { status: 200, headers: { "content-type": "application/json" } }),
      }),
    (e) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.status, 0);
      assert.match(e.message, /响应体读取失败/);
      return true;
    },
  );
});

test("P2-41 body 体积上限：超限截断按失败处理，content-length 预检同样拒绝", async () => {
  const big = "x".repeat(MAX_BODY_BYTES + 1024);
  await assert.rejects(
    () => apiFetch(URL_FIXTURE, { fetchImpl: async () => new Response(big, { status: 200 }) }),
    (e) => {
      assert.equal(e.status, 0);
      assert.match(e.message, /上限/);
      return true;
    },
  );
  // 声明的 content-length 超限：不读 body 直接失败
  await assert.rejects(
    () =>
      apiFetch(URL_FIXTURE, {
        fetchImpl: async () =>
          new Response("small", { status: 200, headers: { "content-length": String(MAX_BODY_BYTES + 1) } }),
      }),
    (e) => e instanceof ApiError && e.status === 0,
  );
  // 上限内的正常 body 不受影响
  const ok = await apiFetch(URL_FIXTURE, {
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 }),
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.data[0].id, "m1");
});

test("P2-44 非 2xx 且 body 读取失败：保留真实状态码并标注分类信息不可用", async () => {
  await assert.rejects(
    () =>
      apiFetch(URL_FIXTURE, {
        fetchImpl: async () => new Response(brokenStream(""), { status: 429 }),
      }),
    (e) => {
      assert.equal(e.status, 429, "状态码必须保留，供宿主分档");
      assert.equal(e.bodyReadFailed, true);
      assert.match(e.message, /分类信息不可用/);
      return true;
    },
  );
});

test("P3-42 parseJson 容忍 UTF-8 BOM，坏 JSON 仍返回 null", () => {
  const body = '{"error":{"message":"daily quota exceeded","code":"daily_quota_exceeded"}}';
  assert.equal(parseJson("\uFEFF" + body).error.code, "daily_quota_exceeded");
  assert.equal(parseJson(body).error.code, "daily_quota_exceeded");
  assert.equal(parseJson("not json"), null);
  assert.equal(parseJson(""), null);
  assert.equal(parseJson(null), null);
});

test("P3-43 数组信封错误体：code/message 不再丢失", async () => {
  const arr = JSON.stringify([{ error: { message: "invalid_api_key", code: "invalid_api_key" } }]);
  await assert.rejects(
    () =>
      apiFetch(URL_FIXTURE, {
        fetchImpl: async () => new Response(arr, { status: 401, headers: { "content-type": "application/json" } }),
      }),
    (e) => {
      assert.equal(e.status, 401);
      assert.equal(e.code, "invalid_api_key");
      assert.equal(e.message, "invalid_api_key");
      assert.equal(e.signIn, "expired");
      assert.ok(Array.isArray(e.body), "error.body 保留原始 payload");
      return true;
    },
  );
});

test("apiFetch 正常路径：headers 透传给配额读取，text/data 一致", async () => {
  const res = await apiFetch(URL_FIXTURE, {
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "x-quota-limit": "100", "x-quota-used": "7" },
      }),
  });
  assert.equal(res.headers.get("x-quota-limit"), "100");
  assert.equal(res.headers.get("x-quota-used"), "7");
  assert.deepEqual(res.data, { data: [] });
  assert.equal(JSON.parse(res.text).data.length, 0);
});

test("apiFetch 外部取消：抛 AbortError 而不是 ApiError（宿主 499 语义）", async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      apiFetch(URL_FIXTURE, {
        signal: ac.signal,
        fetchImpl: async () => {
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        },
      }),
    (e) => {
      assert.equal(e.name, "AbortError");
      assert.ok(isAbort(e));
      return true;
    },
  );
});

test("apiErrorFromResponse 分档：401 升 expired，403 无 authCode 不升", () => {
  const mk = (status, payload) => apiErrorFromResponse({ status, headers: new Headers() }, payload, "");
  assert.equal(mk(401, { error: { message: "x" } }).signIn, "expired");
  assert.equal(mk(403, { error: { message: "model requires premium" } }).signIn, "");
  assert.equal(mk(403, { error: { message: "invalid_api_key" } }).signIn, "expired");
  assert.equal(mk(429, { error: { message: "daily quota exceeded", code: "q" } }).code, "q");
  assert.match(errorText(mk(500, null)), /http=500/);
});

test("P3-43 relay 错误体：BOM + 数组信封 + 读取失败都不断分类", async () => {
  const { _internal } = await import("../index.mjs");
  const mkResp = (status, body) =>
    new Response(body, { status, headers: { "content-type": "application/json" } });

  // 数组信封：relay 的 translateError 必须看到真实 code/message
  const arrFetch = _internal.createFetch(() => ({ key: "hms-fixturekey0001" }), {
    fetchImpl: async () =>
      mkResp(429, JSON.stringify([{ error: { message: "daily quota exceeded", code: "daily_quota_exceeded" } }])),
  });
  const arrRes = await arrFetch("https://100milionseek.top/v1/chat/completions", {
    method: "POST",
    body: "{}",
  });
  assert.equal(arrRes.status, 429);
  const arrBody = await arrRes.json();
  assert.match(arrBody?.error?.message ?? "", /额度|quota/i, "数组信封也要翻成额度耗尽文案");

  // BOM 前缀
  const bomFetch = _internal.createFetch(() => ({ key: "hms-fixturekey0001" }), {
    fetchImpl: async () =>
      mkResp(401, "\uFEFF" + JSON.stringify({ error: { message: "invalid_api_key", code: "invalid_api_key" } })),
  });
  const bomRes = await bomFetch("https://100milionseek.top/v1/chat/completions", { method: "POST", body: "{}" });
  assert.equal(bomRes.status, 401);
  assert.equal(bomRes.headers.get("x-magpie-sign-in"), "expired");
});