#!/usr/bin/env node
// scripts/bench-distinct.mjs — 关键对照实验：并发请求「钉在同一把 Key」vs「分散到不同账号」。
// 站点每账号 5 并发（/api/status 的 allowance.session_limit），超出后排队 → 极慢 / 被掐 / 429。
// 用法：node scripts/bench-distinct.mjs --n 8 --mode pinned|spread [--stagger 200]
// 走 node:https + keepAlive（并发握手在站点过载时会被 Connect Timeout 掐掉）。
//
// 1.4.16（P2-26）：修三处会让对照实验失真的问题
//   · --mode 不校验 → 打错字（pinnedd）会静默按 spread 跑，两臂其实同一模式，结论作废
//   · 空池不守卫 → keys[i % 0] = undefined，回调里 key.slice(-4) 抛 TypeError 崩进程
//   · 只监听 res 'end' → 上游发完头就断（keepAlive 连接被重置）时既不 end 也不把错误交给
//     req，Promise 永不 settle，脚本挂死；补 res 'error' / 'aborted' 收尾
//   · 端口写死 443 且只用 https → BASE 带端口或 http 时打错地址
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import { BASE, DEFAULT_MODEL } from "../src/config.mjs";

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

const N = intArg("--n", 8, 1, 40);
const MODE = argOf("--mode", "spread");
if (MODE !== "pinned" && MODE !== "spread") {
  console.error(`--mode 只能是 pinned 或 spread（收到 ${JSON.stringify(MODE)}）`);
  process.exit(2);
}
const STAGGER = intArg("--stagger", 250, 0, 10_000);

const AUTH = process.env.MAGPIE_AUTH_FILE || join(homedir(), ".config", "magpie", "plugin-auth.json");
let auth;
try {
  auth = JSON.parse(readFileSync(AUTH, "utf8"));
} catch (e) {
  console.error(`读不到登录态 ${AUTH}：${e?.message ?? e}`);
  process.exit(2);
}
const keys = Object.entries(auth ?? {})
  .filter(([slot, v]) => (slot === "hms" || slot.startsWith("hms#")) && typeof v?.key === "string")
  .map(([, v]) => v.key);
if (keys.length === 0) {
  console.error(`${AUTH} 里没有 hms Key`);
  process.exit(2);
}
if (MODE === "spread" && keys.length < 2) {
  console.error(`spread 模式至少需要 2 把 Key，当前只有 ${keys.length} 把（对照实验无意义）`);
  process.exit(2);
}
const keyOf = (i) => (MODE === "pinned" ? keys[0] : keys[i % keys.length]);

const agent = new https.Agent({ keepAlive: true, maxSockets: Math.max(4, N), maxFreeSockets: 8 });
const u = new URL(`${BASE}/chat/completions`);
const isHttps = u.protocol === "https:";
const client = isHttps ? https : http;
const PORT = Number(u.port) || (isHttps ? 443 : 80);

function one(i) {
  const key = keyOf(i);
  const keyTail = `…${String(key).slice(-4)}`;
  const payload = JSON.stringify({
    model: DEFAULT_MODEL,
    max_tokens: 8,
    messages: [{ role: "user", content: `distinct ${i + 1} — reply with ok` }],
  });
  const t = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const done = (row) => {
      if (settled) return;
      settled = true;
      resolve({ i: i + 1, ms: Date.now() - t, tail: keyTail, ...row });
    };
    const req = client.request(
      {
        hostname: u.hostname,
        port: PORT,
        path: `${u.pathname}${u.search}`,
        method: "POST",
        agent: isHttps ? agent : undefined,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          authorization: `Bearer ${key}`,
        },
        timeout: 300_000,
      },
      (res) => {
        const chunks = [];
        let code = "";
        const finish = (note) => {
          if (!code) {
            try {
              code = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.error?.code ?? "";
            } catch {
              /* 非 JSON */
            }
          }
          done({ status: res.statusCode, code: note || code });
        };
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => finish(""));
        // 上游发完响应头就断（连接重置）：既不会 end，也不会把错误交给 req → 必须自己收尾
        res.on("error", (e) => finish(String(e?.code || e.message)));
        res.on("aborted", () => finish("aborted"));
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => done({ status: 0, code: String(e?.code || e.message) }));
    req.write(payload);
    req.end();
  });
}

const t0 = Date.now();
const pending = [];
for (let i = 0; i < N; i += 1) {
  pending.push(one(i));
  if (STAGGER) await new Promise((r) => setTimeout(r, STAGGER));
}
const rows = (await Promise.all(pending)).sort((a, b) => a.i - b.i);
for (const r of rows) {
  console.log(`#${String(r.i).padStart(2)} ${r.tail} ${String(r.status).padEnd(4)} ${String(r.ms).padStart(7)}ms ${r.code}`);
}
const by = {};
for (const r of rows) by[r.status] = (by[r.status] || 0) + 1;
const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
console.log(
  `\n${MODE}: 成功 ${by[200] || 0}/${N} · 状态 ${JSON.stringify(by)} · 墙钟 ${Date.now() - t0}ms · ` +
    `p50 ${ms[Math.floor(ms.length / 2)]}ms · max ${ms[ms.length - 1]}ms`
);
agent.destroy();
process.exit((by[200] || 0) === N ? 0 : 1);
