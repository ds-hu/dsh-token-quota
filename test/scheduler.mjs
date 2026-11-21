import assert from "node:assert/strict";
import test from "node:test";
import { createScheduler } from "../lib/scheduler.js";

const success = { state: "ok", entries: [{ remain: "10" }], headline: { amt: "10" } };
function fixture(query) {
  let time = 1000;
  const config = { enabled: true, apiKey: "old" };
  const history = [];
  const scheduler = createScheduler({ providers: { a: { query } }, getConfig: () => ({ ...config }),
    onRecord: (r) => history.push(r), now: () => time });
  return { scheduler, config, history, advance: (ms) => { time += ms; } };
}
test("returned failures use the complete backoff sequence and auth delay", async () => {
  let code = "network";
  let calls = 0;
  const f = fixture(() => { calls++; return { state: "err", error: { code, message: code }, entries: [] }; });
  for (const delay of [30000, 60000, 120000, 240000, 600000, 600000]) {
    await f.scheduler.run("a");
    const count = calls;
    f.advance(delay - 1);
    await f.scheduler.run("a");
    assert.equal(calls, count);
    f.advance(1);
  }
  code = "auth";
  await f.scheduler.run("a");
  const count = calls;
  f.advance(1800000 - 1);
  await f.scheduler.run("a");
  assert.equal(calls, count);
  assert.ok(f.history.every((r) => !r.ok));
});
test("concurrent refresh callers await one request", async () => {
  let resolve;
  const f = fixture(() => new Promise((r) => { resolve = r; }));
  const first = f.scheduler.run("a");
  const second = f.scheduler.run("a", { force: true });
  assert.equal(first, second);
  await Promise.resolve();
  resolve(success);
  assert.deepEqual(await second, await first);
  assert.equal(f.history.length, 1);
});
test("invalidating an in-flight source change discards the old result and queries again", async () => {
  const requests = [];
  const scheduler = createScheduler({
    providers: { a: { query(config, { signal }) {
      return new Promise((resolve) => requests.push({ signal, resolve }));
    } } },
    getConfig: () => ({ enabled: true }), onRecord() {},
  });
  const stale = scheduler.run("a");
  await Promise.resolve();
  scheduler.invalidate("a");
  const fresh = scheduler.run("a", { force: true });
  await Promise.resolve();
  assert.equal(requests.length, 2, "失效后必须重新发一次查询，不能复用旧请求");
  assert.equal(requests[0].signal.aborted, true);
  assert.notEqual(stale, fresh);
  requests[0].resolve({ ...success, headline: { amt: "stale" } });
  assert.equal(await stale, null, "旧凭据的结果不落地");
  requests[1].resolve({ ...success, headline: { amt: "fresh" } });
  assert.equal((await fresh).headline.amt, "fresh");
  assert.equal(scheduler.getState("a").last.headline.amt, "fresh");
  scheduler.dispose();
});
test("a clear result drops the old success time with the old data", async () => {
  let result = success;
  const f = fixture(() => result);
  await f.scheduler.run("a");
  assert.ok(f.scheduler.getState("a").lastSuccessAt != null);
  result = { state: "off", clear: true, error: { code: "no-account", message: "未登录" }, entries: [] };
  const next = await f.scheduler.run("a", { force: true });
  assert.equal(next.state, "off");
  assert.equal(next.entries.length, 0);
  assert.equal(f.scheduler.getState("a").lastSuccessAt, null, "旧的成功时间不能和已清空的数据一起留下");
});
test("credential replacement and disposal discard late results", async () => {
  let resolve;
  const f = fixture(() => new Promise((r) => { resolve = r; }));
  const pending = f.scheduler.run("a");
  await Promise.resolve();
  f.config.apiKey = "new";
  f.scheduler.sync();
  resolve(success);
  assert.equal(await pending, null);
  assert.equal(f.history.length, 0);
  assert.equal(f.scheduler.getState("a").lastSuccessAt, null);
  const next = f.scheduler.run("a");
  await Promise.resolve();
  f.scheduler.dispose();
  resolve(success);
  assert.equal(await next, null);
  assert.equal(f.scheduler.getState("a").lastSuccessAt, null);
});
test("thrown failures preserve data and a successful manual retry resets delay", async () => {
  let fail = false;
  const f = fixture(() => { if (fail) throw new Error("offline"); return success; });
  await f.scheduler.run("a");
  fail = true;
  const failed = await f.scheduler.run("a", { force: true });
  assert.equal(failed.state, "err");
  assert.deepEqual(failed.entries, success.entries);
  fail = false;
  await f.scheduler.run("a", { force: true });
  assert.equal(f.scheduler.getState("a").failures, 0);
  assert.equal(f.scheduler.getState("a").nextAt, 61000);
});

test("a manual refresh after credential replacement queries the new revision and cancels the old one", async () => {
  const requests = [];
  let cfg = { enabled: true, apiKey: "old" };
  const scheduler = createScheduler({ providers: { a: { query(config, { signal }) {
    return new Promise((resolve) => requests.push({ key: config.apiKey, signal, resolve }));
  } } }, getConfig: () => ({ ...cfg }), onRecord() {} });
  const old = scheduler.run("a");
  await Promise.resolve();
  cfg.apiKey = "new";
  scheduler.sync();
  const fresh = scheduler.run("a", { force: true });
  await Promise.resolve();
  assert.notEqual(old, fresh);
  assert.deepEqual(requests.map((r) => r.key), ["old", "new"]);
  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve({ ...success, headline: { amt: "old" } });
  assert.equal(await old, null);
  assert.equal(scheduler.run("a", { force: true }), fresh);
  requests[1].resolve({ ...success, headline: { amt: "new" } });
  assert.equal((await fresh).headline.amt, "new");
  scheduler.dispose();
});
