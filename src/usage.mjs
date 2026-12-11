// src/usage.mjs — 读 x-quota-* 响应头，产出 magpie 的配额窗口。
// 缓存是进程级单例：同一账号在多个 provider 实例 / 多次 hook 调用之间共享，
// 并发调用走 singleflight，上游失败时退回上次成功的旧值（stale-while-error），
// 避免把「暂时取不到额度」这种可容忍状态升级成 Magpie UI 的超时错误。
import { QUOTA_HEADERS, QUOTA_WINDOW_MS, USAGE_TIMEOUT_MS, USAGE_STALE_MS, MODELS_PATH } from "./config.mjs";
import { apiFetch, errorText, ApiError, numberOrNull, isQuotaExhaustedText } from "./http.mjs";
import { apiKeyOf } from "./auth.mjs";
import { keyFingerprint } from "./cache-key.mjs";
import { createTtlCache, singleflight } from "./cache.mjs";

// 只认有限 number 与非空白数字串（含千分位逗号）；null/""/空白/布尔/数组/对象一律 null。
// Number(null/""/false/[])=0 会骗过 isFinite，把「没报的额度」伪造成 0（P1-1）。
// 与 auth.quotaNum 共用同一守卫（http.numberOrNull），杜绝两份实现口径漂移。
const num = numberOrNull;

/** 下次 UTC 零点（站点额度按 UTC 日重置）——耗尽/缺 reset 时的兜底重置时刻。 */
function nextUtcMidnight(nowMs) {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function readQuota(headers) {
  if (!headers || typeof headers.get !== "function") return null;
  const limit = num(headers.get(QUOTA_HEADERS.limit));
  const used = num(headers.get(QUOTA_HEADERS.used));
  const remaining = num(headers.get(QUOTA_HEADERS.remaining));
  const resetRaw = headers.get(QUOTA_HEADERS.reset);
  if (limit == null && used == null && remaining == null) return null;
  let resetsAt = null;
  if (resetRaw) {
    const n = num(resetRaw);
    // 兼容秒级 epoch 与 ISO 字符串
    if (n != null) resetsAt = n < 1e12 ? n * 1000 : n;
    else {
      const t = Date.parse(resetRaw);
      if (Number.isFinite(t)) resetsAt = t;
    }
  }
  return { limit, used, remaining, resetsAt };
}

export function buildUsage(quota) {
  if (!quota) return { plan: "100 Million Seek", windows: [] };
  const limit = quota.limit ?? (quota.used != null && quota.remaining != null ? quota.used + quota.remaining : null);
  const amount = quota.used ?? (limit != null && quota.remaining != null ? limit - quota.remaining : null);
  const remaining = quota.remaining ?? (limit != null && amount != null ? limit - amount : null);
  const resetsAt = quota.resetsAt ?? nextUtcMidnight(Date.now());
  // Magpie 规定 used 是百分比(0-100)，amount/limit 才是按数量计时。
  // 上游 x-quota-used 是绝对 token 数：塞进 used 会被当百分比 → UI 显示「剩余 0%」。
  // 百分比与绝对量都给，宿主自己按 amount/limit 算用量，display 直接显示剩余。
  const usedPct = amount != null && limit ? Math.min(100, Math.max(0, (amount / limit) * 100)) : null;
  const remainingText = remaining != null ? `${remaining.toLocaleString()} tokens left` : "";
  return {
    plan: "100 Million Seek · 每日额度",
    windows: [
      {
        name: "每日 Token 额度（UTC）",
        used: usedPct == null ? undefined : Math.round(usedPct * 100) / 100,
        amount,
        limit,
        resetsAt,
        span: QUOTA_WINDOW_MS / 1000, // 宿主契约 span 单位是秒（P2-6）
        unit: "token",
        display: amount != null && limit != null
          ? `${amount.toLocaleString()} / ${limit.toLocaleString()} tokens${remainingText ? " · " + remainingText : ""}`
          : "",
      },
    ],
  };
}

export function usageError(error, signIn = "kept") {
  return { plan: "100 Million Seek", windows: [], error: errorText(error), signIn };
}

/** 额度耗尽窗口：used=100% 让宿主把账号排到队尾（P1-2）；limit 取上次成功值，缺则省略。 */
export function exhaustedUsage(limit, resetsAt) {
  const lim = num(limit);
  return {
    plan: "100 Million Seek · 每日额度",
    windows: [
      {
        name: "每日 Token 额度（UTC）",
        used: 100,
        remaining: 0,
        ...(lim != null ? { amount: lim, limit: lim } : {}),
        ...(resetsAt != null ? { resetsAt } : {}),
        span: QUOTA_WINDOW_MS / 1000,
        unit: "token",
        display: lim != null ? `${lim.toLocaleString()} / ${lim.toLocaleString()} tokens · 0 tokens left` : "今日额度已耗尽",
      },
    ],
  };
}

// ---- 进程内共享缓存（挂 globalThis，跨模块实例共享，P1-5）--------------------
// 存 24h，实际新鲜度由调用方的 ttlMs 判定；stale 窗口用于失败兜底。
const SHARED = (globalThis[Symbol.for("magpie-100milionseek.usage.v1")] ??= {
  store: createTtlCache({ ttlMs: 24 * 60 * 60_000, staleMs: USAGE_STALE_MS }),
  inflight: new Map(),
  fail: new Map(), // cacheKey -> {at, value}：失败 5s 负缓存（P2-9）
});
const usageStore = SHARED.store;
const usageInflight = SHARED.inflight;
const usageFail = SHARED.fail;
const USAGE_FAIL_TTL_MS = 5_000;

export const usageStats = { hit: 0, miss: 0, upstream: 0, coalesced: 0, stale: 0, error: 0 };

export function resetUsageCache() {
  usageStore.clear();
  usageInflight.clear();
  usageFail.clear();
  for (const k of Object.keys(usageStats)) usageStats[k] = 0;
}

/** 从响应头 / 响应体读配额的共用逻辑。 */
function quotaOf(res) {
  return readQuota(res?.headers) ?? readQuotaFromBody(res?.data);
}

/**
 * magpie 的 usage hook 工厂。
 * @param {() => any} getAuth
 * @param {{base?:string,ttlMs?:number,staleMs?:number,timeoutMs?:number,signal?:AbortSignal,fetchImpl?:Function,dispatcher?:object,now?:()=>number}} [opts]
 */
export function createUsage(getAuth, opts = {}) {
  const base = String(opts.base || "https://100milionseek.top/v1").replace(/\/+$/, "");
  const ttl = Math.max(1_000, Number(opts.ttlMs) || 30_000);
  const timeoutMs = Math.max(500, Number(opts.timeoutMs) || USAGE_TIMEOUT_MS);
  const now = opts.now || Date.now;

  return async function usage(callOpts = {}) {
    const callSignal = callOpts?.signal ?? opts.signal;
    let auth;
    try {
      auth = await getAuth();
    } catch (e) {
      return usageError(e);
    }
    const key = apiKeyOf(auth);
    if (!key) return usageError("未登录");

    const cacheKey = `${base}|${keyFingerprint(key)}`;
    const fresh = usageStore.peek(cacheKey);
    if (fresh && fresh.age < ttl) {
      usageStats.hit += 1;
      return fresh.value;
    }
    // 失败 5s 负缓存：上游抖动时 GUI 轮询不再每次都打上游（P2-9）
    const failed = usageFail.get(cacheKey);
    if (failed && now() - failed.at < USAGE_FAIL_TTL_MS) {
      usageStats.hit += 1;
      return failed.value;
    }

    const signInOf = (e) =>
      e?.signIn === "expired" || e?.status === 401 ? "expired" : "kept";
    const rememberFail = (value) => {
      usageFail.set(cacheKey, { at: now(), value });
      return value;
    };

    const pending = usageInflight.has(cacheKey);
    // coalesced 必须在 fn 外计：singleflight 只对首个调用者执行 fn（其余直接拿现有
    // promise，fn 不跑），把计数放 fn 里则首个调用者 pending=false → 恒 0（假统计）。
    if (pending) usageStats.coalesced += 1;
    try {
      return await singleflight(usageInflight, cacheKey, async () => {
        // 排队期间别人可能已经刷好了
        const again = usageStore.peek(cacheKey);
        if (again && again.age < ttl) {
          usageStats.hit += 1;
          return again.value;
        }
        usageStats.miss += 1;
        try {
          const res = await apiFetch(`${base}${MODELS_PATH}`, {
            method: "GET",
            timeoutMs,
            signal: callSignal,
            fetchImpl: opts.fetchImpl,
            dispatcher: opts.dispatcher,
            proxy: opts.proxy,
            headers: { authorization: `Bearer ${key}` },
          });
          const value = buildUsage(quotaOf(res));
          usageStore.set(cacheKey, value);
          usageFail.delete(cacheKey);
          usageStats.upstream += 1;
          return value;
        } catch (e) {
          const quotaLike = isQuotaExhaustedText(`${e?.code ?? ""} ${e?.message ?? ""}`);
          if (e instanceof ApiError && e.status === 429 && quotaLike) {
            // 额度耗尽：used=100% 让宿主排队尾；limit 取上次成功值，缺则省略（P1-2）
            const lastGood = usageStore.getStale(cacheKey);
            const lastLimit = lastGood?.windows?.[0]?.limit;
            const value = exhaustedUsage(lastLimit, nextUtcMidnight(now()));
            usageStats.upstream += 1;
            return rememberFail(value); // 短 TTL，不当成功钉 5 分钟
          }
          // 上游抖动 / 超时：有旧值继续用，绝不让 UI 变红；都带上 signIn（P2-9）
          const stale = usageStore.getStale(cacheKey);
          if (stale) {
            usageStats.stale += 1;
            return rememberFail(stale);
          }
          usageStats.error += 1;
          return rememberFail(usageError(e, signInOf(e)));
        }
      });
    } catch (e) {
      const stale = usageStore.getStale(cacheKey);
      if (stale) {
        usageStats.stale += 1;
        return rememberFail(stale);
      }
      usageStats.error += 1;
      return rememberFail(usageError(e, signInOf(e)));
    }
  };
}

function readQuotaFromBody(data) {
  const q = data?.quota ?? data?.usage ?? data;
  if (!q || typeof q !== "object") return null;
  const limit = num(q.limit ?? q.total);
  const used = num(q.used);
  const remaining = num(q.remaining);
  if (limit == null && used == null && remaining == null) return null;
  return { limit, used, remaining, resetsAt: null };
}
