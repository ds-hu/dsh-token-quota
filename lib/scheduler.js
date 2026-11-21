// 每个宿主实例拥有独立调度器；配置变更使旧请求结果失效。
const BACKOFF = [30_000, 60_000, 120_000, 240_000, 600_000];

export function createScheduler({ providers, getConfig, onRecord, onSample, now = Date.now }) {
  const slots = Object.fromEntries(Object.keys(providers).map((id) => [id, {
    last: null, lastSuccessAt: null, nextAt: 0, failures: 0,
    inFlight: null, controller: null, configKey: null, revision: 0,
  }]));
  let disposed = false;
  function sync(id) {
    const slot = slots[id];
    const config = getConfig(id);
    const key = JSON.stringify(config);
    if (slot.configKey !== key) {
      slot.configKey = key;
      slot.revision++;
      slot.controller?.abort();
      slot.inFlight = null;
      slot.last = null;
      slot.lastSuccessAt = null;
      slot.nextAt = 0;
      slot.failures = 0;
    }
    return config;
  }
  function run(id, { force = false, interval = 60_000 } = {}) {
    const config = sync(id);
    const slot = slots[id];
    if (disposed || !config.enabled) return Promise.resolve(null);
    if (slot.inFlight) return slot.inFlight;
    if (!force && slot.nextAt > now()) return Promise.resolve(slot.last);
    const revision = slot.revision;
    const controller = new AbortController();
    slot.controller = controller;
    const pending = Promise.resolve().then(() => providers[id].query(config, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
    })).catch((error) => ({
      state: "err", error: { code: error?.code || "network", message: error?.message || String(error) },
      entries: [], headline: { kind: "amt", amt: "—" },
    })).then((result) => {
      sync(id);
      if (disposed || revision !== slot.revision) return null;
      const time = now();
      const t = new Date(time).toLocaleTimeString();
      const ok = result.state !== "err" && result.state !== "off";
      if (ok) {
        slot.failures = 0;
        slot.lastSuccessAt = time;
        slot.nextAt = time + interval;
      } else {
        // 凭据缺失不是网络抖动：API Key 未配置/被拒（auth）与 DeepSeek 账号登出（no-account）
        // 都退避到 30 分钟。否则一个「未配置」会把刷新历史表刷满，还会每 30 秒唤醒一次。
        const credentialGap = result.error?.code === "auth" || result.error?.code === "no-account";
        const delay = credentialGap ? 30 * 60_000
          : BACKOFF[Math.min(slot.failures, BACKOFF.length - 1)];
        slot.failures++;
        slot.nextAt = time + delay;
      }
      // 数据来源消失（账号登出/换号、钱包为空）：旧数据的成功时间也不再成立，
      // 否则界面会把「账号未登录」和一条旧的数据时间并排显示。
      if (result.clear) slot.lastSuccessAt = null;
      // 无新条目的失败保留上次数据；部分成功保留本次供应商返回的有效条目。
      // `clear` = 凭据来源消失（例如 DeepSeek 账号登出）：旧条目不属于当前来源，不能继续展示。
      const keepOld = !ok && slot.last && !result.entries?.length && !result.clear;
      const next = { ...result, fetchedAt: t };
      delete next.clear;
      slot.last = keepOld
        ? { ...slot.last, state: result.state, error: result.error, fetchedAt: `${t}（失败）` }
        : next;
      onRecord({ t, supplier: id, ok, error: ok ? null : `${result.error?.code}: ${result.error?.message}`,
        summary: slot.last.headline?.amt ?? slot.last.headline?.pct ?? "—" });
      // 额度历史采样：只认本次新拿到的有效条目（失败保留的旧数据不是「现在的额度」）。
      // 采样异常不能影响调度与卡片显示，因此就地吞掉。
      if (ok && typeof onSample === "function") {
        try { onSample(id, slot.last.entries || [], time); } catch (error) {
          console.warn("[dsh-token-quota] quota sampling failed", error);
        }
      }
      return slot.last;
    }).finally(() => {
      if (slot.inFlight === pending) { slot.inFlight = null; slot.controller = null; }
    });
    slot.inFlight = pending;
    return slot.inFlight;
  }
  return {
    run,
    /**
     * 凭据来源变了（账号登录/登出、换号）：在途请求带的是旧凭据，丢弃它的结果，
     * 并让下一次查询立刻可查。保留 slot.last，直到新结果回来再替换（不闪空）。
     */
    invalidate(id) {
      const slot = slots[id];
      if (!slot) return;
      slot.revision++;
      slot.controller?.abort();
      slot.inFlight = null;
      slot.controller = null;
      slot.nextAt = 0;
    },
    getState(id) {
      const { last, failures, nextAt, lastSuccessAt, inFlight } = slots[id];
      return { last: structuredClone(last), failures, nextAt, lastSuccessAt, inFlight: !!inFlight };
    },
    sync: () => Object.keys(providers).forEach(sync),
    tick(interval) { for (const id of Object.keys(providers)) run(id, { interval }); },
    dispose() { disposed = true; for (const slot of Object.values(slots)) slot.controller?.abort(); },
  };
}
