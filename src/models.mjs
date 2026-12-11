// src/models.mjs — 静态模型目录 + 可选的在线刷新。
// 2026-11-26 实测：上游 /v1/models 只回两条 —— deepseek-v4.1-flash-free（chat，1x）
// 与 jev-1.13-free（judge，只服务 /v1/systemone，0.2x）。后者拿来 chat 会 400
// wrong_endpoint，所以**不并进模型表**（否则用户在 Magpie 里选中一个必然报错的项）。
// 缓存：进程内单例 TTL + singleflight，刷新模型列表最多每小时打一次上游。
import {
  DEFAULT_MODEL,
  JUDGE_MODEL,
  MODEL_CONTEXT,
  MODEL_OUTPUT,
  MODEL_LABELS,
  CHAT_ENDPOINT_RE,
  MODEL_LIST_TTL_MS,
  MODEL_LIST_TIMEOUT_MS,
} from "./config.mjs";
import { apiFetch } from "./http.mjs";
import { keyFingerprint } from "./cache-key.mjs";
import { createTtlCache, singleflight } from "./cache.mjs";

/**
 * 上游可控数值只认「有限 number / 非空白数字串」，且按语义过滤。
 * 裸 Number() 会把 true→1、[7]→7、-5→-5，Math.max(1,…) 再把上下文窗口打成 1 token，
 * 宿主据此提前压缩/拒绝长输入（P3-48，与 P1-1「先定型再转换」同族）。
 */
function positiveNum(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/** 价格/倍率：允许 0，但拒绝 bool/数组/NaN/负数。 */
function nonNegNum(v) {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

/** magpie 需要的模型条目形状。 */
export function modelEntry(id, live = {}) {
  const name =
    (typeof live.name === "string" && live.name.trim()) || MODEL_LABELS[id] || id;
  // 上游用的是 OpenAI 风格的 context_length / max_output_tokens；
  // 旧版只读 live.limit.*（上游从不给），于是永远落到默认值 —— 上游改窗口就跟不上。
  const context =
    positiveNum(live.context_length) ?? positiveNum(live.limit?.context) ?? MODEL_CONTEXT;
  const output =
    positiveNum(live.max_output_tokens) ?? positiveNum(live.limit?.output) ?? MODEL_OUTPUT;
  // 能力按 2026-12-11 活体实测声明：上游收图（1×1 红图答对）且会推理（reasoning_content 在场）。
  // 旧版 reasoning/attachment=false 是低报，靠宿主 models.dev 投票才补对（P2-7）。
  const INPUT = { text: true, image: true, audio: false, video: false, pdf: false };
  const OUTPUT = { text: true, image: false, audio: false, video: false, pdf: false };
  return {
    id,
    name,
    limit: { context, output },
    tool_call: true, // config 静态顶层拼写
    toolcall: true, // provider.models 动态顶层拼写（两处都写，防静默关工具）
    reasoning: true,
    attachment: true,
    free: true, // 厂商免费档（模型 id 自带 -free，站点文档声明每日免费额度）
    modalities: { input: ["text", "image"], output: ["text"] },
    capabilities: { reasoning: true, attachment: true, toolcall: true, input: { ...INPUT }, output: { ...OUTPUT } },
    cost: {
      input: nonNegNum(live.cost?.input) ?? 0,
      output: nonNegNum(live.cost?.output) ?? 0,
      cache_read: 0,
      cache_write: 0,
    },
    // 上游的额度倍率（1x / 0.2x）；magpie 不认识，但 usage/诊断会用到
    ...(positiveNum(live.quota_multiplier) != null
      ? { quota_multiplier: positiveNum(live.quota_multiplier) }
      : {}),
  };
}

/**
 * 条目能不能当 chat 模型用。
 * 上游对 judge 模型给了 `endpoint: "/v1/systemone"`；没有 endpoint 字段的按 chat 算
 * （将来上游不写 endpoint 时不会误杀）。
 */
export function isChatModel(live) {
  if (!live || typeof live !== "object") return true;
  const endpoint = typeof live.endpoint === "string" ? live.endpoint.trim() : "";
  if (!endpoint) return true;
  return CHAT_ENDPOINT_RE.test(endpoint);
}

/**
 * 条目深一层拷贝：静态表与在线表里的嵌套对象是 `Object.freeze` 的，直接把同一个引用
 * 交给宿主 → 宿主一旦就地写（补字段 / 改 limit）就在宿主侧抛 TypeError（P3-34）。
 */
function copyEntry(model) {
  if (!model || typeof model !== "object") return model;
  const out = { ...model };
  for (const k of ["limit", "cost"]) {
    if (model[k] && typeof model[k] === "object") out[k] = { ...model[k] };
  }
  if (model.modalities && typeof model.modalities === "object") {
    out.modalities = { ...model.modalities };
    for (const k of ["input", "output"]) {
      if (Array.isArray(model.modalities[k])) out.modalities[k] = [...model.modalities[k]];
    }
  }
  if (model.capabilities && typeof model.capabilities === "object") {
    out.capabilities = { ...model.capabilities };
    for (const k of ["input", "output"]) {
      if (model.capabilities[k] && typeof model.capabilities[k] === "object") {
        out.capabilities[k] = { ...model.capabilities[k] };
      }
    }
  }
  return out;
}

/** 静态兜底表（永远可用，不依赖网络）。表内容冻结，避免调用方改到共享对象。 */
const STATIC_TABLE = Object.freeze({ [DEFAULT_MODEL]: Object.freeze(modelEntry(DEFAULT_MODEL)) });

export function staticModelTable() {
  const out = {};
  for (const [id, model] of Object.entries(STATIC_TABLE)) out[id] = copyEntry(model);
  return out;
}

/**
 * 解析 GET /v1/models 的 OpenAI 兼容响应。
 * @param {any} data
 * @param {{chatOnly?: boolean}} [opts] chatOnly 默认 true：把 judge 之类非 chat 端点剔掉
 */
export function parseModelList(data, opts = {}) {
  const chatOnly = opts.chatOnly !== false;
  const out = {};
  const list = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
  for (const m of list) {
    const id = typeof m === "string" ? m : m?.id;
    if (typeof id !== "string" || !id) continue;
    if (id === "__proto__" || id === "constructor" || id === "prototype") continue; // 原型名 id 跳过（P3）
    // 硬兜底：judge 模型即便上游不再下发 endpoint 字段，也绝不能进 chat 模型表
    // （选中它必然 400 wrong_endpoint，用户只会觉得「供应商坏了」）。
    if (chatOnly && id === JUDGE_MODEL) continue;
    const live = typeof m === "object" && m ? m : {};
    if (chatOnly && !isChatModel(live)) continue;
    out[id] = modelEntry(id, live);
  }
  return out;
}

/**
 * 在线取模型表；失败返回 null（由 index 回退到静态表）。
 */
export async function fetchModelTable(options = {}) {
  const base = String(options.base || "").replace(/\/+$/, "");
  const path = options.modelsPath || "/models";
  const key = options.apiKey || "";
  if (!base || !key) return null;
  try {
    const res = await apiFetch(`${base}${path}`, {
      method: "GET",
      timeoutMs: options.timeoutMs || MODEL_LIST_TIMEOUT_MS,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      dispatcher: options.dispatcher,
      proxy: options.proxy,
      headers: { authorization: `Bearer ${key}` },
    });
    const table = parseModelList(res.data);
    return Object.keys(table).length ? table : null;
  } catch {
    return null;
  }
}

// ---- 进程内单例缓存（挂 globalThis，跨模块实例共享，P1-5）-------------------
// 存 24h 原始条目，TTL 由调用方按 options.modelListTtlMs 判断，故一份缓存可服务多种 TTL。
const SHARED = (globalThis[Symbol.for("magpie-100milionseek.models.v1")] ??= {
  store: createTtlCache({ ttlMs: 24 * 60 * 60_000, staleMs: 24 * 60 * 60_000 }),
  inflight: new Map(),
  failAt: new Map(), // cacheKey -> 上次失败时刻：30s 退避（P2-8）
  lastTable: null,
});
const modelStore = SHARED.store;
const modelInflight = SHARED.inflight;
const modelFailAt = SHARED.failAt;
const MODEL_FAIL_BACKOFF_MS = 30_000;

/** 测试与 README 共用的计数口径。 */
export const modelTableStats = { hit: 0, miss: 0, upstream: 0, coalesced: 0, stale: 0 };

export function resetModelTableCache() {
  modelStore.clear();
  modelInflight.clear();
  modelFailAt.clear();
  SHARED.lastTable = null;
  modelTableStats.hit = 0;
  modelTableStats.miss = 0;
  modelTableStats.upstream = 0;
  modelTableStats.coalesced = 0;
  modelTableStats.stale = 0;
}

/**
 * 带 TTL + 单飞 + 失败回退旧值的模型表读取。
 * @returns {Promise<{table:object|null, cached:boolean, stale?:boolean, ageMs?:number}>}
 */
export async function cachedModelTable(options = {}) {
  const base = String(options.base || "").replace(/\/+$/, "");
  const apiKey = options.apiKey || "";
  const ttlMs = Math.max(1_000, Number(options.ttlMs) || MODEL_LIST_TTL_MS);
  if (!base || !apiKey) return { table: null, cached: false };

  const key = `${base}|${keyFingerprint(apiKey)}`;
  const fresh = modelStore.peek(key);
  if (fresh && fresh.age < ttlMs) {
    modelTableStats.hit += 1;
    return { table: fresh.value, cached: true, ageMs: fresh.age };
  }
  // 失败 30s 退避：上游挂时不再每次 models() 都白打一次 4s 超时（P2-8）
  const failedAt = modelFailAt.get(key) || 0;
  if (failedAt && Date.now() - failedAt < MODEL_FAIL_BACKOFF_MS) {
    const stale = modelStore.getStale(key);
    return { table: stale ?? null, cached: true, stale: Boolean(stale), fellBack: !stale };
  }

  const already = modelInflight.has(key);
  // coalesced 必须在 fn 外计：singleflight 只对首个调用者执行 fn（其余直接拿现有
  // promise，fn 不跑），放 fn 里则首个调用者 already=false → 恒 0（假统计，与 usage 同款）。
  if (already) modelTableStats.coalesced += 1;
  const result = await singleflight(modelInflight, key, async () => {
    // 拿到锁后二次检查：排队期间别的请求可能已经填好了
    const again = modelStore.peek(key);
    if (again && again.age < ttlMs) {
      modelTableStats.hit += 1;
      return { table: again.value, cached: true, ageMs: again.age };
    }
    modelTableStats.miss += 1;
    const table = await fetchModelTable({
      base,
      modelsPath: options.modelsPath,
      apiKey,
      // 1.4.0 修：这里以前把 proxy 整个丢了 —— 配了 proxy:"direct" 的机器上
      // 模型表刷新仍走 HTTPS_PROXY，配了代理 URL 的机器上反而直连，
      // 结果是「在线刷新」长期静默失败、回退静态表。
      proxy: options.proxy,
      timeoutMs: options.timeoutMs || MODEL_LIST_TIMEOUT_MS,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      dispatcher: options.dispatcher,
    });
    if (table) {
      modelStore.set(key, table);
      modelFailAt.delete(key);
      setPeekModelTable(table);
      modelTableStats.upstream += 1;
      return { table, cached: false };
    }
    // 宿主取消（关掉模型列表 / 切页）不是上游故障：以前照样写失败时刻 → 30s 内正常调用
    // 也被退避跳过，用户看到的是「刚关一下列表，模型窗口就退回静态值」（P3-33）。
    if (options.signal?.aborted) {
      const staleOnAbort = modelStore.getStale(key);
      if (staleOnAbort) modelTableStats.stale += 1;
      return {
        table: staleOnAbort ?? null,
        cached: true,
        stale: Boolean(staleOnAbort),
        fellBack: !staleOnAbort,
        aborted: true,
      };
    }
    // 上游挂了：记失败时刻进 30s 退避；有旧值继续用，模型列表不该因此变空
    modelFailAt.set(key, Date.now());
    const stale = modelStore.getStale(key);
    if (stale) {
      modelTableStats.stale += 1;
      return { table: stale, cached: true, stale: true, ageMs: modelStore.peek(key)?.age ?? 0 };
    }
    return { table: null, cached: false, fellBack: true };
  });
  // 并发加入者共享首个调用方的 promise：A 取消后 B 也拿到 aborted，而 B 自己的
  // signal 没取消（P2-59，usage 同款）。用自己的 signal 重跑一次，只重跑一次。
  if (result?.aborted && !options.signal?.aborted && !options.__joinerRetry) {
    return cachedModelTable({ ...options, __joinerRetry: true });
  }
  return result;
}

/** 宿主 providerCfg.models 的 id 列表形态：magpie 实测是字符串（单选）或 id 数组（多选）。 */
function previousIdList(previous) {
  if (typeof previous === "string") return previous.trim() ? [previous.trim()] : [];
  if (Array.isArray(previous)) {
    return previous.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim());
  }
  return [];
}

/**
 * 合并静态 + 在线 + 用户改动。优先级：**用户 providerCfg.models > 在线上游 > 静态兜底**。
 * （1.3.0 修：以前 `if (!merged[id])` 让静态条目挡住在线条目，于是上游的
 *  context_length / name / quota_multiplier 永远进不来，改了窗口也跟不上。）
 */
export function mergeModelTables(staticTable, liveTable, previous = {}) {
  const merged = {};
  for (const [id, model] of Object.entries(staticTable ?? {})) merged[id] = copyEntry(model);
  for (const [id, model] of Object.entries(liveTable ?? {})) {
    if (!model || typeof model !== "object") continue;
    const base = merged[id];
    // 有 base 时也必须整条深拷：只拷 limit 会把 live 的 capabilities/modalities/cost
    // 按引用交给宿主，宿主就地写就污染进程级缓存目录（跨账号共享，直到 TTL）（P2-47）。
    merged[id] = base
      ? copyEntry({ ...base, ...model, limit: { ...(base.limit ?? {}), ...(model.limit ?? {}) } })
      : copyEntry(model);
  }
  // 「用户改动」旧形态：id → 条目对象（宿主老版本）。就地写属性合并。
  const prevMap =
    previous && typeof previous === "object" && !Array.isArray(previous) ? previous : {};
  for (const [id, prev] of Object.entries(prevMap)) {
    // 原型名 id 跳过：merged["__proto__"] 经原型链恒 truthy，旧守卫拦不住 →
    // 赋值改的是返回表的原型，且条目不进 Object.keys（用户选中的模型静默缺失）（P3-49）。
    if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
    if (!Object.prototype.hasOwnProperty.call(merged, id)) continue;
    if (merged[id] && prev && typeof prev === "object") {
      merged[id] = copyEntry({
        ...merged[id],
        ...prev,
        limit: { ...merged[id].limit, ...(prev.limit ?? {}) },
      });
    }
  }
  // 新形态：宿主 providers.json 的 models 实测是字符串、pickedFrom 是 id 数组。以前一律按
  // 「id→条目对象」遍历，字符串被拆成 "0"/"1"/… 字符键 → 用户挑选的 id 永远并进来（P3-32）。
  for (const id of previousIdList(previous)) {
    if (merged[id]) continue;
    if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
    // judge 模型绝不进 chat 表（选中必然 400 wrong_endpoint）；其余未知 id 补一个最简条目，
    // 否则「宿主已选中、目录里却没有」→ 请求无模型可用。
    if (id === JUDGE_MODEL) continue;
    merged[id] = modelEntry(id);
  }
  return merged;
}

/**
 * 同步窥一眼最近一次成功刷到的模型表（可能是旧值），拿不到返回 null。
 * loader 里的 GET /models 用它，避免为了一个本地应答去等网络。
 */
export function peekModelTable() {
  return SHARED.lastTable;
}
/** 由 cachedModelTable 成功后写入；供 relay 的本地 /models 应答使用。 */
export function setPeekModelTable(table) {
  if (table && typeof table === "object") SHARED.lastTable = table;
}

/** 给回退表打 magpie.fellBack 标记：宿主据此知道它不是权威目录、按失败 TTL 重试（P2-8）。 */
export function markFellBack(table) {
  if (table && typeof table === "object") {
    try {
      Object.defineProperty(table, Symbol.for("magpie.fellBack"), { value: true, enumerable: false });
    } catch {
      /* 冻结对象打不上就算了 */
    }
  }
  return table;
}
