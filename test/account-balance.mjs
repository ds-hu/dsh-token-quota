// test/account-balance.mjs — DeepSeek 账号登录余额（宿主半）
// 覆盖：无 API Key 时用 ctx.deepseekAccount.getBalance 查同一账户钱包；
// 不向 api.deepseek.com 发请求；登录/登出两条路径；钱包 → 条目映射；
// 账号服务缺失时保持原来的「未配置密钥」off（由 mock-dsh 覆盖）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/index.js";
import { accountBalanceResult } from "../lib/providers.js";
import { createScheduler } from "../lib/scheduler.js";

const NS = "dsh-token-quota";

// ---------- 纯映射：Platform 钱包 → 与 API Key 路径相同的条目 ----------
{
  const result = accountBalanceResult(
    [{ currency: "CNY", balance: "20.00" }, { currency: "USD", balance: "5" }],
    [{ currency: "CNY", balance: "10.00" }],
  );
  assert.equal(result.state, "ok");
  assert.equal(result.balanceSource, "account");
  assert.equal(result.headline.amt, "¥30.00 · $5.00", "多币种按各自金额列出，不相加");
  const cny = result.entries.find((entry) => entry.name.includes("CNY"));
  assert.equal(cny.remain, "¥30.00", "余额 = 充值 + 赠送");
  assert.equal(cny.kind, "bal");
  assert.deepEqual(cny.facts, [["partToppedUp", "¥20.00"], ["partGranted", "¥10.00"]]);
  assert.deepEqual(cny.nameSpec, { atom: "entryBalance", args: { currency: "CNY" } });
  const usd = result.entries.find((entry) => entry.name.includes("USD"));
  assert.equal(usd.remain, "$5.00");
  assert.deepEqual(usd.facts, [["partToppedUp", "$5.00"]], "没有赠送钱包的币种不补 0");
  assert.equal(accountBalanceResult([], []), null, "没有钱包 → 不发布 0 余额");
  assert.equal(accountBalanceResult([{ currency: "CNY", balance: "oops" }], []), null, "坏数字 → 不发布");
  assert.equal(accountBalanceResult([{ currency: "EUR", balance: "5" }], []), null, "未知币种不冒充");
}

// ---------- 凭据缺失的退避：账号登出与 auth 同类，30 分钟而不是网络抖动的 30s→10m ----------
{
  let clock = 1_000_000;
  const scheduler = createScheduler({
    providers: {
      deepseek: {
        query: async () => ({ state: "off", error: { code: "no-account", message: "未登录 DeepSeek 账号" }, entries: [], headline: { kind: "amt", amt: "未配置" } }),
      },
    },
    getConfig: () => ({ enabled: true }), onRecord: () => {}, onSample: () => {}, now: () => clock,
  });
  const delays = [];
  for (let i = 0; i < 3; i++) {
    const before = clock;
    await scheduler.run("deepseek", { force: true, interval: 60_000 });
    delays.push(scheduler.getState("deepseek").nextAt - before);
    clock += 1_000;
  }
  assert.deepEqual(delays, [1_800_000, 1_800_000, 1_800_000], "账号登出按凭据问题退避 30 分钟");
  console.log("✓ 退避：no-account 与 auth 一样等 30 分钟，不刷满刷新历史");
}

// ---------- 宿主集成：无 API Key + 账号已登录 ----------
const TEST_HOME = mkdtempSync(join(tmpdir(), "qm-account-home-"));
process.env.DSH_HOME = TEST_HOME;
delete process.env.DEEPSEEK_API_KEY;

let signedIn = true;
let walletMode = "ready"; // ready | empty | broken
let balanceDelay = 0; // 模拟一次在途查询：结果在延迟后按「调用时」的登录态返回
let resolved = {
  suppliers: {
    deepseek: { enabled: false, apiKey: "", baseUrl: "https://api.deepseek.com", warnPct: 80, critPct: 95 },
  },
  intervalSeconds: 60,
  trafficWindowHours: 24,
  retentionDays: 7,
};
const userLayer = { suppliers: {} };
const balanceCalls = [];
const fetchCalls = [];

const mergePatch = (dst, src) => {
  for (const [key, value] of Object.entries(src)) {
    if (value && typeof value === "object" && !Array.isArray(value)) mergePatch(dst[key] ??= {}, value);
    else dst[key] = value;
  }
};

const llm = {
  listProviders: () => [{ id: "deepseek-official" }, { id: "deepseek-account" }],
  listConfigurableProviders: () => [
    { provider: "deepseek-official", displayName: "DeepSeek", settingsNs: "llm-deepseek", settingsPath: [] },
    { provider: "deepseek-account", displayName: "DeepSeek Account", settingsNs: "llm-deepseek-account", settingsPath: [] },
  ],
};

const account = {
  getState: async () => ({ status: signedIn ? "credential-stored" : "signed-out" }),
  getBalance: async (client) => {
    balanceCalls.push(client);
    const signedInAtCall = signedIn;
    if (balanceDelay) await sleep(balanceDelay);
    if (!signedInAtCall) return null;
    if (walletMode === "broken") return { status: "failed" };
    if (walletMode === "empty") return { status: "ready", value: [], bonusWallets: [] };
    return {
      status: "ready",
      value: [{ currency: "CNY", balance: "20.00" }],
      bonusWallets: [{ currency: "CNY", balance: "10.00" }],
    };
  },
};

const ctx = {
  settings: {
    describe: () => [
      { ns: NS, value: resolved, user: userLayer, revision: 1 },
      { ns: "llm-deepseek", value: { apiKeyEnv: "DEEPSEEK_API_KEY" }, user: undefined },
      { ns: "llm-deepseek-account", value: {}, user: undefined },
    ],
    update: async (ns, patch) => {
      assert.equal(ns, NS, "settings 写入必须落在本行 id");
      mergePatch(resolved, patch);
      mergePatch(userLayer, patch);
      for (const cb of ctx._events["loader/volatile-update"] ?? []) cb([]);
    },
  },
  get: (name) => name === "settings" ? ctx.settings
    : name === "credentials" ? { resolve: async () => undefined }
      : name === "llm" ? llm
        : name === "deepseekAccount" ? account
          : undefined,
  webServer: { register: (route) => { ctx._routes.push(route); return () => {}; } },
  on: (name, cb) => { (ctx._events[name] ??= []).push(cb); return () => {}; },
  _routes: [],
  _events: {},
};

globalThis.fetch = async (url) => {
  fetchCalls.push(String(url));
  throw new Error("账号余额路径不应向外部发起请求");
};

const configRef = { get: () => resolved };
const dispose = apply(ctx, configRef);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const emit = (name, ...args) => { for (const cb of ctx._events[name] ?? []) cb(...args); };
const call = async (path, method = "GET") => {
  const route = ctx._routes.find((candidate) => candidate.path === path);
  let status = 0;
  let payload = null;
  const res = { writeHead: (code) => { status = code; }, end: (data) => { payload = JSON.parse(data); } };
  const req = { url: path, method, headers: { origin: "" }, on: () => {} };
  await route.handler(req, res);
  return { status, payload };
};

try {
  await sleep(500); // 首轮扫描 + 自动填入 + 调度 tick

  // 账号登录 = 可用凭据：没有 API Key 也自动启用，且不写 apiKey/apiKeyEnv
  assert.equal(resolved.suppliers.deepseek.enabled, true, "账号已登录 → 自动启用 deepseek（不需要 API Key）");
  assert.equal(resolved.suppliers.deepseek.apiKey, "", "不伪造 API Key");
  assert.equal("apiKeyEnv" in resolved.suppliers.deepseek, false, "账号路径不写凭据引用");
  assert.equal(resolved.suppliers.deepseek.autoSource, "llm-deepseek");

  const state = await call("/api/dsh-token-quota/state");
  const ds = state.payload.suppliers.find((supplier) => supplier.id === "deepseek");
  assert.equal(ds.state, "ok");
  assert.equal(ds.balanceSource, "account", "余额来源标记为账号登录");
  assert.equal(ds.accountSignedIn, true);
  assert.equal(ds.headline.amt, "¥30.00");
  assert.equal(ds.entries.length, 1);
  assert.equal(ds.entries[0].remain, "¥30.00");
  assert.deepEqual(ds.entries[0].facts, [["partToppedUp", "¥20.00"], ["partGranted", "¥10.00"]]);
  assert.equal(fetchCalls.length, 0, "账号余额不请求 api.deepseek.com");

  // 账号接口的请求身份：版本/语言/时区（Platform 用它标记调用来源）
  assert.ok(balanceCalls.length >= 1);
  const client = balanceCalls[0];
  assert.equal(typeof client.version, "string");
  assert.ok(client.version.length > 0);
  assert.equal(typeof client.locale, "string");
  assert.ok(Number.isInteger(client.timezoneOffsetSeconds));
  assert.ok(Math.abs(client.timezoneOffsetSeconds) <= 14 * 3600);
  console.log("✓ 账号余额：无 API Key → 自动启用 + 同一账户钱包（¥30.00）+ 不发 API Key 请求");

  // 成功但钱包数组为空：清掉上次余额，不把旧数字留在错误态下冒充现在
  walletMode = "empty";
  await call("/api/dsh-token-quota/refresh", "POST");
  const empty = await call("/api/dsh-token-quota/state");
  const dsEmpty = empty.payload.suppliers.find((supplier) => supplier.id === "deepseek");
  assert.equal(dsEmpty.state, "err");
  assert.equal(dsEmpty.error.code, "account");
  assert.equal(dsEmpty.entries.length, 0, "空钱包清掉旧余额");
  assert.equal(dsEmpty.balanceSource, null);
  walletMode = "ready";
  await call("/api/dsh-token-quota/refresh", "POST");
  const recovered = await call("/api/dsh-token-quota/state");
  assert.equal(recovered.payload.suppliers.find((supplier) => supplier.id === "deepseek").entries[0].remain, "¥30.00", "恢复后重新显示余额");
  console.log("✓ 空钱包：不保留旧余额；下一次成功立即恢复");

  // 登出发生在一次查询途中：旧查询带的是旧登录态，结果必须按新凭据丢弃并立即重查；
  // 只靠 in-flight 合并会让旧余额一直挂到下一个轮询周期。
  balanceDelay = 150;
  const callsBeforeSignOut = balanceCalls.length;
  const refreshing = call("/api/dsh-token-quota/refresh", "POST");
  for (let i = 0; i < 100 && balanceCalls.length === callsBeforeSignOut; i++) await sleep(10);
  assert.ok(balanceCalls.length > callsBeforeSignOut, "查询应已进入在途");
  signedIn = false;
  emit("credentials/record-updated", "deepseek-account-platform/default");
  await refreshing;
  balanceDelay = 0;
  await sleep(50);
  const after = await call("/api/dsh-token-quota/state");
  const dsAfter = after.payload.suppliers.find((supplier) => supplier.id === "deepseek");
  assert.equal(dsAfter.state, "off");
  assert.equal(dsAfter.error.code, "no-account");
  assert.equal(dsAfter.balanceSource, null);
  assert.equal(dsAfter.accountSignedIn, false, "重扫后登录态归位");
  assert.equal(dsAfter.entries.length, 0, "登出后不保留旧余额条目");
  assert.equal(dsAfter.lastSuccessAt, undefined, "清空后不再报旧的数据时间");
  assert.equal(fetchCalls.length, 0, "登出也不回落到 API Key 请求（没有 Key）");
  console.log("✓ 账号登出（查询在途）：旧结果按新凭据丢弃，立即重查 → off/no-account，不报旧数据时间");

  // 其它凭据记录不触发 DeepSeek 重查：浏览器会话，以及账号服务自己的 device 记录
  // （登录过程中先写 device、后提交授权；命中它会在登录途中有一次「未授权」查询）。
  const callsBefore = balanceCalls.length;
  emit("credentials/record-updated", "client-connection/browser-session");
  emit("credentials/record-updated", "deepseek-account-platform/device");
  await sleep(200);
  assert.equal(balanceCalls.length, callsBefore, "无关凭据记录不触发账号余额查询");
  console.log("✓ 只对授权记录 deepseek-account-platform/default 的变化做出反应");
} finally {
  dispose();
  rmSync(TEST_HOME, { recursive: true, force: true });
}

console.log("\nDeepSeek 账号余额测试全部通过 ✔");
