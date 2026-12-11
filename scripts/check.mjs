#!/usr/bin/env node
// 交付自检（dsh-plugin-dev §8）：manifest / 图标 / 单工厂 / 契约字段 / 无本机路径与真 token。
// 直接 import 真实源码做真值断言，不重抄表达式。退出码非 0 即 FAIL。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let fails = 0;
const ok = (cond, msg) => {
  if (cond) console.log(`  ok  ${msg}`);
  else { console.error(`  FAIL ${msg}`); fails++; }
};

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

console.log("[1] manifest");
ok(pkg.type === "module", "type:module");
ok(pkg.main === "./index.mjs" && pkg.exports === "./index.mjs", "main=exports=./index.mjs");
ok(typeof pkg.magpie?.name === "string" && pkg.magpie.name.length > 0, "magpie.name 非空");
ok(/^data:image\/(svg\+xml|png);base64,/.test(pkg.magpie?.icon || ""), "icon 合法 data URI");
ok(pkg.magpie?.providers?.hms?.id === "hms", "magpie.providers.hms.id=hms");
ok(typeof pkg.magpie?.maxConcurrency === "number", "maxConcurrency 数字");
ok(typeof pkg.scripts?.check === "string", "scripts.check 存在");

console.log("[2] 单工厂 + _internal");
const mod = await import(pathToFileURL(join(ROOT, "index.mjs")).href);
const factories = Object.entries(mod).filter(([k, v]) => typeof v === "function" && k !== "_internal");
ok(factories.length === 1, `只导出一个工厂（实际 ${factories.length}：${factories.map(([k]) => k).join(",")}）`);
ok(mod._internal && typeof mod._internal === "object" && typeof mod._internal !== "function", "_internal 是对象非函数");

console.log("[3] 契约字段（真实源码真值）");
const I = mod._internal;
ok(I.PROVIDER === "hms", "PROVIDER=hms");
ok(/^https:\/\/100milionseek\.top/.test(I.BASE), "BASE 指向上游");
const table = I.staticModelTable();
const m = table[I.DEFAULT_MODEL];
ok(Boolean(m), `静态表含默认模型 ${I.DEFAULT_MODEL}`);
ok(m?.tool_call === true && m?.toolcall === true, "tool_call + toolcall 双拼写");
ok(m?.reasoning === true && m?.attachment === true, "reasoning/attachment 按实测=true");
ok(m?.free === true, "free=true（厂商免费档）");
ok(Array.isArray(m?.modalities?.input) && m.modalities.input.includes("image"), "modalities.input 含 image");
ok(m?.capabilities?.input?.image === true && m?.capabilities?.toolcall === true, "capabilities 五类布尔 + toolcall");
ok(typeof m?.limit?.context === "number" && m.limit.context > 0, "limit.context 数字");
ok(typeof m?.cost?.input === "number", "cost.input 数字（不触发陷阱 #128）");

console.log("[4] 版本一致");
const cfg = readFileSync(join(ROOT, "src", "config.mjs"), "utf8");
const ver = (cfg.match(/VERSION\s*=\s*"([^"]+)"/) || [])[1];
ok(ver === pkg.version, `config.VERSION(${ver}) == package.version(${pkg.version})`);

console.log("[5] 源码无本机路径 / 真 token");
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { walk(p); continue; }
    if (!/\.(mjs|js|json|md)$/.test(name)) continue;
    const text = readFileSync(p, "utf8");
    ok(!/[A-Za-z]:\\Users\\/.test(text), `${name} 无本机 Windows 路径`);
    ok(!/hms-[A-Za-z0-9]{20,}/.test(text), `${name} 无疑似真 token（≥20 位）`);
  }
};
walk(join(ROOT, "src"));
walk(join(ROOT, "cli"));
ok(!/[A-Za-z]:\\Users\\/.test(readFileSync(join(ROOT, "index.mjs"), "utf8")), "index.mjs 无本机路径");

console.log("[6] 文档一致性：不得否认宿主 import 钩子（契约 §P1.2 真实存在，1.4.6/1.4.7 纠偏）");
// 只扫活文档与源码头注释；CHANGELOG/AUDIT 的历史记录里出现该措辞是正确的，不扫。
const denialRe = /没有[^。\n]{0,8}import|无 import 字段|宿主无 import|不会调用它做批量/;
for (const f of ["README.md", "index.mjs", join("cli", "import-keys.mjs")]) {
  ok(!denialRe.test(readFileSync(join(ROOT, f), "utf8")), `${f} 不误称宿主无 import 钩子`);
}

console.log(fails === 0 ? "\nCHECK PASS" : `\nCHECK FAIL（${fails} 项）`);
process.exit(fails === 0 ? 0 : 1);