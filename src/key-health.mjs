// src/key-health.mjs — 账号健康状态：谁在冷却、为什么、到什么时候。
//
// 为什么需要它：key-pool 只能给出"还有哪些 Key"，不知道哪把已经废了。
// 18 把账号里若有一半今日额度耗尽，每个请求都要从第一把开始白撞 429 ——
// 撞一次就是一次真实往返（实测每次 300~900ms），还额外给站点风控加计数。
// 这里把失败结果记下来（持久化），下一次直接跳过冷却中的账号。
//
// 设计取舍：
// · 只存 Key 的 SHA-256 指纹前缀，**绝不落盘明文 Key**；
// · 冷却到期自动失效，不需要人工清理；成功一次即清除该 Key 的所有记录；
// · 文件读不到 / 格式坏了 → 静默降级为"全部健康"，不影响请求；
// · 写盘用 临时文件 + rename 原子替换，避免半截文件。
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const DEFAULT_FILE = join(homedir(), ".config", "magpie", "100milionseek-health.json");

/** 各类失败的默认冷却时长（毫秒）；quota 走站点给的 reset_at，拿不到就等次日 UTC 0 点。 */
export const COOLDOWN_MS = Object.freeze({
  quota: 0, // 0 = 由 resolveUntil 按 reset_at / 次日零点算
  session: 10_000, // 429 session_limit_reached：槽位按 p50 latency（29.3s）才释放，2s 等于立刻自撞
  rate: 60_000, // 429 但既不是额度也不是并发槽位（WAF / RPM / 无 code）：分钟级冷却，绝不按日
  busy: 15_000, // 503 upstream_busy：站点过载，15s 后再说
  auth: 6 * 60 * 60_000, // 401：凭据失效，6h 内别再用它试
});

/** 账本文件的外部改动（含人工删除）最多这么久就会被看到一次。 */
const RELOAD_MS = 3_000;

/** 下次 UTC 零点（站点额度按 UTC 日重置）。 */
function nextUtcMidnight(nowMs) {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/** 把「重置时刻」归一成毫秒时间戳：支持 ISO 串 / 秒 / 毫秒。 */
function toMs(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value > 1e12 ? value : value * 1000; // 秒 → 毫秒
  }
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? t : null;
}

/** Key → 指纹（只留 16 位，足够区分，且不可反推）。 */
export function fingerprint(key) {
  return createHash("sha256").update(String(key)).digest("hex").slice(0, 16);
}

/**
 * @param {{file?:string, now?:() => number, persist?:boolean}} [opts]
 */
export function createKeyHealth(opts = {}) {
  const file = opts.file || process.env.HMS_HEALTH_FILE || DEFAULT_FILE;
  const now = opts.now || Date.now;
  const persist = opts.persist !== false;
  /** @type {Record<string,{until:number,kind:string,fails:number,at:number}>} */
  let state = null;
  let stateAt = 0;
  // 成功清除墓碑：merge-on-save 不得把本实例刚 markSuccess 清掉的旧失败记录从磁盘复活
  const cleared = new Map(); // fp -> 清除时刻
  // 清除墓碑必须跨实例共享：只记在本实例内存里时，实例 B markSuccess 清掉的冷却，
  // 会被实例 A 的下一次 save 从磁盘/自己的旧内存整条复活（P2-62）。
  const tombFile = `${file}.cleared.json`;
  const TOMB_TTL_MS = 24 * 60 * 60_000;
  const readTombs = () => {
    try {
      const raw = JSON.parse(readFileSync(tombFile, "utf8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [fp, at] of Object.entries(raw)) {
          const t = Number(at) || 0;
          if (t > (cleared.get(fp) ?? 0)) cleared.set(fp, t);
        }
      }
    } catch {
      /* 没有墓碑文件 = 没有任何外部清除 */
    }
  };
  const writeTombs = () => {
    if (!persist) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const t = now();
      const obj = {};
      for (const [fp, at] of cleared) {
        if (t - at > TOMB_TTL_MS) { cleared.delete(fp); continue; }
        obj[fp] = at;
      }
      const tmp = `${tombFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      writeFileSync(tmp, JSON.stringify(obj), "utf8");
      renameSync(tmp, tombFile);
    } catch {
      /* 墓碑写失败不影响请求链路 */
    }
  };

  const load = () => {
    // 3s 一次的软刷新：人工删掉/改写账本文件、或 doctor/CLI 另起进程写的状态，
    // 运行中的插件最多 3s 就能看到（1.3.4 之前是进程内永久缓存，删了也没用）。
    if (state && now() - stateAt < RELOAD_MS) return state;
    state = {};
    stateAt = now();
    readTombs();
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [fp, rec] of Object.entries(raw)) {
          const until = toMs(rec?.until) ?? 0;
          if (until > now()) {
            const c = cleared.get(fp);
            if (c != null && c >= (Number(rec?.at) || 0)) continue;
            state[fp] = {
              until,
              kind: String(rec?.kind || "unknown"),
              fails: Math.max(1, Number(rec?.fails) || 1),
              at: Number(rec?.at) || now(),
            };
          }
        }
      }
    } catch {
      /* 读不到 / 坏 JSON：当作全部健康 */
    }
    return state;
  };

  const save = () => {
    if (!persist) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      // 写前重读磁盘并按指纹合并（until 取 max）：多实例/多进程并发写不再整份覆盖丢键（P2-14）
      readTombs();
      const merged = {};
      for (const [fp, rec] of Object.entries(load())) {
        const c = cleared.get(fp);
        if (c != null && c >= (Number(rec?.at) || 0)) continue; // 已被（任一实例）成功清除
        merged[fp] = rec;
      }
      try {
        const disk = JSON.parse(readFileSync(file, "utf8"));
        if (disk && typeof disk === "object" && !Array.isArray(disk)) {
          for (const [fp, rec] of Object.entries(disk)) {
            const until = toMs(rec?.until) ?? 0;
            if (until <= now()) continue;
            // 本实例已成功清除、且磁盘记录是清除前的旧失败 → 不复活
            const clearAt = cleared.get(fp);
            if (clearAt != null && (Number(rec?.at) || 0) <= clearAt) continue;
            const cur = merged[fp];
            if (!cur || until > cur.until) {
              merged[fp] = {
                until,
                kind: String(rec?.kind || "unknown"),
                fails: Math.max(1, Number(rec?.fails) || 1),
                at: Number(rec?.at) || now(),
              };
            }
          }
        }
      } catch {
        /* 磁盘读不到就用内存态 */
      }
      // 唯一 tmp 名：固定 .tmp 会被并发写互踩（rename 竞态）
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      writeFileSync(tmp, JSON.stringify(merged, null, 2), "utf8");
      renameSync(tmp, file);
      state = merged;
      stateAt = now();
    } catch {
      /* 写盘失败不影响请求链路 */
    }
  };

  /** 现在还在冷却里的指纹集合（顺带清掉过期的）。 */
  function coolingSet() {
    const s = load();
    const t = now();
    const out = new Set();
    let dirty = false;
    for (const [fp, rec] of Object.entries(s)) {
      if (rec.until > t) out.add(fp);
      else {
        delete s[fp];
        dirty = true;
      }
    }
    if (dirty) save();
    return out;
  }

  /** 由失败信息算出冷却截止时刻。 */
  function resolveUntil(kind, { retryAfterSec, resetAt } = {}) {
    const t = now();
    const fixed = COOLDOWN_MS[kind] ?? COOLDOWN_MS.busy;
    if (kind === "quota") {
      // 站点按 UTC 日重置：冷却封顶到次日零点，远未来 reset_at 不会把号锁 260 年（P2-15）
      const cap = nextUtcMidnight(t);
      const reset = toMs(resetAt);
      if (reset && reset > t) return Math.min(reset, cap);
      const fromRetry = Number(retryAfterSec);
      if (Number.isFinite(fromRetry) && fromRetry > 0) {
        return Math.min(t + fromRetry * 1000, cap);
      }
      return cap;
    }
    const fromRetry = Number(retryAfterSec);
    if (kind === "busy" && Number.isFinite(fromRetry) && fromRetry > 0) {
      // 站点建议 20s，但别超过 2 分钟
      return t + Math.min(fromRetry * 1000, 120_000);
    }
    return t + fixed;
  }

  return {
    /** 这把 Key 是否在冷却中 */
    isCooling(key) {
      return coolingSet().has(fingerprint(key));
    },

    /** 记一次失败（kind: quota | session | busy | auth） */
    markFailure(key, kind, info = {}) {
      const fp = fingerprint(key);
      const s = load();
      const prev = s[fp];
      const until = resolveUntil(kind, info);
      s[fp] = {
        until,
        kind: String(kind),
        fails: (prev?.fails ?? 0) + 1,
        at: now(),
      };
      save();
      return until;
    },

    /** 成功一次就清掉该 Key 的失败记录（半开探测成功的语义） */
    markSuccess(key) {
      const fp = fingerprint(key);
      const s = load();
      cleared.set(fp, now());
      writeTombs();
      if (s[fp]) {
        delete s[fp];
        save();
        return true;
      }
      return false;
    },

    /** 诊断快照：给 usage / CLI 用 */
    snapshot() {
      const s = load();
      const t = now();
      const rows = Object.entries(s)
        .filter(([, rec]) => rec.until > t)
        .map(([fp, rec]) => ({
          fp,
          kind: rec.kind,
          fails: rec.fails,
          until: rec.until,
          secondsLeft: Math.max(0, Math.round((rec.until - t) / 1000)),
        }))
        .sort((a, b) => b.until - a.until);
      return { cooling: rows.length, rows };
    },

    /** 测试用：清空内存状态并重读文件 */
    reset() {
      state = null;
      stateAt = 0;
    },
  };
}
