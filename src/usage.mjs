// src/usage.mjs — 读 x-quota-* 响应头，产出 magpie 的配额窗口。
// 缓存是进程级单例：同一账号在多个 provider 实例 / 多次 hook 调用之间共享，
// 并发调用走 singleflight，上游失败时退回上次成功的旧值（stale-while-error），
// 避免把「暂时取不到额度」这种可容忍状态升级成 Magpie UI 的超时错误。
import { QUOTA_HEADERS, QUOTA_WINDOW_MS, USAGE_TIMEOUT_MS, USAGE_STALE_MS, MODELS_PATH } from "./config.mjs";
import { apiFetch, errorText, ApiError, numberOrNull, isQuotaExhaustedText, isAbort } from "./http.mjs";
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

/** reset 最远只认 400 天：再远一律当异常值兜底（normalizeReset 与 buildUsage 共用，避免口径漂移）。 */
const RESET_MAX_AHEAD_MS = 400 * 24 * 60 * 60_000;

/**
 * 把上游给的 reset 值归一成毫秒时间戳。
 * 与 key-health.toMs 同口径（P2-15 复用）：拒绝负数/零/NaN/Infinity，
 * 数值 <1e12 视为秒→毫秒；额外加 nowMs 下限——过去时间戳会让宿主判定「已重置」
 * 从而提前放行已耗尽的账号（P2-35）。超远未来（>now+400天）兜底到次日 UTC 零点。
 */
function normalizeReset(raw, nowMs) {
  if (raw == null || raw === "") return null;
  const n = num(raw);
  let ms = null;
  if (n != null) {
    if (!Number.isFinite(n) || n <= 0) return null;
    ms = n < 1e12 ? n * 1000 : n;
  } else {
    const t = Date.parse(String(raw));
    if (!Number.isFinite(t)) return null;
    ms = t;
  }
  // 过去时间 → 无效（宿主会当「已重置」）
  if (ms <= nowMs) return null;
  // 超远未来（>400天）→ 兜底到次日零点，避免公元 33658 年之类的异常值
  if (ms > nowMs + RESET_MAX_AHEAD_MS) return nextUtcMidnight(nowMs);
  return ms;
}

function readQuota(headers, nowMs) {
  if (!headers || typeof headers.get !== "function") return null;
  const limit = num(headers.get(QUOTA_HEADERS.limit));
  const used = num(headers.get(QUOTA_HEADERS.used));
  const remaining = num(headers.get(QUOTA_HEADERS.remaining));
  const resetRaw = headers.get(QUOTA_HEADERS.reset);
  if (limit == null && used == null && remaining == null) return null;
  const resetsAt = normalizeReset(resetRaw, nowMs ?? Date.now());
  return { limit, used, remaining, resetsAt };
}

/** 非负整数钳位：上游偶尔返回负数或浮点，展示层不接受（P3-36）。 */
function clampNonNeg(v) {
  if (v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.floor(n));
}

export function buildUsage(quota) {
  if (!quota) return { plan: "100 Million Seek", windows: [] };
  const now = Date.now();
  const rawLimit = quota.limit ?? (quota.used != null && quota.remaining != null ? quota.used + quota.remaining : null);
  const rawAmount = quota.used ?? (rawLimit != null && quota.remaining != null ? rawLimit - quota.remaining : null);
  const rawRemaining = quota.remaining ?? (rawLimit != null && rawAmount != null ? rawLimit - rawAmount : null);
  // 负值钳位到 0：避免出现 "50 / -100 tokens · -150 tokens left"（P3-36）
  const limit = clampNonNeg(rawLimit);
  const amount = clampNonNeg(rawAmount);
  const remaining = clampNonNeg(rawRemaining);
  // resetsAt 必须落在 (now, now+400天] 内：调用方可能直传旧值/异常值（不经过 readQuota），
  // 这里与 normalizeReset 同口径再守一次，过去时间与公元 33658 年都兜底到次日零点（P2-35）。
  const rawReset = quota.resetsAt;
  const resetOk =
    typeof rawReset === "number" &&
    Number.isFinite(rawReset) &&
    rawReset > now &&
    rawReset <= now + RESET_MAX_AHEAD_MS;
  const resetsAt = resetOk ? rawReset : nextUtcMidnight(now);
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
  at: new Map(), // cacheKey -> 上次成功的时刻（按写入方时钟）：新鲜度判定与注入 now 同口径（P3-50）
});
const usageStore = SHARED.store;
const usageInflight = SHARED.inflight;
const usageFail = SHARED.fail;
const usageAt = (SHARED.at ??= new Map());
const USAGE_FAIL_TTL_MS = 5_000;

export const usageStats = { hit: 0, miss: 0, upstream: 0, coalesced: 0, stale: 0, error: 0 };

export function resetUsageCache() {
  usageStore.clear();
  usageInflight.clear();
  usageFail.clear();
  usageAt.clear();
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

  // 交出前深拷 windows：缓存对象是进程级共享的（同 key 跨实例、stale 24h），
  // 浅 spread 只护住 plan，消费方就地写 windows[0] 会污染该账号后续所有读取（P3-53）。
  const cloneUsage = (v) => {
    if (!v || typeof v !== "object") return v;
    const out = { ...v };
    // 标记只在克隆体上剥掉：singleflight 把同一个结果对象交给所有加入者，
    // 就地 delete 会让先返回的调用方把标记抹掉，后一个加入者就看不到取消了。
    delete out.__hmsAbort;
    if (Array.isArray(v.windows)) {
      out.windows = v.windows.map((w) => (w && typeof w === "object" ? { ...w } : w));
    }
    return out;
  };

  const run = async (callOpts, force) => {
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
    // 新鲜度按「上次成功时刻」判，且与负缓存共用同一个 now()：注入假时钟时
    // 两者必须同口径，否则 TTL 到了仍命中旧值（P3-50，与 key-pool 假时钟同族）。
    const freshAt = usageAt.get(cacheKey);
    const fresh = freshAt != null && now() - freshAt < ttl ? usageStore.peek(cacheKey) : null;
    if (!force && fresh) {
      usageStats.hit += 1;
      return fresh.value;
    }
    // 失败 5s 负缓存：上游抖动时 GUI 轮询不再每次都打上游（P2-9）
    const failed = usageFail.get(cacheKey);
    if (!force && failed && now() - failed.at < USAGE_FAIL_TTL_MS) {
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
        const againAt = usageAt.get(cacheKey);
        const again = againAt != null && now() - againAt < ttl ? usageStore.peek(cacheKey) : null;
        if (!force && again) {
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
          const quota = quotaOf(res);
          if (!quota) {
            // 200 但没有任何额度头：空窗口绝不能当成功缓存，否则一次降级响应就
            // 覆盖 last-good，之后上游真挂时兜底捞回的是空壳（P2-58，models 空目录纪律的孪生）。
            const staleNoQuota = usageStore.getStale(cacheKey, now());
            if (staleNoQuota) {
              usageStats.stale += 1;
              return rememberFail(staleNoQuota);
            }
            usageStats.error += 1;
            return rememberFail(usageError("上游未提供额度头", "kept"));
          }
          const value = buildUsage(quota);
          usageStore.set(cacheKey, value, now());
          usageAt.set(cacheKey, now());
          usageFail.delete(cacheKey);
          usageStats.upstream += 1;
          return value;
        } catch (e) {
          // 宿主取消（关额度卡片/切页）不是上游故障：写进 5s 负缓存会让下一次
          // **正常**调用直接命中「已取消」且零上游请求（P2-46，models 的 P3-33 孪生）。
          if (callSignal?.aborted || isAbort(e)) {
            const staleOnAbort = usageStore.getStale(cacheKey, now());
            if (staleOnAbort) {
              usageStats.stale += 1;
              return { ...staleOnAbort, __hmsAbort: true };
            }
            usageStats.error += 1;
            return { ...usageError(e, "kept"), __hmsAbort: true };
          }
          const quotaLike = isQuotaExhaustedText(`${e?.code ?? ""} ${e?.message ?? ""}`);
          if (e instanceof ApiError && e.status === 429 && quotaLike) {
            // 额度耗尽：used=100% 让宿主排队尾；limit 取上次成功值，缺则省略（P1-2）
            const lastGood = usageStore.getStale(cacheKey, now());
            const lastLimit = lastGood?.windows?.[0]?.limit;
            const value = exhaustedUsage(lastLimit, nextUtcMidnight(now()));
            usageStats.upstream += 1;
            return rememberFail(value); // 短 TTL，不当成功钉 5 分钟
          }
          // 上游抖动 / 超时：有旧值继续用，绝不让 UI 变红；都带上 signIn（P2-9）
          const stale = usageStore.getStale(cacheKey, now());
          if (stale) {
            usageStats.stale += 1;
            return rememberFail(stale);
          }
          usageStats.error += 1;
          return rememberFail(usageError(e, signInOf(e)));
        }
      });
    } catch (e) {
      // singleflight 外层同样不得把宿主取消钉进负缓存（P2-46）
      if (callSignal?.aborted || isAbort(e)) {
        const staleOnAbort = usageStore.getStale(cacheKey, now());
        if (staleOnAbort) {
          usageStats.stale += 1;
          return { ...staleOnAbort, __hmsAbort: true };
        }
        usageStats.error += 1;
        return { ...usageError(e, "kept"), __hmsAbort: true };
      }
      const stale = usageStore.getStale(cacheKey, now());
      if (stale) {
        usageStats.stale += 1;
        return rememberFail(stale);
      }
      usageStats.error += 1;
      return rememberFail(usageError(e, signInOf(e)));
    }
  };

  // Host contract 3rd arg {signal, printOnly, asked}: a manual refresh must hit
  // upstream for real, bypassing both TTL and the negative cache (P2-52).
  // 实打上游，否则用户点「刷新」在 5 分钟内拿回旧值、零上游请求（P2-52）。
  // 在途仍走 singleflight 合流，不会因为连点刷新而放大上游压力。
  return async function usage(callOpts = {}) {
    const force =
      callOpts?.force === true || callOpts?.asked === true || callOpts?.printOnly === true;
    const own = callOpts?.signal ?? opts.signal;
    let value = await run(callOpts, force);
    // singleflight 让并发加入者共享首个调用方的 promise：A 取消后 B 也拿到「已取消」，
    // 而 B 自己的 signal 根本没取消（P2-59）。自己没被取消却吃到取消结果 → 用自己的
    // signal 强制重跑一次（只重跑一次，不会与另一个取消中的调用无限合流）。
    if (value?.__hmsAbort && !own?.aborted) value = await run(callOpts, true);
    return cloneUsage(value);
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
