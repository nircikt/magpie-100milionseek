/**
 * magpie-100milionseek — 100 Million Seek (100milionseek.top) 的 Magpie provider 插件。
 *
 * 只做一件事：把站的 hms- API Key 变成 magpie 里能登录、能用的模型供应商。
 * - 登录：只填 Key（GET /v1/models 校验），base 固定 https://100milionseek.top/v1。
 * - 批量导入：宿主支持 auth.import / importFrom 私有钩子（契约速查 §P1.2，随版本漂移），
 *   插件已实现 GUI 批量粘贴（见 authHook.import）；独立 CLI（cli/import-keys.mjs）是另一条
 *   更快的批量通道，直接把多个 Key 写成 plugin-auth.json 的 hms / hms#slot 条目。
 *
 * 导出说明：Magpie 把「导出的每个函数」都当插件调用，故只导出一个工厂函数，
 * 测试用的内部对象叫 _internal（非函数）。
 *
 * 延迟/吞吐要点（相对上一版）：
 * - loader 的 fetch 只建一次（旧版每次请求都 createFetch，重复建闭包 + 重算模型表）。
 * - usage 缓存从「每次 hook 新建实例」改成进程级单例 + singleflight + 失败回退旧值。
 * - 模型表带 TTL + 单飞，且 GET /v1/models 直接命中进程内缓存，不再打上游。
 */
import {
  PROVIDER,
  PROVIDER_NAME,
  VERSION,
  BASE,
  SDK,
  DOCS_URL,
  MODELS_PATH,
  DEFAULT_MODEL,
  DEFAULTS,
  CLAMP,
  PROVIDER_ID_RE,
  ICON,
  ACCOUNT_CONCURRENCY,
  MODEL_LIST_TTL_MS,
  USAGE_TTL_MS,
  USAGE_TIMEOUT_MS,
} from "./src/config.mjs";
import { parseCredentialBlob, dedupeEntries, isValidKey } from "./src/bulk-import.mjs";
import {
  keyOnlyLogin,
  apiKeyOf,
  verifyApiKey,
  successAuth,
  failedAuth,
  accountLabelOf,
  uidOf,
} from "./src/auth.mjs";
import { createFetch } from "./src/relay.mjs";
import { createGate } from "./src/limit.mjs";

/**
 * 进程级并发闸单例（按 providerId + 上限做 key）。
 * 宿主可能对同一个 provider 多次调用插件工厂（历史上见过「每个账号一次 loader」的形态），
 * 闸必须跨实例共享 —— 否则 18 个实例各 8 个槽位 = 144 并发，等于没闸。
 */
// 挂 globalThis：宿主同进程可加载多份模块实例（网关/GUI 双副本，陷阱 #90），
// 模块级 Map 会让每份实例各持一个闸 → 8×N 并发等于没闸（P1-5）。
const sharedGates = (globalThis[Symbol.for("magpie-100milionseek.gates.v1")] ??= new Map());
function sharedGateFor(providerId, limit) {
  const n = Math.trunc(Number(limit) || 0);
  if (n <= 0) return null;
  // 按**站点**键控，不按 providerId/limit：站点饱和判定是出口级的（limit.mjs 头注释实测
  // 「换 Key 无效」）。旧键 `${providerId}::${n}` 会①改 maxInflight 时分叉双闸（旧 loader
  // 闭包持旧闸）②hms/hms2 双实例各建闸 → 站点在途 = 各闸之和，等于没闸（P3-54）。
  const key = `site::${BASE}`;
  let gate = sharedGates.get(key);
  if (!gate) {
    gate = createGate(n);
    sharedGates.set(key, gate);
  } else if (gate.stats && n > gate.stats.limit) {
    // 上限变更走既有 setLimit 收敛，不新建；取较大值，避免后建实例把预算调小
    gate.setLimit(n);
  }
  return gate;
}
import { createKeyPool } from "./src/key-pool.mjs";
import { createKeyHealth } from "./src/key-health.mjs";
import {
  staticModelTable,
  fetchModelTable,
  mergeModelTables,
  cachedModelTable,
  peekModelTable,
  markFellBack,
  parseModelList,
  isChatModel,
} from "./src/models.mjs";
import { createUsage } from "./src/usage.mjs";
import { redact } from "./src/http.mjs";
import { getUpstreamDispatcher, ensureUpstreamDispatcher, poolInfo } from "./src/pool.mjs";

const TRUE_WORDS = new Set(["true", "1", "on", "yes", "enabled"]);
const FALSE_WORDS = new Set(["false", "0", "off", "no", "disabled"]);

/**
 * 宿主 options 里的布尔。GUI 勾选框给的是真布尔，但 plugins.json 手改 / 老版本配置里
 * 会出现 "false" / 0 —— 以前 liveModelList/keyFailover 用 `!== false`（"false" 仍是开）、
 * debugTiming 用 `=== true`（"true" 仍是关），同一份配置两种口径（P3-31）。
 */
function boolOpt(value, fallback) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value !== 0 : fallback;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (!v) return fallback;
    if (TRUE_WORDS.has(v)) return true;
    if (FALSE_WORDS.has(v)) return false;
  }
  return fallback;
}

function clampInt(value, min, max, fallback) {
  // 宿主未配置的数字选项可能是 ""：Number("")=0 会骗过 isFinite，把 maxInflight/sessionRetry
  // 静默降到 0（关闸/关重试）。空串/null/undefined 一律回退默认（P2-1，陷阱 #95）。
  if (value == null || (typeof value === "string" && value.trim() === "")) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** 收口所有 options；未知字段忽略，默认值来自 config。 */
function readOptions(raw = {}) {
  // 宿主可能把 options 传成 null / 数组 / 标量（plugins.json 里 options 被清空或被改成字符串）：
  // 以前直接读 raw.providerId → TypeError → 工厂整体 reject，供应商整块不加载（P2-28）。
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  // providerId 先归一（trim + 小写）再校验：以前先跑正则再 toLowerCase，于是 "HMS2"/"Hms-Free"
  // 校验失败 → 静默回退默认 id，用户配的 provider id 完全没生效（P3-29）。
  const wantedId = typeof src.providerId === "string" ? src.providerId.trim().toLowerCase() : "";
  const providerId = PROVIDER_ID_RE.test(wantedId) ? wantedId : DEFAULTS.providerId;
  return {
    providerId,
    maxConcurrency: clampInt(
      src.maxConcurrency,
      CLAMP.maxConcurrency[0],
      CLAMP.maxConcurrency[1],
      DEFAULTS.maxConcurrency
    ),
    usageCacheMs: clampInt(
      src.usageCacheMs,
      CLAMP.usageCacheMs[0],
      CLAMP.usageCacheMs[1],
      DEFAULTS.usageCacheMs
    ),
    usageTimeoutMs: clampInt(
      src.usageTimeoutMs,
      CLAMP.usageTimeoutMs[0],
      CLAMP.usageTimeoutMs[1],
      DEFAULTS.usageTimeoutMs
    ),
    liveModelList: boolOpt(src.liveModelList, true),
    modelListTtlMs: clampInt(
      src.modelListTtlMs,
      CLAMP.modelListTtlMs[0],
      CLAMP.modelListTtlMs[1],
      DEFAULTS.modelListTtlMs
    ),
    importMax: clampInt(src.importMax, CLAMP.importMax[0], CLAMP.importMax[1], DEFAULTS.importMax),
    keyLabel: typeof src.keyLabel === "string" ? src.keyLabel.trim() : DEFAULTS.keyLabel,
    debugTiming: boolOpt(src.debugTiming, false),
    // 工具裁剪名单：精确名或 "前缀*"
    dropTools: Array.isArray(src.dropTools)
      ? src.dropTools.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim())
      : DEFAULTS.dropTools,
    // "direct" | "http://..." | ""（跟环境变量）；"DIRECT"/"Direct" 也算 direct（P3-30）
    proxy: (() => {
      if (typeof src.proxy !== "string") return DEFAULTS.proxy;
      const p = src.proxy.trim();
      if (!p) return DEFAULTS.proxy;
      return p.toLowerCase() === "direct" ? "direct" : p;
    })(),
    // 429 并发限流时插件内重试次数（0 = 关，直接交给宿主）
    sessionRetry: clampInt(
      src.sessionRetry,
      CLAMP.sessionRetry[0],
      CLAMP.sessionRetry[1],
      DEFAULTS.sessionRetry
    ),
    // 503 站点过载时的重试次数与退避基准（饱和时 503 回得很快，多试几次很划算）
    busyRetry: clampInt(src.busyRetry, CLAMP.busyRetry[0], CLAMP.busyRetry[1], DEFAULTS.busyRetry),
    busyRetryBaseMs: clampInt(
      src.busyRetryBaseMs,
      CLAMP.busyRetryBaseMs[0],
      CLAMP.busyRetryBaseMs[1],
      DEFAULTS.busyRetryBaseMs
    ),
    // 插件内在途请求上限：站点饱和阈值实测 10~24 并发，且换 Key 无效 → 默认压到 8
    maxInflight: clampInt(
      src.maxInflight,
      CLAMP.maxInflight[0],
      CLAMP.maxInflight[1],
      DEFAULTS.maxInflight
    ),
    // 排队超过这么久就放行（超发），免得队尾被宿主先掐断
    queueMaxWaitMs: clampInt(
      src.queueMaxWaitMs,
      CLAMP.queueMaxWaitMs[0],
      CLAMP.queueMaxWaitMs[1],
      DEFAULTS.queueMaxWaitMs
    ),
    // 429 时插件内换 Key 重发（不依赖宿主是否认识 x-magpie-failover）
    keyFailover: boolOpt(src.keyFailover, true),
    // SSE 空闲看门狗（0 = 关）：上游挂死时掐断流并释放并发槽位
    streamIdleMs: clampInt(
      src.streamIdleMs,
      CLAMP.streamIdleMs[0],
      CLAMP.streamIdleMs[1],
      DEFAULTS.streamIdleMs
    ),
  };
}

/**
 * 插件工厂。
 * @param {object} input Magpie/OpenCode 注入（client、directory、serverUrl 等）
 * @param {object} options plugins.json 的 options
 */
export const HundredMillionSeekPlugin = async (input = {}, options = {}) => {
  const opts = readOptions(options);
  const provider = opts.providerId || PROVIDER;
  const ctx = input ?? {};

  const log = (...args) => {
    try {
      ctx.client?.app?.log?.("[hms]", ...args);
    } catch {
      /* ignore */
    }
  };

  // 进程内共享连接池：拿得到就用，拿不到下次再说（不阻塞首次请求太久）
  let dispatcher = getUpstreamDispatcher();
  if (!dispatcher) {
    dispatcher = await ensureUpstreamDispatcher();
    if (dispatcher) log(`上游连接池已启用：${JSON.stringify(poolInfo())}`);
  }

  // 429 换号用的 Key 池：读 Magpie 登录态文件，按 provider 取同站的其他 hms- Key。
  // 只在插件工厂构造一次；读盘有 30s 缓存，不进请求热路径。
  // 1.3.3：池子带健康账本（key-health），冷却中的账号会被排到最后。
  const keyPool = opts.keyFailover ? createKeyPool(provider) : null;
  const fallbackKeysFor = (currentKey) => keyPool?.candidates(currentKey) ?? [];

  // 1.4.0：插件内总并发闸（进程级单例，18 个账号共享这 8 个槽位）。
  // 实测站点饱和判定在 10~24 并发之间且**换 Key 无效** → 在这里排队，比撞 503 划算。
  const gate = sharedGateFor(provider, opts.maxInflight);
  if (gate) log(`并发闸已启用：在途上限 ${opts.maxInflight} · 排队超时 ${opts.queueMaxWaitMs}ms 放行`);

  // loader 的 fetch 只创建一次，后续所有请求复用同一闭包。
  // 按 getAuth 函数引用缓存：宿主给每个账号传不同 getAuth 时不会串号；
  // 宿主对同一账号重复调用时仍然复用同一个 fetch 闭包。
  const fetchCache = new Map();
  const fetchFor = (getAuth) => {
    let sharedFetch = fetchCache.get(getAuth);
    if (!sharedFetch) {
      sharedFetch = createFetch(getAuth, {
        base: BASE,
        modelsPath: MODELS_PATH,
        dispatcher,
        debugTiming: opts.debugTiming,
        dropTools: opts.dropTools,
        proxy: opts.proxy,
        sessionRetry: opts.sessionRetry,
        busyRetry: opts.busyRetry,
        busyRetryBaseMs: opts.busyRetryBaseMs,
        gate,
        queueMaxWaitMs: opts.queueMaxWaitMs,
        keyFailover: opts.keyFailover,
        fallbackKeys: fallbackKeysFor,
        health: keyPool?.health,
        streamIdleMs: opts.streamIdleMs,
      });
      fetchCache.set(getAuth, sharedFetch);
    }
    return sharedFetch;
  };

  // usage hook：缓存挂在模块级 store 上（跨实例共享），这里只省闭包构造。
  // 同样按 getAuth 引用缓存，避免多账号额度互相读错。
  const usageCache = new Map();
  const usageFor = (getAuth) => {
    let sharedUsage = usageCache.get(getAuth);
    if (!sharedUsage) {
      sharedUsage = createUsage(getAuth, {
        base: BASE,
        ttlMs: opts.usageCacheMs,
        timeoutMs: opts.usageTimeoutMs,
        dispatcher,
        proxy: opts.proxy === "direct" ? false : opts.proxy,
      });
      usageCache.set(getAuth, sharedUsage);
    }
    return sharedUsage;
  };

  const authHook = {
    provider,
    maxConcurrency: Math.min(ACCOUNT_CONCURRENCY, opts.maxConcurrency),
    icon: ICON,

    methods: [
      {
        type: "api",
        label: "API Key",
        placeholder: "hms-…",
        prompts: [
          {
            type: "password",
            key: "key",
            message: "100 Million Seek API Key",
            placeholder: "hms-xxxxxxxxxxxx",
            validate: (v) => (isValidKey(v) ? true : "Key 应以 hms- 开头（至少 6 位）"),
          },
        ],
        async authorize(inputs = {}, callOpts = {}) {
          const result = await keyOnlyLogin(inputs, {
            defaultLabel: opts.keyLabel,
            // 代理策略与取消信号透传：direct/自定义代理下登录不再走错出口，
            // 宿主取消登录时校验请求立刻中断（P2-12）
            proxy: opts.proxy,
            signal: callOpts?.signal ?? inputs?.signal,
          });
          if (result.type === "success") {
            log(`账号已登录：${accountLabelOf(result.key, result.metadata?.label)}`);
          }
          return result;
        },
      },
    ],

    async loader(getAuth) {
      return {
        baseURL: BASE,
        // 复用同一个函数引用；宿主每次 model 调用都会走它
        fetch: fetchFor(getAuth),
      };
    },

    async usage(getAuth, _provider, callOpts = {}) {
      // 契约第三参 {signal, printOnly, asked}：手动刷新必须实打上游（P2-52）
      const base = await usageFor(getAuth)({
        signal: callOpts?.signal,
        asked: callOpts?.asked === true,
        printOnly: callOpts?.printOnly === true,
      });
      // 1.3.3：把账号池概览拼进 plan 文案（宿主只显示这一个字段），
      // 让用户一眼看到「18 把里还有几把能用」，而不用去翻 CLI。
      // 1.4.0：**不能就地改** base —— cache.mjs 缓存的是同一个对象，改一次就多挂一段
      // 「· 池 N/N 可用」，刷几次额度就变成一长串。
      // 1.4.1：带上版本号 —— 这样「运行中的宿主到底加载了哪个版本」在 GUI / CLI 里直接可读。
      let plan = `${base.plan || "100 Million Seek"} · v${VERSION}`;
      if (keyPool) {
        try {
          const s = keyPool.summary();
          if (s.total > 1) plan += ` · 池 ${Math.max(0, s.total - s.cooling)}/${s.total} 可用`;
        } catch {
          /* 概览失败不影响额度本身 */
        }
      }
      return { ...base, plan };
    },

    // Magpie 宿主 importFiles 契约：auth.import(texts, { signal }) 返回
    // [{type:"success",key,metadata} | {type:"failed",error}] 数组，
    // 宿主逐条 save() 到 plugin-auth.json。CLI 仍是更快的批量通道。
    async import(texts, context = {}) {
      const list = Array.isArray(texts) ? texts : [texts];
      const blob = list.filter((t) => typeof t === "string").join("\n");
      const { entries, errors } = parseCredentialBlob(blob, {
        max: opts.importMax,
        label: opts.keyLabel,
      });
      const verify = context.verify !== false;
      const proxyOpt = opts.proxy === "direct" ? false : opts.proxy;
      const results = [];
      const unique = dedupeEntries(entries);
      for (const entry of unique) {
        try {
          if (verify) {
            const check = await verifyApiKey(entry.apiKey, { proxy: proxyOpt, signal: context.signal });
            if (!check.ok) {
              results.push({ type: "failed", error: `${accountLabelOf(entry.apiKey, entry.label)}：${check.reason}` });
              continue;
            }
          }
          results.push(successAuth(entry.apiKey, { label: entry.label }));
        } catch (e) {
          results.push({ type: "failed", error: `${accountLabelOf(entry.apiKey, entry.label)}：${redact(e?.message ?? e)}` });
        }
      }
      for (const err of errors) {
        results.push({ type: "failed", error: `第 ${err.line || "?"} 行：${err.reason}` });
      }
      return results;
    },
    importFrom: "粘贴 Key 列表（每行一个，或一段含 hms- Key 的文本）",
    importFroms: {
      zh: "粘贴 Key 列表（每行一个 hms- Key，支持混排/备注/JSON，自动去重）",
      en: "Paste keys, one hms- per line (notes, JSON and mixed text are fine)",
    },
  };

  const providerHook = {
    id: provider,
    async models(providerCfg, { auth, signal } = {}) {
      const staticTable = staticModelTable();
      if (!opts.liveModelList) return markFellBack(mergeModelTables(staticTable, {}, providerCfg?.models));
      let key = apiKeyOf(auth);
      if (!key) {
        const stored = await ctx.client?.auth?.get?.({ path: { id: provider } })?.catch?.(() => null);
        key = apiKeyOf(stored);
      }
      if (!key) return markFellBack(mergeModelTables(staticTable, {}, providerCfg?.models));
      // 带 TTL + 单飞 + 失败回退：连续打开模型列表不会每次都打上游
      const { table } = await cachedModelTable({
        base: BASE,
        modelsPath: MODELS_PATH,
        apiKey: key,
        ttlMs: opts.modelListTtlMs,
        dispatcher,
        signal,
        proxy: opts.proxy === "direct" ? false : opts.proxy,
      });
      if (!table) return markFellBack(mergeModelTables(staticTable, peekModelTable() ?? {}, providerCfg?.models));
      return mergeModelTables(staticTable, table, providerCfg?.models);
    },
  };

  return {
    config(cfg) {
      cfg.provider ??= {};
      cfg.provider[provider] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: staticModelTable(),
        doc: DOCS_URL,
        options: {},
      };
    },
    auth: authHook,
    provider: providerHook,
  };
};

/** 非函数，测试用；Magpie 不会把它当插件调用。 */
export const _internal = {
  readOptions,
  parseCredentialBlob,
  dedupeEntries,
  isValidKey,
  verifyApiKey,
  keyOnlyLogin,
  successAuth,
  failedAuth,
  apiKeyOf,
  createFetch,
  createKeyPool,
  createKeyHealth,
  staticModelTable,
  fetchModelTable,
  mergeModelTables,
  cachedModelTable,
  peekModelTable,
  parseModelList,
  isChatModel,
  createUsage,
  poolInfo,
  DEFAULTS,
  DEFAULT_MODEL,
  PROVIDER,
  BASE,
  MODEL_LIST_TTL_MS,
  USAGE_TTL_MS,
  USAGE_TIMEOUT_MS,
};
