#!/usr/bin/env node
/**
 * magpie-100milionseek 批量导入 CLI
 *
 * 背景：宿主支持 auth.import / importFrom 私有钩子（插件已实现 GUI 批量粘贴）；
 *   本 CLI 是另一条更快的批量通道。登录态统一存在
 *   ~/.config/magpie/plugin-auth.json
 * 结构（扁平对象）：第一个账号在 "hms" 键，其余在 "hms#<slot>" 键。
 * 本脚本把「粘贴的一段文本」智能识别成 hms- Key，逐条校验后写进这个文件。
 *
 * 用法：
 *   node cli/import-keys.mjs                       # 读剪贴板/交互输入
 *   node cli/import-keys.mjs keys.txt              # 从文件读
 *   echo "hms-aaa\nhms-bbb" | node cli/import-keys.mjs
 *   node cli/import-keys.mjs --no-verify keys.txt  # 跳过在线校验（离线快导）
 *   node cli/import-keys.mjs --dry-run keys.txt    # 只预览不写盘
 *   node cli/import-keys.mjs --config /path/plugin-auth.json keys.txt
 *
 * 选项：
 *   --provider <id>       默认 hms（与插件 providerId 保持一致）
 *   --no-verify           不在线校验 Key（默认会 GET /v1/models 校验）
 *   --dry-run             只解析+校验并打印，不写文件
 *   --config <path>       指定 plugin-auth.json 路径
 *   --reset               清空现有同 provider 账号后再写（默认追加去重）
 *   --json                结果以 JSON 输出
 *   -h, --help
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
import { parseCredentialBlob } from "../src/bulk-import.mjs";
import { verifyApiKey, authBody, uidOf } from "../src/auth.mjs";
import { PROVIDER, BASE, PROVIDER_ID_RE } from "../src/config.mjs";
import { maskKey } from "../src/http.mjs";

const ARGS = process.argv.slice(2);

function parseArgs(args) {
  const out = {
    files: [],
    provider: PROVIDER,
    verify: true,
    dryRun: false,
    reset: false,
    json: false,
    config: "",
    help: false,
    stdin: false,
    proxy: "",
  };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--no-verify") out.verify = false;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--reset") out.reset = true;
    else if (a === "--json") out.json = true;
    else if (a === "--stdin") out.stdin = true;
    else if (a === "--direct") out.proxy = "direct";
    else if (a === "-h" || a === "--help") out.help = true;
    else if (a === "--provider" || a === "--config" || a === "--proxy") {
      const v = args[++i];
      // 值不能是另一个 flag：`--config --dry-run` 会把 "--dry-run" 当路径真写盘（P3）
      if (!v || v.startsWith("-")) {
        console.error(`选项 ${a} 需要一个值，收到「${v ?? "(空)"}」。`);
        process.exit(2);
      }
      out[a.slice(2)] = v;
    } else if (a.startsWith("--provider=") || a.startsWith("--config=") || a.startsWith("--proxy=")) {
      const name = a.slice(2, a.indexOf("="));
      const v = a.slice(a.indexOf("=") + 1);
      // 等号形式的值同样不能为空 / 不能是另一个 flag（与空格形式一致）
      if (!v || !v.trim() || v.startsWith("-")) {
        console.error(`选项 --${name} 需要一个值，收到「${v || "(空)"}」。`);
        process.exit(2);
      }
      out[name] = v;
    } else if (a.startsWith("-")) {
      console.error(`未知选项 ${a}。详见 --help。`);
      process.exit(2);
    } else out.files.push(a);
  }
  if (!PROVIDER_ID_RE.test(String(out.provider))) {
    console.error(`--provider 非法：「${out.provider}」。只允许小写字母/数字/连字符，2-41 位，首位不能是连字符。`);
    process.exit(2);
  }
  return out;
}

function defaultConfigPath() {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && xdg.trim() ? xdg : join(homedir(), ".config");
  return join(base, "magpie", "plugin-auth.json");
}

function readAuthFile(path) {
  if (!existsSync(path)) return {};
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`读取登录态失败 ${path}：${e?.message ?? e}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error(`登录态不是合法 JSON ${path}：${e?.message ?? e}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`登录态必须是 JSON 对象 ${path}`);
  }
  return data;
}

function slotSuffix(key) {
  // 用指纹前 6 位做稳定 slot；同一把 key 永远落到同一个条目
  return uidOf(key).replace("hms-", "").slice(0, 6);
}

function collectInput(files, opt) {
  if (files.length) {
    return files.map((f) => {
      try {
        return readFileSync(resolve(f), "utf8");
      } catch (e) {
        throw new Error(`读取文件失败 ${f}：${e.message}`);
      }
    }).join("\n");
  }
  if (opt.stdin || !process.stdin.isTTY) {
    try {
      return readFileSync(0, "utf8");
    } catch {
      return "";
    }
  }
  return "";
}

const HELP = `
magpie-100milionseek 批量导入

把一段文本里的 hms- Key 智能识别出来，逐条校验后写入 Magpie 登录态文件。
支持：一行一个、带序号/备注、逗号/空格分隔、JSON、中英文混排、自动去重。

用法:
  node cli/import-keys.mjs [文件...] [选项]

选项:
  --no-verify        跳过在线校验（默认 GET ${BASE}/models 校验）
  --dry-run          只预览，不写盘
  --config <path>    指定 plugin-auth.json（默认 ${defaultConfigPath()}）
  --provider <id>    登录态 provider id（默认 ${PROVIDER}）
  --reset            先清空现有同 provider 账号再写
  --json             以 JSON 输出结果
  --stdin            强制从 stdin 读取
  --direct           强制直连上游（Bun proxy:false），忽略环境变量代理
  --proxy <url>      指定代理（如 http://127.0.0.1:7897）
  -h, --help         显示帮助
`.trim();

async function main() {
  const opt = parseArgs(ARGS);
  if (opt.help) {
    console.log(HELP);
    return;
  }

  const text = collectInput(opt.files, opt);
  if (!text.trim()) {
    console.error("没有读到任何输入。请把 Key 粘贴进来，或传入文件；详见 --help。");
    process.exitCode = 2;
    return;
  }

  const { entries, errors, stats } = parseCredentialBlob(text, { max: 1000 });
  if (!entries.length) {
    console.error("未从输入中识别出任何合法的 hms- Key。");
    for (const e of errors) console.error(`  第 ${e.line || "?"} 行：${e.reason}`);
    process.exitCode = 2;
    return;
  }

  const configPath = resolve(opt.config || defaultConfigPath());
  const authFile = readAuthFile(configPath);
  const provider = opt.provider;
  const prefix = `${provider}#`;

  // 现有同 provider 的 key 集合（用于去重 + --reset）
  const existingKeys = new Set();
  for (const [name, auth] of Object.entries(authFile)) {
    if (name === provider || name.startsWith(prefix)) {
      const k = auth?.key || auth?.apiKey;
      if (typeof k === "string" && k) existingKeys.add(k.trim());
    }
  }

  const results = [];
  const verified = [];
  const preserveKeys = new Set(); // 上游抖动（retryable）的现有号：--reset 也保留，绝不误删（P1-7）
  for (const entry of entries) {
    const key = entry.apiKey;
    if (existingKeys.has(key) && !opt.reset) {
      results.push({ key, status: "skip", reason: "已存在" });
      continue;
    }
    if (opt.verify) {
      // 1.4.0 修：这里以前写的是 `options.proxy`（未定义变量）→ 默认 --verify 导入
      // 第一个 Key 就 ReferenceError 崩进程；而且 `"direct"` 是模式词，不是代理地址，
      // 直接传给 fetch 的 proxy 字段会被当成主机名。
      const proxyOpt = opt.proxy === "direct" ? false : opt.proxy || undefined;
      const check = await verifyApiKey(key, { proxy: proxyOpt, timeoutMs: 20_000 });
      if (!check.ok) {
        if (check.retryable && existingKeys.has(key)) {
          // 站点暂不可用 ≠ Key 坏了：保留现有条目，不删不判无效（P1-7）
          preserveKeys.add(key);
          results.push({ key, status: "keep", reason: `上游暂不可用，保留原条目（${check.reason}）` });
          continue;
        }
        results.push({ key, status: "invalid", reason: check.reason });
        continue;
      }
    }
    verified.push(entry);
    results.push({ key, status: "ok", reason: opt.verify ? "校验通过" : "未校验" });
  }

  const okCount = verified.length;
  const report = {
    config: configPath,
    provider,
    stats,
    results: results.map((r) => ({
      key: maskKey(r.key),
      status: r.status,
      reason: r.reason,
    })),
    written: 0,
    failed: results.filter((r) => r.status === "invalid").length,
    dryRun: opt.dryRun,
  };

  if (!opt.dryRun && verified.length) {
    // 写前重读：在线校验每把最长 20s，百把可达分钟级；这段窗口里宿主并发写入的
    // 账号，用开头的快照回写会被静默抹掉（P1-8：P1-6 宣称的「写前重读 merge」此前从未落地）。
    const fresh = readAuthFile(configPath);
    const next = { ...fresh };
    if (opt.reset) {
      for (const name of Object.keys(next)) {
        if (name !== provider && !name.startsWith(prefix)) continue;
        const k = next[name]?.key || next[name]?.apiKey;
        if (typeof k === "string" && preserveKeys.has(k.trim())) continue; // 抖动号保留（P1-7）
        delete next[name];
      }
    }
    // 窗口内新出现的同 provider Key 也要去重，否则会写出重复账号（按 reset 后的实际态算）
    const freshKeys = new Set();
    for (const [name, auth] of Object.entries(next)) {
      if (name === provider || name.startsWith(prefix)) {
        const k = auth?.key || auth?.apiKey;
        if (typeof k === "string" && k) freshKeys.add(k.trim());
      }
    }
    // 第一个账号放 provider 主键，其余放 provider#slot；主键被占（含 --reset 保留的抖动号）则都走 slot
    const primaryFree = !next[provider];
    const toWrite = verified.filter((e) => !freshKeys.has(e.apiKey));
    let writtenCount = 0;
    toWrite.forEach((entry, idx) => {
      const body = authBody(entry.apiKey, { label: entry.label });
      let name;
      if (primaryFree && idx === 0) name = provider;
      else {
        let slot = slotSuffix(entry.apiKey);
        while (next[name = `${provider}#${slot}`]) slot = createHash("sha1").update(slot).digest("hex").slice(0, 6);
      }
      next[name] = body;
      writtenCount += 1;
    });

    mkdirSync(dirname(configPath), { recursive: true });
    // 时间戳备份：固定 .bak 会被第二次导入覆盖，丢上一版（P1-6）
    if (existsSync(configPath)) {
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      try {
        copyFileSync(configPath, `${configPath}.bak-${ts}`);
      } catch {
        /* ignore */
      }
    }
    // 原子写：tmp + rename，崩溃不会留下半截 JSON 损坏全供应商登录态（P1-6）
    const tmp = `${configPath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, configPath);
    report.written = writtenCount;
  }

  // 有输入、全部校验失败、零写入 → 非零退出，脚本调用方才能感知（P3-63）。
  // 退出码纪律沿用第 13 轮：坏 JSON 1 / 未知选项 2 / 无输入 2 / 全无效 1。
  if (!opt.dryRun && entries.length > 0 && verified.length === 0) process.exitCode = 1;

  if (opt.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`\n识别：${stats.tokensFound} 个 Key，重复 ${stats.duplicate}，形态错误 ${stats.invalidShape}`);
  console.log(`结果：成功 ${results.filter((r) => r.status === "ok").length}，跳过 ${results.filter((r) => r.status === "skip").length}，无效 ${results.filter((r) => r.status === "invalid").length}`);
  for (const r of results) {
    const tag = { ok: "OK  ", skip: "SKIP", invalid: "BAD ", keep: "KEEP" }[r.status] || "????";
    console.log(`  [${tag}] ${maskKey(r.key)}  ${r.reason}`);
  }
  for (const e of errors) {
    if (e.line) console.log(`  [WARN] 第 ${e.line} 行：${e.reason}`);
  }
  if (opt.dryRun) {
    console.log("\n(dry-run，未写盘)");
  } else {
    console.log(`\n已写入 ${report.written} 个账号 → ${configPath}`);
    console.log("生效：magpie plugin off <spec> && magpie plugin on <spec> && magpie provider on hms（重载即可，无需重启 Magpie）。");
  }
}

main().catch((e) => {
  console.error(`失败：${e?.message ?? e}`);
  process.exitCode = 1;
});
