// tests/cli.test.mjs — cli/import-keys.mjs 回归（真实源码 + VM mock，绝不触碰真实配置/网络）。
// 运行：node --experimental-vm-modules --test tests/cli.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { parseCredentialBlob } from "../src/bulk-import.mjs";
import { authBody, uidOf } from "../src/auth.mjs";
import { PROVIDER, BASE, PROVIDER_ID_RE } from "../src/config.mjs";
import { maskKey } from "../src/http.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI_PATH = path.join(ROOT, "cli", "import-keys.mjs");
const SOURCE = fs.readFileSync(CLI_PATH, "utf8");
// 漏 flag 时 vm.SourceTextModule 是 undefined，报错会是一句莫名其妙的
// 「is not a constructor」——这里给出可执行的纠正命令，而不是让人猜。
if (typeof vm.SourceTextModule !== "function") {
  throw new Error(
    "tests/cli.test.mjs 需要 VM 模块：请用 node --experimental-vm-modules --test tests/cli.test.mjs（npm test 已带上该 flag）",
  );
}
// 只把底部 main().catch 挂到 globalThis.__cliDone，方便测试等待异步主流程结束；
// 其余源码逐字执行。process.exit 用哨兵中断，catch 里重新抛出以免被吞成 exitCode=1。
const PATCHED = SOURCE.replace(
  "main().catch((e) => {",
  "globalThis.__cliDone = main().catch((e) => {\n  if (e && e.__cliExit) throw e;",
);
const FAKE_CONFIG = path.resolve("__cli_test_fake_auth.json");
const OLD_KEY = "hms-oldkey123";
const NEW_KEY = "hms-newkey123";

async function runCli({
  args = [],
  stdin = "",
  configContent = "{}",
  configExists = true,
  readError = false,
  verify = async () => ({ ok: true }),
  duringVerify = null,
} = {}) {
  const writes = [];
  const logs = [];
  const errors = [];
  const files = new Map();
  if (configExists) files.set(FAKE_CONFIG, configContent);
  const proc = {
    argv: ["node", "cli/import-keys.mjs", ...args],
    stdin: { isTTY: false },
    env: {},
    pid: 123,
    exitCode: 0,
    exit(code) {
      proc.exitCode = code;
      throw { __cliExit: true, code };
    },
  };
  const mockFs = {
    existsSync: (p) => files.has(p),
    readFileSync: (p) => {
      if (p === 0) return stdin;
      if (readError && p === FAKE_CONFIG) throw new Error("EACCES fixture read failure");
      if (files.has(p)) return files.get(p);
      const e = new Error(`ENOENT ${p}`);
      e.code = "ENOENT";
      throw e;
    },
    writeFileSync: (p, content) => writes.push({ path: p, content }),
    mkdirSync: () => {},
    copyFileSync: () => {},
    renameSync: () => {},
  };
  const hasConfig = args.some((a) => a === "--config" || a.startsWith("--config="));
  const finalArgs = hasConfig ? args : [...args, "--config", FAKE_CONFIG];
  proc.argv = ["node", "cli/import-keys.mjs", ...finalArgs];
  const ctx = vm.createContext({
    console: {
      log: (...a) => logs.push(a.join(" ")),
      error: (...a) => errors.push(a.join(" ")),
    },
    process: proc,
  });
  const mod = new vm.SourceTextModule(PATCHED, { context: ctx, identifier: CLI_PATH });
  await mod.link(async (spec) => {
    let ns;
    if (spec === "node:fs") ns = mockFs;
    else if (spec === "node:os") ns = { homedir: os.homedir };
    else if (spec === "node:path") ns = { join: path.join, dirname: path.dirname, resolve: path.resolve };
    else if (spec === "node:crypto") ns = { createHash: crypto.createHash };
    else if (spec.endsWith("/bulk-import.mjs")) ns = { parseCredentialBlob };
    else if (spec.endsWith("/auth.mjs")) ns = {
      verifyApiKey: async (key, opts) => {
        // lets a test mutate the fake config while verification is "in flight"
        if (duringVerify) duringVerify(files);
        return verify(key, opts);
      },
      authBody,
      uidOf,
    };
    else if (spec.endsWith("/config.mjs")) ns = { PROVIDER, BASE, PROVIDER_ID_RE };
    else if (spec.endsWith("/http.mjs")) ns = { maskKey };
    else throw new Error(`unexpected import ${spec}`);
    const names = Object.keys(ns);
    return new vm.SyntheticModule(
      names,
      function () {
        for (const k of names) this.setExport(k, ns[k]);
      },
      { context: ctx },
    );
  });
  await mod.evaluate();
  try {
    await ctx.__cliDone;
  } catch (e) {
    if (!e || !e.__cliExit) throw e;
  }
  return { exitCode: proc.exitCode, writes, logs, errors };
}

function lastWriteJson(res) {
  assert.ok(res.writes.length > 0, "expected a write");
  return JSON.parse(res.writes[res.writes.length - 1].content);
}

test("未知选项 --dryrun 被拒绝，不写盘", async () => {
  const res = await runCli({ args: ["--no-verify", "--dryrun"], stdin: NEW_KEY });
  assert.equal(res.exitCode, 2);
  assert.equal(res.writes.length, 0);
  assert.ok(res.errors.some((e) => /未知选项/.test(e)), res.errors.join("\n"));
});

test("空 --config= 被拒绝，不回退默认路径写盘", async () => {
  const res = await runCli({ args: ["--no-verify", "--config="], stdin: NEW_KEY });
  assert.equal(res.exitCode, 2);
  assert.equal(res.writes.length, 0);
  assert.ok(res.errors.some((e) => /需要一个值/.test(e)), res.errors.join("\n"));
});

test("--config= 后接 flag 值被拒绝", async () => {
  const res = await runCli({ args: ["--no-verify", "--config=--dry-run"], stdin: NEW_KEY });
  assert.equal(res.exitCode, 2);
  assert.equal(res.writes.length, 0);
});

test("损坏 JSON 配置终止，不覆盖登录态", async () => {
  const res = await runCli({ args: ["--no-verify"], stdin: NEW_KEY, configContent: '{"other":' });
  assert.equal(res.exitCode, 1);
  assert.equal(res.writes.length, 0);
  assert.ok(res.errors.some((e) => /登录态不是合法 JSON|失败/.test(e)), res.errors.join("\n"));
});

test("非对象 JSON 配置终止，不覆盖登录态", async () => {
  for (const bad of ["[]", '"str"', "null", "123"]) {
    const res = await runCli({ args: ["--no-verify"], stdin: NEW_KEY, configContent: bad });
    assert.equal(res.exitCode, 1, `config=${bad}`);
    assert.equal(res.writes.length, 0, `config=${bad}`);
  }
});

test("配置读取失败终止，不覆盖登录态", async () => {
  const res = await runCli({ args: ["--no-verify"], stdin: NEW_KEY, readError: true });
  assert.equal(res.exitCode, 1);
  assert.equal(res.writes.length, 0);
  assert.ok(res.errors.some((e) => /读取登录态失败|失败/.test(e)), res.errors.join("\n"));
});

test("--reset 保留 retryable 主账号，不被新 Key 覆盖", async () => {
  const config = JSON.stringify({
    other: { type: "api", key: "fixture-other" },
    hms: { type: "api", key: OLD_KEY, label: "preserve-me" },
  });
  const res = await runCli({
    args: ["--reset", "--json"],
    stdin: `${OLD_KEY}\n${NEW_KEY}`,
    configContent: config,
    verify: async (key) =>
      key === OLD_KEY ? { ok: false, retryable: true, reason: "fixture 503" } : { ok: true },
  });
  assert.equal(res.exitCode, 0);
  const data = lastWriteJson(res);
  assert.equal(data.hms.key, OLD_KEY, "preserved primary must stay");
  assert.equal(data.hms.label, "preserve-me");
  assert.ok(data.other, "other provider must survive");
  const slotKeys = Object.entries(data).filter(([k]) => k.startsWith("hms#")).map(([, v]) => v.key);
  assert.ok(slotKeys.includes(NEW_KEY), "new key must land in a slot");
  const report = JSON.parse(res.logs[res.logs.length - 1]);
  assert.ok(report.results.some((r) => r.status === "keep"), "report must show keep");
});

test("--reset 仍会替换非 retryable 的失效主账号", async () => {
  const config = JSON.stringify({ hms: { type: "api", key: OLD_KEY } });
  const res = await runCli({
    args: ["--reset", "--json"],
    stdin: `${OLD_KEY}\n${NEW_KEY}`,
    configContent: config,
    verify: async (key) =>
      key === OLD_KEY ? { ok: false, reason: "invalid_api_key" } : { ok: true },
  });
  assert.equal(res.exitCode, 0);
  const data = lastWriteJson(res);
  assert.equal(data.hms.key, NEW_KEY);
});

test("配置文件不存在时按空对象导入", async () => {
  const res = await runCli({ args: ["--no-verify"], stdin: NEW_KEY, configExists: false });
  assert.equal(res.exitCode, 0);
  const data = lastWriteJson(res);
  assert.equal(data.hms.key, NEW_KEY);
});

// ---- round 19 regressions: P1-8, P2-61, P3-63, P3-66 ----

test("P1-8 host account written during verification survives the import", async () => {
  const hostKey = "hms-" + "hostduringverify";
  const res = await runCli({
    args: ["--json"],
    stdin: NEW_KEY,
    configContent: JSON.stringify({ other: { type: "api", key: "fixture-other" } }),
    duringVerify: (files) => {
      const cur = JSON.parse(files.get(FAKE_CONFIG));
      cur.hms = { type: "api", key: hostKey, label: "host-added" };
      files.set(FAKE_CONFIG, JSON.stringify(cur));
    },
  });
  assert.equal(res.exitCode, 0);
  const data = lastWriteJson(res);
  assert.equal(data.hms.key, hostKey, "host primary must not be clobbered");
  assert.equal(data.hms.label, "host-added");
  const slotKeys = Object.entries(data).filter(([k]) => k.startsWith("hms#")).map(([, v]) => v.key);
  assert.ok(slotKeys.includes(NEW_KEY), "imported key must land in a slot");
  assert.ok(data.other, "other provider must survive");
});

test("P1-8 key added by host during verification is not written twice", async () => {
  const res = await runCli({
    args: ["--json"],
    stdin: NEW_KEY,
    configContent: "{}",
    duringVerify: (files) => {
      files.set(FAKE_CONFIG, JSON.stringify({ hms: { type: "api", key: NEW_KEY } }));
    },
  });
  assert.equal(res.exitCode, 0);
  const data = lastWriteJson(res);
  const all = Object.values(data).map((v) => v.key);
  assert.equal(all.filter((k) => k === NEW_KEY).length, 1);
});

test("P3-63 all keys invalid exits 1 and writes nothing", async () => {
  const res = await runCli({
    args: ["--json"],
    stdin: NEW_KEY,
    verify: async () => ({ ok: false, reason: "invalid_api_key" }),
  });
  assert.equal(res.exitCode, 1);
  assert.equal(res.writes.length, 0);
  const report = JSON.parse(res.logs[res.logs.length - 1]);
  assert.equal(report.written, 0);
  assert.equal(report.failed, 1);
});

test("P3-66 invalid --provider is rejected with exit 2", async () => {
  for (const bad of ["Bad ID!", "-lead", "a", "UPPER", "x".repeat(42)]) {
    const res = await runCli({ args: ["--no-verify", "--provider", bad], stdin: NEW_KEY });
    assert.equal(res.exitCode, 2, `provider=${bad}`);
    assert.equal(res.writes.length, 0, `provider=${bad}`);
  }
});

test("P3-66 single-dash option value is rejected", async () => {
  const res = await runCli({ args: ["--no-verify", "--provider", "-x"], stdin: NEW_KEY });
  assert.equal(res.exitCode, 2);
  assert.equal(res.writes.length, 0);
});

test("P2-61 short keys are fully masked in the report", async () => {
  const shortKey = "hms-" + "abcd1234";
  const res = await runCli({
    args: ["--json"],
    stdin: shortKey,
    verify: async () => ({ ok: false, reason: "invalid_api_key" }),
  });
  const report = JSON.parse(res.logs[res.logs.length - 1]);
  const shown = report.results[0].key;
  assert.ok(!shown.includes(shortKey), "full key must not appear");
  assert.ok(/^\*+$/.test(shown), `expected full mask, got ${shown}`);
});