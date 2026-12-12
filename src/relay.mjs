// src/relay.mjs — loader 的 fetch 包装：只拦 /models，其余原样转发上游。
// 错误按站点返回码分档：401 → sign-in expired；429 quota → 换账号；429 session → 退避。
//
// 延迟相关要点（本文件是热路径，每个请求都走这里）：
// 1. createFetch 由 index.mjs 建一次并复用，不再每次 fetch 重新构造闭包/模型表。
// 2. GET /models 直接读进程内模型表缓存（TTL 由 provider hook 维护），零上游请求。
// 3. 成功路径是「Response 直通」，不 clone、不读 body；只有失败分支读一次 text()。
// 4. 有 undici 时挂共享 dispatcher（连接复用）；没有就完全不传该字段。
// 5. debugTiming 打开才打点，关闭时零分支开销（timing.enabled 为 false 直接 return）。
import {
  BASE,
  CHAT_PATH,
  MODELS_PATH,
  CHAT_TIMEOUT_MS,
  VERIFY_TIMEOUT_MS,
  QUOTA_HEADERS,
  DEFAULTS,
  SESSION_RETRY_MAX,
  SESSION_RETRY_BASE_MS,
  SESSION_RETRY_MAX_WAIT_MS,
  KEY_FAILOVER_MAX,
  BUSY_RETRY_BASE_MS,
  BUSY_RETRY_MAX,
  MAX_INFLIGHT,
  QUEUE_MAX_WAIT_MS,
  STREAM_IDLE_MS,
} from "./config.mjs";
import { createGate, releaseOnEnd } from "./limit.mjs";
import { apiKeyOf } from "./auth.mjs";
import { staticModelTable, peekModelTable } from "./models.mjs";
import {
  ApiError,
  abortError,
  isAbort,
  jsonResponse,
  errorResponse,
  redact,
  errorText,
  timeoutSignal,
  isQuotaExhaustedText,
  parseJson,
  readBodyLimited,
  ERROR_BODY_MAX_BYTES,
  MAX_BODY_BYTES,
} from "./http.mjs";
import { createTiming, tapStream } from "./timing.mjs";
import { getUpstreamDispatcher, ensureUpstreamDispatcher } from "./pool.mjs";

function tailOf(url) {
  try {
    const u = new URL(String(url), "http://local");
    return u.pathname.replace(/\/+$/, "") || "/";
  } catch {
    return String(url).split("?")[0];
  }
}

// ---- dropTools：转发层裁工具（system prompt 动不了，tools 是唯一能安全瘦身的地方）----
function toolNameOf(t) {
  return String(t?.function?.name ?? t?.name ?? "");
}

/** 从 chat 请求体里剔除命中规则的 tools。任何异常都回退原始 body。 */
export function dropToolsFromBody(raw, rules) {
  try {
    if (typeof raw !== "string" || !raw || !Array.isArray(rules) || rules.length === 0) return raw;
    const j = JSON.parse(raw);
    if (!Array.isArray(j?.tools) || j.tools.length === 0) return raw;
    const hit = (name) =>
      rules.some((r) => (r.endsWith("*") ? name.startsWith(r.slice(0, -1)) : name === r));
    const kept = j.tools.filter((t) => !hit(toolNameOf(t)));
    if (kept.length === j.tools.length) return raw;
    j.tools = kept;
    return JSON.stringify(j);
  } catch {
    return raw;
  }
}

function isChatRequest(url) {
  const tail = tailOf(url);
  return tail.endsWith(CHAT_PATH) || tail.endsWith("/chat") || tail.endsWith("/completions");
}

function isModelsRequest(url) {
  const tail = tailOf(url);
  return tail.endsWith(MODELS_PATH) || tail === "/models";
}

/** 生成类端点（会真的排队消耗上游槽位）：/chat/completions、/systemone、/responses。 */
function isGenerativeRequest(url) {
  const tail = tailOf(url);
  return tail.endsWith("/systemone") || tail.endsWith("/responses");
}

/** 超时 / 连接类失败：语义是「上游没答」，不是服务器 500。 */
function timeoutErrorOf(e) {
  const err = new ApiError(errorText(e), { status: 0, cause: e });
  const probe = `${e?.name ?? ""} ${e?.code ?? ""} ${e?.message ?? ""}`;
  if (
    e?.name === "TimeoutError" ||
    /timeout|timed ?out|etimedout|und_err_(connect|headers|body)_timeout/i.test(probe)
  ) {
    err.timedOut = true;
  }
  return err;
}

/** 抹掉进来请求里可能存在的鉴权头，改用当前账号的 Key。 */
function cleanHeaders(init) {
  const h = new Headers(init?.headers ?? undefined);
  for (const name of ["authorization", "x-api-key", "api-key", "authentication"]) h.delete(name);
  if (!h.has("content-type") && init?.body) h.set("content-type", "application/json");
  return h;
}

function quotaHeadersInto(target, source) {
  if (!source || typeof source.forEach !== "function") return;
  source.forEach((value, name) => {
    if (name.startsWith("x-quota-")) {
      try {
        target.set(name, value);
      } catch {
        /* ignore */
      }
    }
  });
}

/** 未登录统一出口，两处调用共用一份响应构造。 */
function missingKeyResponse() {
  return errorResponse(401, "未登录或 Key 缺失", "sign_in_required", "missing_api_key", {
    "x-magpie-sign-in": "expired",
  });
}

/** 把站点错误翻成 magpie 能理解的分档。 */
function translateError(error) {
  const status = error?.status ?? 0;
  const code = String(error?.code ?? "");
  const message = String(error?.message ?? "");
  const bodyErr = error?.body?.error ?? error?.body ?? {};
  const headers = new Headers();
  // 上游没答（超时 / 连接断）= 504 而不是 500：宿主对 5xx 与 504 的降温策略不同，
  // 而且 500 会让「网络抖动」看起来像「供应商坏了」。
  // 上游没答（超时 / 连接断）= 504/503 + kept，不是 500/502：网络抖动不该被当「供应商坏了」
  // 或「凭据失效」（P2-5）。
  let finalStatus = status || (error?.timedOut ? 504 : 503);
  let signIn = "";
  let quotaExhausted = false;
  const retryRawOf = (...values) => {
    for (const v of values) {
      // 先定型再转换：Number(true)=1 / Number([45])=45 会把 60s 兜底打成 1s 重试风暴（P3-55）
      if (typeof v === "number") {
        if (Number.isFinite(v) && v > 0) return v;
        continue;
      }
      if (typeof v !== "string" || !v.trim()) continue;
      const s = v.trim();
      const n = Number(s);
      if (Number.isFinite(n) && n > 0) return n;
      // RFC 9110 允许 HTTP-date 形式的 Retry-After，旧版 Number() 成 NaN 直接丢弃
      const t = Date.parse(s);
      if (Number.isFinite(t)) {
        const secs = (t - Date.now()) / 1000;
        if (secs > 0) return secs;
      }
    }
    return 0;
  };

  // 401 才升账号级 expired；invalid_api_key/missing_api_key 在 401/403 上成立。
  // 不再用裸 unauthorized 把任意状态码（如 403 模型级 / 500）升成 401 打死账号（P2-4）。
  const authCode = /invalid_api_key|missing_api_key/i.test(`${code} ${message}`);
  if (status === 401 || (status === 403 && authCode)) {
    finalStatus = 401;
    signIn = "expired";
    headers.set("x-magpie-sign-in", "expired");
  } else if (status === 429) {
    finalStatus = 429;
    if (/session_limit/i.test(`${code} ${message}`)) {
      // 并发槽位满（站点硬限 5/账号）：纯限流，宿主应退避而非判额度耗尽。
      const wait = retryRawOf(bodyErr?.retry_after_s, bodyErr?.retry_after, error?.retryAfterHeader, 2);
      headers.set("retry-after", String(Math.max(1, Math.min(30, Math.round(wait)))));
      headers.set("x-magpie-retry", "backoff");
    } else {
      // 额度类 429：读上游 Retry-After 头（P2-2）；文案补宿主 credit+broke 命中词，
      // 让网关判 failCredit 立即透传，不再指数重试放大（P2-3）。
      // 与 retry 环 / usage 同口径（http.isQuotaExhaustedText）：先排除 rate/rpm/waf/session
      // 等限流措辞，再认额度耗尽。否则单账号（无备用号）吃到「Rate limit exceeded」429
      // 会被冠上「每日额度已耗尽（余额不足）」前缀 → 宿主 failCredit 误判额度耗尽（P1-4 第三处）。
      quotaExhausted = isQuotaExhaustedText(`${code} ${message}`);
      const retryRaw = retryRawOf(
        bodyErr?.retry_after_s,
        bodyErr?.retry_after,
        error?.body?.retry_after_s,
        error?.body?.retry_after,
        error?.retryAfterHeader,
        60,
      );
      headers.set("retry-after", String(Math.max(1, retryRaw)));
    }
  } else if (status === 503 || /saturated|upstream_busy/i.test(`${code} ${message}`)) {
    finalStatus = 503;
    const retryRaw = retryRawOf(bodyErr?.retry_after_s, error?.retryAfterHeader, 5);
    headers.set("retry-after", String(Math.max(1, retryRaw)));
  } else if (status >= 500) {
    finalStatus = status;
  }
  if (error?.timedOut && !headers.has("retry-after")) {
    headers.set("retry-after", "5");
    headers.set("x-magpie-retry", "backoff");
  }
  // 网络 / 5xx / 503 / 504：账号本身没坏，显式 kept，避免宿主误标 lapsed（P2-5）。
  if (!signIn && (finalStatus === 503 || finalStatus === 504 || finalStatus >= 500 || status === 0)) {
    headers.set("x-magpie-sign-in", "kept");
  }

  let outMessage = redact(message || errorText(error));
  if (quotaExhausted) {
    // 同时命中宿主 creditWords（额度/余额）与 brokeWords（余额不足）→ failCredit 不重试。
    outMessage = `账号每日额度已耗尽（余额不足）：${outMessage}`;
  }
  const body = {
    error: {
      message: outMessage,
      type: error?.type || "upstream_error",
      code: code || String(status),
    },
  };
  if (signIn) body.error.sign_in = signIn;
  if (error?.body?.reset_at) body.error.reset_at = error.body.reset_at;
  return errorResponse(finalStatus, body.error.message, body.error.type, body.error.code, headers);
}

/** 429 里「并发槽位满」这一类：等一下就有位置，值得插件内重试。 */
function isSessionLimited(error) {
  const code = String(error?.code ?? "");
  const message = String(error?.message ?? "");
  return error?.status === 429 && /session_limit/i.test(`${code} ${message}`);
}

/**
 * 503 upstream_busy / upstream_saturated（2026-11-27 真机实测的重载形态）：
 * 站点过载时连 5 并发以内也会随机吃到 503，带 retry-after: 20，docs 明说
 * "Retry after the Retry-After seconds"。与 429 同属「等一等再打」的可重试类。
 * 换号也合理：别的账号可能正好分到不忙的节点。
 */
function isUpstreamBusy(error) {
  const code = String(error?.code ?? "");
  const message = String(error?.message ?? "");
  return error?.status === 503 && /upstream_busy|upstream_saturated/i.test(`${code} ${message}`);
}

/**
 * 请求体能不能重发。
 * host 传进来的通常是 string / Buffer；ReadableStream 这种一次性 body 不能重试
 * （再发一次会是空 body），退化成直接返回 429。
 */
function isReplayableBody(body) {
  return (
    body == null ||
    typeof body === "string" ||
    body instanceof Uint8Array ||
    (typeof Buffer !== "undefined" && Buffer.isBuffer(body))
  );
}

/** 指数退避 + ±20% jitter；外部 abort 时立刻结束等待。 */
function retryWaitMs(attempt) {
  const base = SESSION_RETRY_BASE_MS * 2 ** attempt;
  const jitter = base * 0.2 * (Math.random() * 2 - 1);
  return Math.max(1, Math.min(SESSION_RETRY_MAX_WAIT_MS, Math.round(base + jitter)));
}

function sleepMs(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    if (signal?.aborted) {
      clearTimeout(timer);
      reject(abortError());
      return;
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/**
 * SSE 空闲看门狗（P2-10）：上游首字节后挂死（不再吐数据）时掐断流，
 * 让 releaseOnEnd 释放并发槽位，而不是占槽到永远。
 * 只有真实 `data:` 帧续期；keepalive 注释帧（`: ping`）不续期。
 * 超时后以 504 语义 error 掉输出流（宿主能看到失败，不是静默截断）。
 */
function idleGuard(body, idleMs, onIdle) {
  if (!body || typeof body.getReader !== "function" || !(idleMs > 0)) return body;
  const decoder = new TextDecoder();
  let reader = null;
  let ctrl = null;
  let timer = null;
  let timedOut = false;
  // 行缓冲：data: 帧可能被 TCP 拆到两个 chunk（「…da」+「ta:…」），逐 chunk 正则会漏判
  // → 健康慢流被误杀。攒到完整行再判；keepalive 注释行（: ping）不含 data: 不续期。
  let pending = "";
  const noteFrame = (text) => {
    pending += text;
    // WHATWG SSE allows CRLF / bare CR / LF. Normalizing first keeps a CR-only
    // healthy stream alive instead of being killed by the idle watchdog (P3-56).
    const normalized = pending.replace(/\r\n?/g, "\n");
    const cut = normalized.lastIndexOf("\n");
    if (cut < 0) {
      // 超长无换行（异常上游）：只留行首 16 字符够判 data: 前缀，防 pending 无界增长
      pending = normalized.length > 65536 ? normalized.slice(0, 16) : normalized;
      return;
    }
    const complete = normalized.slice(0, cut);
    pending = normalized.slice(cut + 1);
    if (/(^|\n)data:/.test(complete)) arm();
  };
  const idleError = () =>
    Object.assign(new Error("上游流空闲超时（已掐断并释放槽位）"), {
      status: 504,
      code: "stream_idle_timeout",
    });
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      try {
        reader?.cancel("stream idle timeout");
      } catch {
        /* ignore */
      }
      // 直接 error 输出流：即使下游没在 pull（宿主弃读），挂着的那次 read 也立刻拿到错误。
      try {
        ctrl?.error(idleError());
      } catch {
        /* ignore */
      }
      // 弃读兜底：下游可能永远不 pull/cancel（宿主丢掉 Response），releaseOnEnd 收不到通知
      // → 槽位永久泄漏。主动回调释放（release 幂等，与 error 路径双释放安全）。
      try {
        onIdle?.();
      } catch {
        /* ignore */
      }
    }, idleMs);
    timer?.unref?.();
  };
  return new ReadableStream({
    start(controller) {
      ctrl = controller;
      reader = body.getReader();
      arm();
    },
    async pull(controller) {
      try {
        const step = await reader.read();
        if (step.done) {
          clearTimeout(timer);
          if (timedOut) {
            controller.error(idleError());
          } else {
            controller.close();
          }
          return;
        }
        let text = "";
        try {
          text = typeof step.value === "string" ? step.value : decoder.decode(step.value, { stream: true });
        } catch {
          /* 二进制帧不参与续期判断 */
        }
        if (text) noteFrame(text);
        controller.enqueue(step.value);
      } catch (e) {
        clearTimeout(timer);
        controller.error(e);
      }
    },
    cancel(reason) {
      clearTimeout(timer);
      try {
        reader?.cancel(reason);
      } catch {
        /* ignore */
      }
    },
  });
}

/**
 * 生成 loader 用的 fetch。**调用方应建一次并复用**。
 * @param {() => any} getAuth 返回当前账号登录态
 * @param {{base?:string,modelsPath?:string,fetchImpl?:Function,signal?:AbortSignal,
 *          dispatcher?:object,debugTiming?:boolean,dropTools?:string[],
 *          timingSink?:(line:string)=>void}} opts
 */
export function createFetch(getAuth, opts = {}) {
  const base = String(opts.base || BASE).replace(/\/+$/, "");
  const modelsPath = opts.modelsPath || MODELS_PATH;
  const upstreamFetch = opts.fetchImpl || globalThis.fetch;
  // 模型表在闭包里只快照一次；静态表本身不可变，在线刷新由 provider hook 写入 peekModelTable()
  const staticTable = staticModelTable();
  const staticListBody = Object.freeze({ object: "list", data: buildModelList(staticTable) });
  const debugTiming = opts.debugTiming === true;
  const dropRules = Array.isArray(opts.dropTools)
    ? opts.dropTools.filter((s) => typeof s === "string" && s)
    : [];
  // 429 并发限流 / 503 过载：插件内重试几次（默认 2；0 = 关掉）
  const sessionRetryMax = Number.isFinite(Number(opts.sessionRetry))
    ? Math.max(0, Math.min(5, Math.trunc(Number(opts.sessionRetry))))
    : SESSION_RETRY_MAX;
  // 503 upstream_busy 的退避基准：站点建议 20s，等满太久；按 docs 打折等（默认 5s 起步）
  const busyRetryBaseMs = Number.isFinite(Number(opts.busyRetryBaseMs))
    ? Math.max(1, Math.min(30_000, Math.trunc(Number(opts.busyRetryBaseMs))))
    : BUSY_RETRY_BASE_MS;
  // 503 的重试次数（与 429 分开：饱和时 503 回得很快，多试几次几乎不会白等）
  const busyRetryMax = Number.isFinite(Number(opts.busyRetry))
    ? Math.max(0, Math.min(6, Math.trunc(Number(opts.busyRetry))))
    : BUSY_RETRY_MAX;
  // SSE 空闲看门狗（P2-10）：上游首字节后挂死时掐断流并释放槽位；0 = 关。
  // 空串/非数字回退默认（陷阱 #95）。
  const streamIdleRaw = opts.streamIdleMs;
  const streamIdleMs =
    streamIdleRaw == null || (typeof streamIdleRaw === "string" && streamIdleRaw.trim() === "")
      ? STREAM_IDLE_MS
      : Number.isFinite(Number(streamIdleRaw))
        ? Math.max(0, Math.min(600_000, Math.trunc(Number(streamIdleRaw))))
        : STREAM_IDLE_MS;

  // 插件内总并发闸。实测：站点饱和阈值在 10~24 并发之间，而且**换 Key 无效**
  //（24 并发分散到 18 个账号照样 13×503）。所以在插件里排队，把在途压在阈值以下。
  // 空串/null 回退默认（陷阱 #95）：Number("")/Number(null)=0 会静默关闸。
  const gateRaw = opts.maxInflight;
  const gateLimit =
    gateRaw == null || (typeof gateRaw === "string" && gateRaw.trim() === "")
      ? MAX_INFLIGHT
      : Number.isFinite(Number(gateRaw))
        ? Math.trunc(Number(gateRaw))
        : MAX_INFLIGHT;
  const gate =
    opts.gate && typeof opts.gate.acquire === "function"
      ? opts.gate
      : gateLimit > 0
        ? createGate(gateLimit)
        : null;
  // 排队多久还没槽位就放行（超发）：站点慢的时候，守在闸里等会被宿主先掐断
  const queueRaw = opts.queueMaxWaitMs;
  const queueMaxWaitMs =
    queueRaw == null || (typeof queueRaw === "string" && queueRaw.trim() === "")
      ? QUEUE_MAX_WAIT_MS
      : Number.isFinite(Number(queueRaw))
        ? Math.max(0, Math.min(300_000, Math.trunc(Number(queueRaw))))
        : QUEUE_MAX_WAIT_MS;

  // 429 时插件内换 Key 重发：opts.fallbackKeys(currentKey) → 其它 Key 数组
  // 由 index.mjs 从 plugin-auth.json 构造；传 null/不传 = 不换号（测试可精确控制）
  const fallbackKeys = typeof opts.fallbackKeys === "function" ? opts.fallbackKeys : null;
  const keyFailoverMax = opts.keyFailover === false
    ? 0
    : Number.isFinite(Number(opts.keyFailoverMax))
      ? Math.max(0, Math.min(10, Math.trunc(Number(opts.keyFailoverMax))))
      : KEY_FAILOVER_MAX;
  // 账号健康账本：失败记一笔（冷却），成功清一笔。不注入就完全不做（测试可控）。
  const health = opts.health && typeof opts.health.markFailure === "function" ? opts.health : null;
  const noteFailure = (key, kind, info) => {
    try {
      health?.markFailure?.(key, kind, info);
    } catch {
      /* 账本出问题不影响请求 */
    }
  };

  return async function magpieFetch(input, init = {}) {
    const timing = debugTiming ? createTiming({ enabled: true, sink: opts.timingSink }) : null;
    // input 可能是 Request 对象：method/body/signal/headers 不能丢（P3/R12）
    const reqInput =
      input && typeof input === "object" && typeof input.url === "string" && typeof input.method === "string"
        ? input
        : null;
    const url = typeof input === "string" ? input : input?.url ?? String(input);
    const method = String(init?.method ?? reqInput?.method ?? "GET").toUpperCase();
    const externalSignal = init?.signal ?? reqInput?.signal ?? opts.signal;
    const path = tailOf(url);

    // GET /models：本地应答。优先用 provider hook 刷进缓存的在线表，否则静态表。
    if (isModelsRequest(url) && method === "GET") {
      let auth = null;
      try {
        auth = await getAuth();
      } catch {
        auth = null; // 账号库抖动：契约要求 fetch 永不抛，走未登录出口（P1-3）
      }
      if (!apiKeyOf(auth)) return missingKeyResponse();
      const live = peekModelTable();
      const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
      headers.set("cache-control", "no-store");
      const payload = live ? { object: "list", data: buildModelList(live) } : staticListBody;
      timing?.finish(path, 200);
      return jsonResponse(payload, { status: 200, headers });
    }

    let auth;
    try {
      auth = await getAuth();
    } catch (e) {
      // 账号库读取失败 ≠ 凭据失效：503 + kept，绝不抛异常直穿宿主（P1-3）
      return errorResponse(503, `账号读取失败：${redact(errorText(e))}`, "upstream_error", "auth_store", {
        "x-magpie-sign-in": "kept",
        "retry-after": "5",
      });
    }
    const key = apiKeyOf(auth);
    if (!key) return missingKeyResponse();

    const headers = cleanHeaders({
      headers: init?.headers ?? reqInput?.headers,
      body: init?.body ?? reqInput?.body,
    });
    headers.set("authorization", `Bearer ${key}`);

    const target = /^https?:\/\//i.test(url) ? url : `${base}${url.startsWith("/") ? url : `/${url}`}`;
    // 生成类端点一律给长超时：站点 p50 latency 29.3s / p95 116s，15s 的短超时必炸
    const timeoutMs =
      isChatRequest(url) || isGenerativeRequest(url) ? CHAT_TIMEOUT_MS : VERIFY_TIMEOUT_MS;
    let signal;
    try {
      signal = timeoutSignal(timeoutMs, externalSignal);
    } catch {
      signal = externalSignal;
    }

    // 请求体：默认原样透传；配置了 dropTools 才在转发层裁工具（只动 body.tools）
    // Request input 的 body 直接取用（fetch 语义本就消费它）；不用 clone()——
    // clone 会 tee 出一条永不读的分支，把整个 body 缓冲在内存里，且 body 已用时会抛 TypeError。
    let body = init?.body ?? reqInput?.body ?? undefined;
    if (dropRules.length && body && isChatRequest(url)) {
      body = dropToolsFromBody(body, dropRules);
    }
    const reqInit = { ...init, method, headers, signal };
    if (body !== init?.body) {
      reqInit.body = body;
      headers.delete("content-length"); // 裁过工具还留着旧长度 → 上游会挂住/400
    }
    // 流式 body（Request input 的 body 是一次性流）：undici/Bun 发流必须 duplex:"half"，
    // 否则 TypeError「duplex option is required when sending a body」。Request 上的 duplex
    // 不会随 {...init} 带过来，这里按 body 形态补。
    const effectiveBody = reqInit.body ?? init?.body;
    if (
      effectiveBody &&
      typeof effectiveBody === "object" &&
      typeof effectiveBody.getReader === "function" &&
      !reqInit.duplex
    ) {
      reqInit.duplex = "half";
    }
    // 同步拿共享连接池；第一次拿不到就异步补一次（本次仍走运行时默认池）
    let dispatcher = opts.dispatcher ?? getUpstreamDispatcher();
    if (!dispatcher) dispatcher = await ensureUpstreamDispatcher();
    if (dispatcher) reqInit.dispatcher = dispatcher;
    else delete reqInit.dispatcher;
    // 代理策略：direct = 强制直连（Bun 唯一可靠写法 proxy:false）；URL = 指定代理；空 = 跟随 env。
    if (opts.proxy === "direct") reqInit.proxy = false;
    else if (typeof opts.proxy === "string" && opts.proxy) reqInit.proxy = opts.proxy;
    else delete reqInit.proxy;

    let currentKey = key;
    let res;
    const replayable = isReplayableBody(body ?? init?.body);
    const canRetrySession = replayable && sessionRetryMax > 0;
    const canRetryBusy = replayable && busyRetryMax > 0;
    const canFailoverKey = replayable && keyFailoverMax > 0 && Boolean(fallbackKeys);
    const gateOn = Boolean(gate) && (isChatRequest(url) || isGenerativeRequest(url));
    const triedKeys = new Set([key]);
    let sessionAttempt = 0;
    let busyAttempt = 0;
    let keyAttempt = 0;
    // 并发闸槽位：成功后挂到响应流结束再释放（流式请求的在途时长 = 整个生成时长），
    // 失败 / 换号路径立刻释放，绝不让槽位泄漏。
    let releaseSlot = null;
    const dropSlot = () => {
      const fn = releaseSlot;
      releaseSlot = null;
      if (!fn) return;
      try {
        fn();
      } catch {
        /* ignore */
      }
    };
    /** 换一把没试过的 Key；池子顺序由 key-pool 给（健康的在前，冷却的在后）。 */
    const failoverKey = () => {
      if (!canFailoverKey || keyAttempt >= keyFailoverMax) return null;
      const pool = fallbackKeys(currentKey);
      const nextKey = Array.isArray(pool)
        ? pool.find((candidate) => typeof candidate === "string" && candidate && !triedKeys.has(candidate))
        : null;
      if (!nextKey) return null;
      triedKeys.add(nextKey);
      currentKey = nextKey;
      keyAttempt += 1;
      sessionAttempt = 0; // 新账号有它自己的重试额度与并发槽位
      busyAttempt = 0;
      headers.set("authorization", `Bearer ${nextKey}`); // reqInit.headers 是同一个对象
      return nextKey;
    };

    for (;;) {
      // 先在插件里排队拿槽位，再打上游：站点饱和时会秒回 503，排队比撞 503 划算得多
      if (gateOn) {
        try {
          releaseSlot = await gate.acquire(externalSignal, { maxWaitMs: queueMaxWaitMs });
        } catch (e) {
          if (isAbort(e) || externalSignal?.aborted) throw abortError();
          throw e;
        }
      }
      try {
        res = await upstreamFetch(target, reqInit);
      } catch (e) {
        dropSlot();
        if (isAbort(e) && externalSignal?.aborted) throw abortError();
        timing?.finish(path, 0);
        return translateError(timeoutErrorOf(e));
      }
      if (res?.ok) break;

      // 失败分支不需要保留 body，限量读 text（不 clone，省一次 tee）。
      // 加 10s 上限：错误体挂住时不让槽位干等到 600s 总超时（P2-17）；
      // 超时/超限必须 cancel 上游流，否则连接被占住（P2-45）；读取失败要标注，
      // 不能拿空文案去判额度/限流（P2-44 同族）。
      let text = "";
      let bodyReadFailed = false;
      try {
        // helper 持有 reader：deadline 和用户取消都由它取消 reader，避免对 locked body.cancel。
        const bodySignal = timeoutSignal(10_000, signal);
        const read = await readBodyLimited(res, ERROR_BODY_MAX_BYTES, bodySignal);
        text = read.text;
        bodyReadFailed = Boolean(read.readError || read.truncated);
      } catch {
        bodyReadFailed = true;
      }
      // parseJson 容 BOM；数组信封取第一个对象元素读字段（P3-42/P3-43 同族）
      let parsed = parseJson(text);
      if (!parsed && text) parsed = { raw: text.slice(0, 300) };
      const env = Array.isArray(parsed) ? parsed.find((x) => x && typeof x === "object") ?? null : parsed;
      const err = new ApiError(env?.error?.message || env?.message || `HTTP ${res?.status}`, {
        status: res?.status ?? 0,
        code: env?.error?.code || env?.code || "",
        type: env?.error?.type || env?.type || "",
        body: parsed,
      });
      if (bodyReadFailed) err.bodyReadFailed = true;
      // 站点原始 retry-after 头挂到错误上：translateError 原样透传给宿主
      try {
        const ra = res?.headers?.get?.("retry-after");
        if (ra) err.retryAfterHeader = ra;
      } catch {
        /* headers 不可读就算了 */
      }
      if (res?.status === 401) err.signIn = "expired";

      if (err.status === 401) {
        // 凭据失效：记账，然后**先把这次请求救回来** —— 池子里还有活号就别直接甩 401
        noteFailure(currentKey, "auth");
        if (failoverKey()) {
          dropSlot();
          continue;
        }
      } else if (err.status === 429 && !externalSignal?.aborted) {
        if (isSessionLimited(err)) {
          // ① 并发槽位满（每账号 5）：另一把 Key 是独立的 5 个槽位 —— 先换号，比干等快
          if (failoverKey()) {
            dropSlot();
            continue;
          }
          // ② 没号可换才退避（实测槽位要几十秒才释放，250ms 那种退避等于没退）
          if (canRetrySession && sessionAttempt < sessionRetryMax) {
            const wait = retryWaitMs(sessionAttempt);
            sessionAttempt += 1;
            dropSlot();
            try {
              await sleepMs(wait, externalSignal);
            } catch {
              if (externalSignal?.aborted) throw abortError();
            }
            continue;
          }
          noteFailure(currentKey, "session", { retryAfterSec: err.retryAfterHeader });
        } else {
          // 只有「额度类」429 才记「冷却到 reset_at」。WAF / RPM / HTML / 无 code 的 429
          // 一律分钟级冷却 —— 否则一把当天还有额度的健康号会被记成「冷却到次日 0 点」，
          // 池子越用越小，最后全败 → 宿主把 provider 置 off（「动不动限流、不可用」的根源）。
          // 收紧：RPM/WAF/并发类（rate/rpm/waf/too many/session/throttl）即便含 exceeded
          // 也归 rate（分钟级），绝不锁到次日零点（P1-4，1.4.0 修复补全）。
          const txt = `${err.code} ${err.message}`;
          const quotaLike = isQuotaExhaustedText(txt);
          if (quotaLike) {
            noteFailure(currentKey, "quota", {
              resetAt: parsed?.error?.reset_at ?? parsed?.reset_at,
              retryAfterSec: err.retryAfterHeader ?? parsed?.error?.retry_after_s,
            });
          } else {
            noteFailure(currentKey, "rate", { retryAfterSec: err.retryAfterHeader });
          }
          if (failoverKey()) {
            dropSlot();
            continue;
          }
        }
      } else if (err.status === 503 && isUpstreamBusy(err) && !externalSignal?.aborted) {
        // 过载是**全站**属性，不写进单账号账本 —— 否则 18 把 Key 会被逐个记冷却，
        // usage 卡片稳定显示「池 0/18 可用」，而账号其实全是好的。
        // ① 池里还有没试过的好号就立刻换号：503 秒回（实测 0.4~8s），换号几乎零成本，
        //    而在同一个忙号上先睡 2/4/8s 是纯白等（最多 14s），用户全程盯着空屏（P2-63）。
        //    与 429 并发槽位满分支同口径（那里早就先换号），次数由 keyFailoverMax 封顶。
        if (failoverKey()) {
          dropSlot();
          continue;
        }
        // ② 没号可换才退避：短退避 + 多次尝试，比一次就透出划算。
        if (canRetryBusy && busyAttempt < busyRetryMax) {
          const base = busyRetryBaseMs * 2 ** busyAttempt;
          busyAttempt += 1;
          dropSlot();
          try {
            await sleepMs(base + Math.round(base * 0.2 * (Math.random() * 2 - 1)), externalSignal);
          } catch {
            if (externalSignal?.aborted) throw abortError();
          }
          continue;
        }
      }

      dropSlot();
      timing?.finish(path, res?.status ?? 0);
      // 换号后的 401 是「别的 Key 失效」，不是宿主所选账号失效：只记账本，
      // 对宿主回 503+kept，避免把健康账号标成 lapsed 粘性（P2-4）。
      if (err.status === 401 && currentKey !== key) {
        return errorResponse(503, "备用 Key 失效，本账号登录态保留", "upstream_error", "failover_auth", {
          "x-magpie-sign-in": "kept",
          "retry-after": "5",
        });
      }
      return translateError(err);
    }

    // 成功：清掉这把 Key 的失败记录（成功即证明账号健康）
    // 200 也可能是错误信封（auth/quota）：非 SSE 的 chat 响应限量 peek 一次。
    // 旧版原样直通 → 宿主拿到「成功但无 choices」，不重试不换号无 signIn，
    // 还给坏 Key 记 success（P3-57）。无错误信封则把读到的 body 原样包回。
    let resOk = res;
    const ctypeOk = String(res.headers?.get?.("content-type") || "");
    if (
      res.body && isChatRequest(url) &&
      /json/i.test(ctypeOk) && !/text\/event-stream/i.test(ctypeOk)
    ) {
      const peek = await readBodyLimited(res, MAX_BODY_BYTES, signal);
      if (peek.readError || peek.truncated) {
        return translateError(new ApiError(
          `上游响应体读取失败：${errorText(peek.readError ?? "body exceeds cap")}`,
          { status: 0 },
        ));
      }
      const parsed = parseJson(peek.text);
      const env = Array.isArray(parsed) ? parsed.find((x) => x && typeof x === "object") : parsed;
      const e = env?.error;
      const msg = typeof e === "string" ? e : e?.message;
      if (e && typeof msg === "string" && msg) {
        const ecode = String((typeof e === "object" && e.code) || "");
        const etext = `${ecode} ${msg}`;
        const estatus = /invalid_api_key|missing_api_key|session_expired|unauthorized/i.test(etext) ? 401
          : isQuotaExhaustedText(etext) ? 429 : 502;
        const eerr = new ApiError(msg, {
          status: estatus,
          code: ecode,
          type: (typeof e === "object" && e.type) || "",
          body: parsed,
        });
        if (estatus === 401) eerr.signIn = "expired";
        return translateError(eerr);
      }
      resOk = new Response(peek.text, { status: res.status, statusText: res.statusText, headers: res.headers });
    }

    try {
      health?.markSuccess?.(currentKey);
    } catch {
      /* 账本出问题不影响请求 */
    }

    // 成功响应：Response 直通。headers 只做必要修补，body 不碰（除非 debugTiming 打点）。
    // res.headers 已经是 Headers 实例，直接改它比重建一份再复制便宜，且不影响 body 流。
    let outHeaders = res.headers;
    try {
      outHeaders.delete("content-encoding");
      outHeaders.delete("content-length");
      quotaHeadersInto(outHeaders, res.headers);
    } catch {
      // 少数运行时的 headers 是只读的，退回复制一份
      outHeaders = new Headers(res.headers);
      outHeaders.delete("content-encoding");
      outHeaders.delete("content-length");
      quotaHeadersInto(outHeaders, res.headers);
    }

    // 槽位不在这里释放：挂到响应流结束（读空 / 出错 / 被取消）才算上游真的做完
    const slotToRelease = releaseSlot;
    releaseSlot = null;
    // SSE 挂死兜底：空闲看门狗掐断后，releaseOnEnd 在 error 路径释放槽位（P2-10）；
    // onIdle 回调再兜一层「宿主弃读」——下游永不 pull/cancel 时也能放槽（release 幂等）。
    let baseBody = resOk.body;
    if (baseBody && streamIdleMs > 0 && /text\/event-stream/i.test(res.headers.get("content-type") || "")) {
      baseBody = idleGuard(baseBody, streamIdleMs, slotToRelease ? () => slotToRelease() : undefined);
    }
    const tapped = timing ? tapStream(baseBody, timing, { path, status: resOk.status }) : baseBody;
    // maxHoldMs 兜底：非 SSE 弃读 / 看门狗关闭时，占槽也不超过请求自身的超时预算
    const outBody = slotToRelease ? releaseOnEnd(tapped, slotToRelease, CHAT_TIMEOUT_MS) : tapped;
    const out = new Response(outBody, { status: resOk.status, statusText: resOk.statusText, headers: outHeaders });
    // 只打点不等待：body 还没消费完，finish 由 tapStream 在流结束时输出总耗时
    return out;
  };
}

/** 把模型表转成 OpenAI /v1/models 的 data 数组（只在表变化时算一次）。 */
function buildModelList(table) {
  return Object.values(table).map((m) => ({
    id: m.id,
    object: "model",
    owned_by: "100milionseek",
    name: m.name,
    limit: m.limit,
  }));
}
