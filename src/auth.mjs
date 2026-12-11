// src/auth.mjs — 单 Key 登录、校验，以及批量导入写盘所用的登录态结构。
// 站点只有一种登录：Authorization: Bearer hms-…（无 OAuth / AK-SK）。
import {
  BASE,
  MODELS_PATH,
  PROVIDER,
  PROVIDER_NAME,
  VERIFY_TIMEOUT_MS,
  QUOTA_HEADERS,
} from "./config.mjs";
import { keyFingerprint } from "./cache-key.mjs";
import { isValidKey } from "./bulk-import.mjs";
import { apiFetch, ApiError, errorText, maskKey, numberOrNull } from "./http.mjs";

export const looksApiKey = (v) => isValidKey(v);

/** 账号显示名：keyLabel 优先，否则脱敏 Key + 指纹尾号。 */
export function accountLabelOf(key, label = "") {
  if (typeof label === "string" && label.trim()) return label.trim().slice(0, 48);
  return `${PROVIDER_NAME} · ${maskKey(key, 7, 4)}`;
}

/** 稳定账号 uid：指纹即可，绝不落明文。 */
export function uidOf(key) {
  return `hms-${keyFingerprint(key)}`;
}

// 与 usage.num 共用同一守卫（http.numberOrNull）：null/""/空白/布尔/数组一律 null，
// 杜绝 Number(null)=0 伪造 0/0（P1-1），两份实现不再口径漂移。
const quotaNum = numberOrNull;

/**
 * 普通对象 fallback 时做大小写不敏感匹配（P3-37）：
 * Headers 实例本身已规范小写，但测试/内部调用可能传 `{"X-QUOTA-LIMIT":"100"}`。
 * 重复同名头合并出的逗号串（如 "100, 200"）由 quotaNum 的 numberOrNull 自然返回 null，
 * 不会解析成错误数字。
 */
function headerGet(headers, name) {
  if (typeof headers.get === "function") return headers.get(name);
  const lower = String(name).toLowerCase();
  for (const k of Object.keys(headers)) {
    if (String(k).toLowerCase() === lower) return headers[k];
  }
  return undefined;
}

export function quotaFromHeaders(headers) {
  if (!headers) return null;
  const limit = quotaNum(headerGet(headers, QUOTA_HEADERS.limit));
  const used = quotaNum(headerGet(headers, QUOTA_HEADERS.used));
  const remaining = quotaNum(headerGet(headers, QUOTA_HEADERS.remaining));
  const reset = headerGet(headers, QUOTA_HEADERS.reset);
  if (limit == null && used == null && remaining == null) return null;
  return { limit, used, remaining, reset: reset || "" };
}

/**
 * 在线校验 Key：GET /v1/models 带 Bearer；200 视为有效。
 * 用 models 而非 chat/completions，避免校验扣额度。
 * @returns {{ok:boolean, reason?:string, quota?:Object}}
 */
export async function verifyApiKey(apiKey, options = {}) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!looksApiKey(key)) return { ok: false, reason: "Key 形态不合法" };
  // 宿主已取消（登录框关闭/超时）：不再发校验请求（P2-12）
  if (options.signal?.aborted) return { ok: false, reason: "已取消" };

  const base = (options.base || BASE).replace(/\/+$/, "");
  const url = `${base}${MODELS_PATH}`;
  try {
    const res = await apiFetch(url, {
      method: "GET",
      timeoutMs: options.timeoutMs || VERIFY_TIMEOUT_MS,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      proxy: options.proxy,
      headers: { authorization: `Bearer ${key}` },
    });
    const quota = quotaFromHeaders(res.headers);
    return { ok: true, quota: quota ?? undefined };
  } catch (e) {
    let reason = errorText(e);
    if (e instanceof ApiError) {
      if (e.signIn === "expired" || /invalid_api_key|missing_api_key/i.test(`${e.code} ${reason}`)) {
        reason = "Key 无效或已失效（invalid_api_key）";
      } else if (e.status === 429) {
        // 配额耗尽也算有效 Key——只是当天没额度了，仍允许导入
        return { ok: true, quota: quotaFromHeaders(e?.headers), limited: true };
      } else if (e.status === 0 || e.status >= 500 || e.status === 403 || e.status === 408) {
        // 站点降级时 503/524/超时/WAF403 很常见（实测 24h 成功率 86%）：不能说明 Key 坏了。
        // 打 retryable 标记，调用方据此保留原条目 / 提示重试，而不是把健康 Key 当废号丢掉（H7/H12）。
        return { ok: false, retryable: true, reason: `上游暂不可用（${reason}），Key 未验证` };
      }
    }
    return { ok: false, reason };
  }
}

/** authorize 返回值：{type:"success", key, metadata} 供宿主存盘。 */
export function successAuth(key, options = {}) {
  const clean = String(key).trim();
  return {
    type: "success",
    key: clean,
    metadata: {
      provider: options.provider || PROVIDER,
      accountId: uidOf(clean),
      uid: uidOf(clean),
      label: accountLabelOf(clean, options.label),
      mode: "api",
      ...(options.quota ? { lastQuota: options.quota } : {}),
    },
  };
}

export function failedAuth(error) {
  return { type: "failed", error: errorText(error) || "登录失败" };
}

/** 供 CLI 直接写 plugin-auth.json 的登录态 body（OpenCode/magpie api 同形）。 */
export function authBody(key, options = {}) {
  const clean = String(key).trim();
  return {
    type: "api",
    key: clean,
    accountId: uidOf(clean),
    ...(options.label ? { label: String(options.label).slice(0, 48) } : {}),
  };
}

/** 从任意登录态里取出可用的 apiKey。 */
export function apiKeyOf(auth) {
  if (!auth) return "";
  const candidates = [auth.key, auth.apiKey, auth.access, auth.token];
  for (const c of candidates) {
    if (typeof c === "string" && looksApiKey(c.trim())) return c.trim();
  }
  return "";
}

export function isUsableAuth(auth) {
  return Boolean(apiKeyOf(auth));
}

/** api method 的 authorize：magpie 登录框只填 key。 */
export async function keyOnlyLogin(inputs = {}, context = {}) {
  const key = String(inputs.key ?? inputs.apiKey ?? inputs.token ?? "").trim();
  if (!looksApiKey(key)) return failedAuth("请输入 hms- 开头的 API Key");
  const result = await verifyApiKey(key, {
    base: context.base,
    fetchImpl: context.fetchImpl,
    signal: context.signal,
    timeoutMs: context.timeoutMs,
    // "direct" 归一成 Bun 的 proxy:false；空串不传（跟随 env）
    proxy: context.proxy === "direct" ? false : context.proxy || undefined,
  });
  if (!result.ok) return failedAuth(result.reason);
  return successAuth(key, { label: inputs.label || context.defaultLabel, quota: result.quota });
}
