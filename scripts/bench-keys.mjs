#!/usr/bin/env node
// scripts/bench-keys.mjs — 真机对照：插件在「N 并发」下的表现（含/不含插件内并发闸）。
//
// 现场（2026-12-01 实测，站点 state=degraded）：
//   · 10 并发（同一把 Key，不闸）→ 10/10 200，尾延迟 90s+
//   · 24 并发（同一把 Key）      → 10×200 + 12×503 upstream_saturated + 2×524
//   · 24 并发（分散 18 把 Key）  → 6×200 + 13×503 + 5×524   ← 换号救不了饱和
// 所以对照的是「有没有把在途压到阈值以下」：
//   node scripts/bench-keys.mjs --n 24 --inflight 8   # 1.4.0 默认行为
//   node scripts/bench-keys.mjs --n 24 --inflight 0   # 等价 1.3.4（无闸）
//   node scripts/bench-keys.mjs --n 24 --inflight 0 --only   # 再加「不换号」
//
// 数据安全（1.4.16，P2-25）：压测会真的产生 429/401/200，而 key-health 默认把结果写进
// 生产账本 ~/.config/magpie/100milionseek-health.json —— 一次压测就能把 18 把真号写成
// 冷却，或用一个 200 抹掉某把号真实的额度冷却记录。所以这里强制把账本指到 tmpdir，
// 且只在进程内生效；同时读 Key 与 key-pool 同源（MAGPIE_AUTH_FILE）。
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { BASE, MODELS_PATH, DEFAULT_MODEL } from "../src/config.mjs";
import { createFetch } from "../src/relay.mjs";
import { createKeyPool } from "../src/key-pool.mjs";

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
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

const N = intArg("--n", 12, 1, 48);
const INFLIGHT = intArg("--inflight", 8, 0, 64);
const ONLY = has("--only"); // 不换号（等价「池子里只有一把 Key」）
const NO_KEYS = ONLY;

const AUTH = process.env.MAGPIE_AUTH_FILE || join(homedir(), ".config", "magpie", "plugin-auth.json");
const HEALTH_FILE = process.env.HMS_HEALTH_FILE || join(tmpdir(), `hms-bench-health-${process.pid}.json`);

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
const startKey = keys[0];
const tail = (k) => `…${String(k).slice(-4)}`;

// 关键：healthFile 指向 tmpdir，压测结果绝不写生产账本（P2-25）
const pool = createKeyPool("hms", { path: AUTH, healthFile: HEALTH_FILE });
pool.reset();

const fetchImpl = createFetch(async () => ({ type: "api", key: startKey }), {
  base: BASE,
  modelsPath: MODELS_PATH,
  maxInflight: INFLIGHT,
  keyFailover: !NO_KEYS,
  fallbackKeys: (k) => pool.candidates(k),
  health: pool.health,
});

console.log(
  `起跑 Key ${tail(startKey)} · 池 ${keys.length} 把 · 并发 ${N} · 并发闸 ${INFLIGHT || "关"} · ` +
    `换号 ${NO_KEYS ? "关" : "开"} · 健康账本 ${HEALTH_FILE}`
);

const t0 = Date.now();
const rows = await Promise.all(
  Array.from({ length: N }, (_, i) => {
    const t = Date.now();
    const body = JSON.stringify({
      model: DEFAULT_MODEL,
      max_tokens: 8,
      messages: [{ role: "user", content: `bench ${i + 1} — reply with ok` }],
    });
    return fetchImpl(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    })
      .then(async (res) => {
        const text = await res.text(); // 必须读空：并发闸的槽位挂到流结束才释放
        let code = "";
        try {
          code = JSON.parse(text)?.error?.code ?? "";
        } catch {
          code = text.slice(0, 24);
        }
        return { i: i + 1, status: res.status, ms: Date.now() - t, code };
      })
      .catch((e) => ({ i: i + 1, status: 0, ms: Date.now() - t, code: String(e?.message ?? e) }));
  })
);

rows.sort((a, b) => a.i - b.i);
for (const r of rows) {
  console.log(`#${String(r.i).padStart(2)} ${String(r.status).padEnd(4)} ${String(r.ms).padStart(7)}ms ${r.code}`);
}
const by = {};
for (const r of rows) by[r.status] = (by[r.status] || 0) + 1;
const ok = by[200] || 0;
const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
console.log(
  `\n成功 ${ok}/${N} · 状态 ${JSON.stringify(by)} · 墙钟 ${Date.now() - t0}ms · ` +
    `p50 ${ms[Math.floor(ms.length / 2)]}ms · max ${ms[ms.length - 1]}ms · 冷却中 ${pool.summary().cooling}/${pool.summary().total}`
);
process.exit(ok === N ? 0 : 1);
