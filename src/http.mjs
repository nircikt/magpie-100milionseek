// 通用 HTTP / 错误 / 脱敏工具。除 config.mjs 外零依赖。
// 脱敏规则针对 hms- Key；绝不把明文 Key 写进日志或错误文案。
import { VERIFY_TIMEOUT_MS, USER_AGENT } from "./config.mjs";

/** 所有 JSON 小请求共用的默认头（模块级常量，避免每次请求重建）。 */
const DEFAULT_HEADERS = Object.freeze({
  accept: "application/json",
  "user-agent": USER_AGENT,
});

export class ApiError extends Error {
  constructor(message, init = {}) {
    super(String(message ?? "请求失败"));
    this.name = "ApiError";
    this.status = Number(init.status) || 0;
    this.code = typeof init.code === "string" ? init.code : "";
    this.type = typeof init.type === "string" ? init.type : "";
    this.body = init.body ?? null;
    this.signIn = typeof init.signIn === "string" ? init.signIn : "";
    if (init.cause) this.cause = init.cause;
  }
}

export const abortError = (message = "已取消") =>
  Object.assign(new Error(message), { name: "AbortError" });

export function isAbort(e) {
  // 只认 name/code：undici 超时的文案是 "The operation was aborted due to timeout"，
  // 按 message 子串判会把**上游超时**当成宿主取消 → usage 不写 5s 负缓存，
  // 故障期每次 GUI 轮询都实打上游（P2-51，第 18 轮 abort 分支暴露的回归）。
  return e?.name === "AbortError" || e?.code === "ABORT_ERR";
}

export function numberOrNull(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.replace(/,/g, ""));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * 429 文案分档：是不是「每日额度耗尽」。relay 与 usage 共用这一份，杜绝口径漂移（P1-4）。
 * 先排除限流措辞（rate/rpm/waf/too many/session/throttl/频率/请求过快）——这类即便含
 * exceeded/limit_reached 也只是分钟级限流，绝不能当成日额度耗尽把健康号锁到次日零点。
 */
export function isQuotaExhaustedText(text) {
  const txt = String(text ?? "");
  const rateLike = /rate|rpm|waf|too many|session|throttl|频率|请求过快/i.test(txt);
  return (
    !rateLike && /daily|quota|token|exceeded|limit_reached|free[-_ ]?models|额度|余额/i.test(txt)
  );
}

export function parseJson(text) {
  if (typeof text !== "string" || !text) return null;
  // 上游偶尔带 UTF-8 BOM：JSON.parse 会直接抛，错误体的 code/message 全丢（P3-42）
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

export function jsonResponse(data, init = {}) {
  const headers = new Headers(init.headers ?? undefined);
  if (!headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { status: init.status ?? 200, headers });
}

export function errorResponse(status, message, type = "api_error", code = "", headers = {}) {
  return jsonResponse({ error: { message: String(message ?? ""), type: type || "api_error", code: code || "" } }, { status, headers });
}

function maskTail(str, keep) {
  const s = String(str ?? "");
  if (s.length <= keep + 2) return "*".repeat(Math.max(3, s.length));
  return `${s.slice(0, keep)}…${s.slice(-2)}`;
}

const REDACT_RULES = [
  [/\bhms-([A-Za-z0-9_\-{}]{4,})\b/gi, (_m, s) => `hms-${maskTail(s, 4)}`],
  [/\b(sk|tk)-([A-Za-z0-9_\-{}]{4,})\b/gi, (_m, p, s) => `${p}-${maskTail(s, 4)}`],
  [/\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, () => "jwt:****"],
  [/\b[0-9a-f]{28,}\b/gi, (m) => maskTail(m, 6)],
  [
    /(["']?(?:api[_-]?key|apikey|secret(?:[_-]?key)?|authorization|password|token)["']?\s*[:=]\s*["']?)([^\s"',;}&]{4,})/gi,
    (_m, head) => `${head}****`,
  ],
];

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 日志与错误文案里出现的一切凭据都必须先过这里。 */
export function redact(value) {
  let text = typeof value === "string" ? value : value == null ? "" : String(safeStringify(value));
  for (const [re, rep] of REDACT_RULES) text = text.replace(re, rep);
  return text;
}

/** 只保留前 6 后 4，用于账号显示名。 */
export function maskKey(value, head = 6, tail = 4) {
  const s = String(value ?? "");
  // 至少藏 3 位：head+tail 恰好等于总长时两段并集就是全键（12 位键藏 2 位也等于没藏）
  if (s.length <= head + tail + 2) return "*".repeat(Math.max(4, s.length));
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

export function errorText(error) {
  if (!error) return "未知错误";
  if (error instanceof ApiError) {
    const parts = [error.message];
    if (error.code) parts.push(`code=${error.code}`);
    if (error.status) parts.push(`http=${error.status}`);
    return parts.join(" · ");
  }
  const nested = error?.error?.message ?? error?.response?.data?.error?.message;
  if (typeof nested === "string" && nested) return redact(nested);
  return redact(String(error?.message ?? error));
}

/** AbortSignal.timeout + 外部 signal 合成。 */
export function timeoutSignal(timeoutMs, signal) {
  const ms = Math.max(1, Number(timeoutMs) || VERIFY_TIMEOUT_MS);
  if (typeof AbortSignal === "undefined") return signal ?? undefined;
  const timer = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ms) : null;
  if (!timer) return signal ?? undefined;
  if (!signal) return timer;
  if (typeof AbortSignal.any === "function") {
    try {
      return AbortSignal.any([timer, signal]);
    } catch {
      /* 手工合成 */
    }
  }
  const controller = new AbortController();
  const abort = (reason) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  // 任一源 abort 后摘掉双方监听：否则请求正常完成时，挂在外部长寿 signal 上的
  // 监听器永不释放（宿主复用同一 signal 跨多次请求 → 监听器累积泄漏）。timer 必在
  // ms 后触发，借此把外部 signal 上的监听也摘掉，泄漏窗口收敛到超时时长而非无限。
  const onTimer = () => { cleanup(); abort(timer.reason); };
  const onSignal = () => { cleanup(); abort(signal.reason); };
  const cleanup = () => {
    timer.removeEventListener?.("abort", onTimer);
    signal.removeEventListener?.("abort", onSignal);
  };
  if (timer.aborted) abort(timer.reason);
  else timer.addEventListener?.("abort", onTimer, { once: true });
  if (signal.aborted) abort(signal.reason);
  else signal.addEventListener?.("abort", onSignal, { once: true });
  return controller.signal;
}

/** 从响应构造 ApiError，兼容 OpenAI {error:{…}} 外壳与数组信封 [{error:{…}}]。 */
export function apiErrorFromResponse(response, payload, rawText) {
  const status = response?.status ?? 0;
  const body = payload ?? (rawText ? { raw: String(rawText).slice(0, 400) } : null);
  // 数组信封：取第一个对象元素读字段，error.body 仍保留原始 payload（P3-43）
  const env = Array.isArray(body) ? body.find((x) => x && typeof x === "object") ?? null : body;
  const openai = env?.error;
  let message =
    (typeof openai === "string" ? openai : openai?.message) ??
    env?.message ??
    (typeof env === "string" ? env : "") ??
    "";
  if (!message) message = `上游返回 HTTP ${status}`;
  const type = (typeof openai === "object" && openai?.type) || env?.type || "";
  const code = (typeof openai === "object" && String(openai?.code ?? "")) || String(env?.code ?? "");
  const error = new ApiError(redact(String(message)), { status, type, code, body });
  // 响应头挂到错误上：429 的 retry-after / x-quota-* 仍可被调用方读取（R14）
  if (response?.headers) error.headers = response.headers;
  if (status === 401 || (status === 403 && /invalid_api_key|authentication/i.test(`${code} ${message}`))) {
    error.signIn = "expired";
  }
  return error;
}

/** 小请求（/models、校验、额度）的 body 体积上限：超过即截断并按失败处理（P2-41）。 */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** 错误体上限：错误信封都是小 JSON，256 KiB 足够，异常大 body 不许无限缓冲（P2-45）。 */
export const ERROR_BODY_MAX_BYTES = 256 * 1024;

/**
 * 限量读 body：reader 直读 + 字节上限，超限 cancel 上游流。
 * 返回 {text, truncated, readError}——读取失败绝不静默成 ""（P2-40/P2-44）。
 * relay 的错误体读取共用这一份，杜绝两处口径漂移。
 */
export async function readBodyLimited(response, cap = MAX_BODY_BYTES, signal) {
  const declared = Number(response?.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > cap) {
    try {
      response.body?.cancel?.()?.catch?.(() => {});
    } catch {
      /* ignore */
    }
    return { text: "", truncated: true, readError: null };
  }
  if (typeof response?.body?.getReader !== "function") {
    try {
      return { text: await response.text(), truncated: false, readError: null };
    } catch (e) {
      return { text: "", truncated: false, readError: e };
    }
  }
  let reader;
  try { reader = response.body.getReader(); }
  catch (readError) { return { text: "", truncated: false, readError }; }
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let truncated = false;
  let readError = null;
  // 取消底层 reader 而非 locked body；不等待 cancel Promise，防上游取消回调挂住。
  const cancel = () => { try { reader.cancel().catch(() => {}); } catch {} };
  let rejectAbort;
  const aborted = new Promise((_, reject) => { rejectAbort = reject; });
  aborted.catch(() => {});
  const onAbort = () => {
    rejectAbort(signal?.reason ?? abortError());
    cancel();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      bytes += value?.byteLength ?? 0;
      if (bytes > cap) {
        truncated = true;
        cancel();
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
    if (!truncated) text += decoder.decode();
  } catch (e) {
    readError = e;
    cancel();
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try { reader.releaseLock(); } catch {}
  }
  return { text, truncated, readError };
}

// Node 的 undici fetch 不认 init.proxy（那是 Bun 专有字段）：CLI 用 node 跑时
// --proxy 会静默直连，代理-only 网络里全部校验失败且用户以为流量走代理（P2-60）。
const proxyAgents = new Map();
let undiciMod;
async function proxyDispatcherFor(proxy) {
  if (typeof process !== "undefined" && process.versions?.bun) return null;
  if (undiciMod === undefined) undiciMod = await import("undici").catch(() => null);
  if (!undiciMod?.ProxyAgent) return null;
  let agent = proxyAgents.get(proxy);
  if (!agent) {
    try {
      agent = new undiciMod.ProxyAgent(proxy);
      proxyAgents.set(proxy, agent);
    } catch {
      return null;
    }
  }
  return agent;
}

// undici 不在场（插件仓库不装依赖，CLI 用系统 node 跑）时的兜底：直接用 node:http/https
// 走代理。http 目标用绝对形式转发，https 目标先 CONNECT 建隧道再 TLS。
// 绝不静默直连：宁可显式失败，也不能让 --proxy 变成一句空话（P2-60）。
async function nodeProxyFetch(url, reqInit, proxy) {
  const { request: httpReq } = await import("node:http");
  const { request: httpsReq } = await import("node:https");
  const { connect: tlsConnect } = await import("node:tls");
  const { Readable } = await import("node:stream");
  const target = new URL(String(url));
  const px = new URL(proxy);
  const proxyHost = px.hostname;
  const proxyPort = Number(px.port) || (px.protocol === "https:" ? 443 : 80);
  const isHttps = target.protocol === "https:";
  const targetPort = Number(target.port) || (isHttps ? 443 : 80);
  const method = reqInit.method || "GET";
  const headers = { ...(reqInit.headers ?? {}) };
  const proxyAuth = px.username
    ? { "proxy-authorization": `Basic ${Buffer.from(`${decodeURIComponent(px.username)}:${decodeURIComponent(px.password)}`).toString("base64")}` }
    : {};

  const toResponse = (msg) => {
    const h = new Headers();
    for (const [k, v] of Object.entries(msg.headers ?? {})) {
      if (Array.isArray(v)) for (const x of v) h.append(k, String(x));
      else if (v != null) h.append(k, String(v));
    }
    const status = msg.statusCode ?? 0;
    const noBody = status === 204 || status === 205 || status === 304;
    return new Response(noBody ? null : Readable.toWeb(msg), {
      status,
      statusText: msg.statusMessage || "",
      headers: h,
    });
  };

  const send = (opts) =>
    new Promise((resolve, reject) => {
      const mod = isHttps ? httpsReq : httpReq;
      const req = mod(opts, (msg) => resolve(toResponse(msg)));
      req.on("error", reject);
      const sig = reqInit.signal;
      if (sig) {
        if (sig.aborted) {
          req.destroy();
          reject(abortError());
          return;
        }
        sig.addEventListener("abort", () => req.destroy(sig.reason ?? abortError()), { once: true });
      }
      if (reqInit.body != null) req.write(reqInit.body);
      req.end();
    });

  if (!isHttps) {
    return send({
      host: proxyHost,
      port: proxyPort,
      method,
      path: String(url),
      headers: { ...headers, host: target.host, ...proxyAuth },
    });
  }

  const socket = await new Promise((resolve, reject) => {
    const creq = httpReq({
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: `${target.hostname}:${targetPort}`,
      headers: { host: `${target.hostname}:${targetPort}`, ...proxyAuth },
    });
    creq.on("connect", (res, sock) => {
      if (res.statusCode !== 200) {
        sock.destroy();
        reject(new ApiError(`代理 CONNECT 失败：HTTP ${res.statusCode}`, { status: 0 }));
        return;
      }
      resolve(sock);
    });
    creq.on("error", reject);
    const sig = reqInit.signal;
    if (sig) {
      if (sig.aborted) {
        creq.destroy();
        reject(abortError());
        return;
      }
      sig.addEventListener("abort", () => creq.destroy(sig.reason ?? abortError()), { once: true });
    }
    creq.end();
  });

  return send({
    host: target.hostname,
    port: targetPort,
    method,
    path: `${target.pathname}${target.search}`,
    headers,
    agent: false,
    createConnection: () => tlsConnect({ socket, servername: target.hostname }),
  });
}

/** 小请求统一入口：带超时、限量读 body、统一错误、返回 headers 供配额读取。 */
export async function apiFetch(url, init = {}) {
  const { timeoutMs = VERIFY_TIMEOUT_MS, signal, headers, method = "GET", body, fetchImpl, dispatcher, proxy } = init;
  const finalSignal = timeoutSignal(timeoutMs, signal);
  const doFetch = fetchImpl ?? fetch;
  // 预置的默认头只建一次，不再每次请求重新展开一遍对象字面量
  const finalHeaders = { ...DEFAULT_HEADERS, ...(headers ?? {}) };
  let response;
  try {
    const reqInit = { method, body, signal: finalSignal, headers: finalHeaders };
    // dispatcher 是 undici 扩展字段；运行时未装 undici 时这里是 undefined，不会传进去。
    if (dispatcher) reqInit.dispatcher = dispatcher;
    // proxy: false = Bun 强制直连（唯一可靠写法）；字符串 = 指定代理；不传 = 跟随环境变量。
    if (proxy === false || (typeof proxy === "string" && proxy)) reqInit.proxy = proxy;
    // Node 走真 fetch 时把代理翻成 undici dispatcher；stub fetch 不受影响（P2-60）
    if (!dispatcher && !fetchImpl && typeof proxy === "string" && proxy) {
      const pd = await proxyDispatcherFor(proxy);
      if (pd) reqInit.dispatcher = pd;
      else if (!process.versions?.bun) response = await nodeProxyFetch(url, reqInit, proxy);
    }
    if (!response) response = await doFetch(url, reqInit);
  } catch (e) {
    if (isAbort(e) && signal?.aborted) throw abortError();
    throw new ApiError(`请求失败：${errorText(e)}`, { status: 0, cause: e });
  }
  const { text, truncated, readError } = await readBodyLimited(response, MAX_BODY_BYTES, finalSignal);
  const data = parseJson(text);
  if (!response.ok) {
    const err = apiErrorFromResponse(response, data, text);
    if (readError || truncated) {
      // 分类信息不可用要显式标注：调用方据此走 retryable，而不是拿空文案判额度/限流（P2-44）
      err.bodyReadFailed = true;
      if (!data) err.message = `上游返回 HTTP ${err.status}（响应体${truncated ? "超限截断" : "读取失败"}，分类信息不可用）`;
    }
    throw err;
  }
  // 200 但 body 断流/截断：绝不能当成功返回空数据（旧版 .catch(()=>"") 的头号灾难，P2-40）
  if (readError) {
    if (signal?.aborted) throw abortError();
    throw new ApiError(`上游响应体读取失败：${errorText(readError)}`, { status: 0, cause: readError });
  }
  if (truncated) {
    throw new ApiError(`上游响应体超过 ${MAX_BODY_BYTES} 字节上限，已截断`, { status: 0 });
  }
  return { status: response.status, headers: response.headers, data, text };
}
