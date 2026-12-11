#!/usr/bin/env node
// scripts/loadtest-gateway.mjs — 经 magpie 网关并发压测 hms provider（真机验证用）。
// 用法：node scripts/loadtest-gateway.mjs [--n 8] [--port 3425] [--model hms/deepseek-v4.1-flash-free]
// 只发最小请求（max_tokens 8），打印每个请求的状态/耗时/错误码，用于对照重试链是否生效。
//
// 1.4.16（P2-27）：--n 必须校验。旧版 Number() 直通，`--n 0` → 零请求却「合计 0/0 成功」exit 0
// （假绿），`--n 1e9` → 一次性物化十亿个 Promise 直接 OOM。
const argv = process.argv.slice(2);
const argOf = (f, d) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : d;
};
const intArg = (flag, fallback, min, max) => {
  const raw = argOf(flag, undefined);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || raw === "" || n < min || n > max) {
    console.error(`${flag} 必须是 ${min}..${max} 的整数（收到 ${JSON.stringify(raw)}）`);
    process.exit(2);
  }
  return n;
};

const N = intArg("--n", 8, 1, 64);
const PORT = intArg("--port", 3425, 1, 65_535);
const MODEL = argOf("--model", "hms/deepseek-v4.1-flash-free");
const URL = `http://127.0.0.1:${PORT}/v1/chat/completions`;

async function one(i) {
  const t0 = Date.now();
  const body = JSON.stringify({
    model: MODEL,
    max_tokens: 8,
    messages: [{ role: "user", content: `ping ${i} — reply with the single word ok` }],
  });
  try {
    const res = await fetch(URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(180_000),
    });
    const text = await res.text();
    let code = "";
    let msg = "";
    try {
      const j = JSON.parse(text);
      code = j?.error?.code ?? "";
      msg = j?.error?.message ?? "";
    } catch {
      msg = text.slice(0, 120);
    }
    return { i, status: res.status, ms: Date.now() - t0, code, msg };
  } catch (e) {
    return { i, status: 0, ms: Date.now() - t0, code: "fetch_error", msg: String(e?.message ?? e) };
  }
}

const t0 = Date.now();
const rows = await Promise.all(Array.from({ length: N }, (_, i) => one(i + 1)));
rows.sort((a, b) => a.i - b.i);
for (const r of rows) {
  console.log(
    `#${String(r.i).padStart(2)} ${String(r.status).padEnd(4)} ${String(r.ms).padStart(6)}ms ` +
      `${r.code ? `[${r.code}] ` : ""}${r.msg ? r.msg.slice(0, 100) : "ok"}`
  );
}
const ok = rows.filter((r) => r.status === 200).length;
const by = {};
for (const r of rows) by[r.status] = (by[r.status] || 0) + 1;
console.log(`\n合计 ${ok}/${N} 成功 · 状态分布 ${JSON.stringify(by)} · 墙钟 ${Date.now() - t0}ms`);
process.exit(ok === N ? 0 : 1);
