// tests/doctor.test.mjs — scripts/doctor.mjs HTTP 探针收尾语义回归。
// 只打本地 127.0.0.1 一次性服务器，绝不碰真实账号/上游。
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { httpRequest } from "../scripts/doctor.mjs";

/** 起一个本地服务器，handler 决定如何结束响应；返回 {url, close}。 */
async function localServer(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  return { url, close: () => new Promise((r) => server.close(r)) };
}

test("doctor HTTP 探针：上游半关闭截断 body 必须落结果，绝不永久挂死", async () => {
  // 声明 content-length:100 只发 3 字节，然后 socket.end()（FIN，非 destroy）：
  // Node 不触发 res 'end'，也不触发 req 'error'，socket 空闲计时器同样不响。
  const { url, close } = await localServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
    res.write("abc");
    res.socket.end();
  });
  try {
    const outcome = await Promise.race([
      httpRequest(url, { timeoutMs: 500 }).then(
        (v) => ({ kind: "resolved", v }),
        (e) => ({ kind: "rejected", message: String(e?.message ?? e) }),
      ),
      new Promise((r) => setTimeout(() => r({ kind: "PENDING" }), 3000)),
    ]);
    assert.notEqual(outcome.kind, "PENDING", "半关闭截断时 Promise 必须落结果（旧版只监听 end → 永久挂死）");
    assert.equal(outcome.kind, "rejected", "截断应报明确错误而不是把半截 body 当成功");
    assert.match(outcome.message, /断开|截断|完成前/, "错误文案要点明 body 未读满");
  } finally {
    await close();
  }
});

test("doctor HTTP 探针：正常完整响应仍原样 resolve（收尾改造不误伤成功路径）", async () => {
  const payload = JSON.stringify({ object: "list", data: [{ id: "deepseek-v4.1-flash-free" }] });
  const { url, close } = await localServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(payload);
  });
  try {
    const r = await httpRequest(url, { timeoutMs: 3000 });
    assert.equal(r.status, 200);
    assert.equal(r.text, payload);
    assert.equal(r.headers["content-type"], "application/json");
  } finally {
    await close();
  }
});
