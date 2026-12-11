// src/limit.mjs — 插件内总并发闸（信号量 + FIFO 排队）。
//
// 为什么需要（2026-12-01 真机实测）：
// · 单账号 10 并发 → 10/10 200（只是慢，p50 27s、尾 92s）；
// · 24 并发**分散到 18 个不同账号** → 13×503 `upstream_saturated` + 5×524，只 6/24 成功。
// 结论：站点的饱和判定是「同一出口 / 站点侧」的，换 Key 换不掉 —— 只能在插件里排队，
// 把在途请求压到阈值以下，让宿主永远拿到 200 而不是 503。
//
// 语义：
// · acquire(signal) 拿到「占用一个槽位」的权利，返回幂等的 release()；
// · 排队中 signal 被 abort → 立刻抛 AbortError，不占槽位、不漏 release；
// · release 会唤醒队首，槽位按 FIFO 分配（先到先服务，避免饿死）。
import { abortError } from "./http.mjs";

/**
 * @param {number} maxInflight 同时在途的请求上限
 * @returns {{acquire:(signal?:AbortSignal, opts?:{maxWaitMs?:number})=>Promise<()=>void>, stats:object, setLimit:(n:number)=>void}}
 */
export function createGate(maxInflight) {
  const clamp = (n) => Math.max(1, Math.min(64, Math.trunc(Number(n) || 1)));
  let limit = clamp(maxInflight);
  let active = 0;
  /** @type {{resolve:Function,reject:Function,signal?:AbortSignal,onAbort?:Function,timer?:any,overCommit?:boolean}[]} */
  const queue = [];
  const stats = { limit, active: 0, queued: 0, served: 0, aborted: 0, overcommitted: 0 };

  const syncStats = () => {
    stats.limit = limit;
    stats.active = active;
    stats.queued = queue.length;
  };

  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active = Math.max(0, active - 1);
      stats.served += 1;
      pump();
    };
  };

  function grant(entry) {
    active += 1;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.onAbort) entry.signal?.removeEventListener?.("abort", entry.onAbort);
    syncStats();
    entry.resolve(makeRelease());
  }

  /**
   * 排队超过 maxWaitMs 就**放行**（超发一个，不再守 limit）。
   * 为什么：站点慢（p50 30s）时，守着 limit 会让队尾请求在外面等上百秒，
   * 宿主自己会先掐断（2026-12-01 实测：24 并发经网关，14 个在 154s 被掐成 fetch failed）。
   * 宁可超发一个、让它去撞一次 503（快速失败），也不要拖到被宿主掐死。
   */
  function overCommit(entry) {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.onAbort) entry.signal?.removeEventListener?.("abort", entry.onAbort);
    const i = queue.indexOf(entry);
    if (i >= 0) queue.splice(i, 1);
    // 超发也真的算一个在途：请求确实发出去了，释放时同样要减回来
    active += 1;
    stats.overcommitted += 1;
    syncStats();
    entry.resolve(makeRelease());
  }

  function pump() {
    while (active < limit && queue.length > 0) {
      const entry = queue.shift();
      if (entry.signal?.aborted) {
        stats.aborted += 1;
        entry.reject(abortError());
        continue;
      }
      grant(entry);
    }
    syncStats();
  }

  return {
    stats,
    /** 排队拿槽位；取消时抛 AbortError。maxWaitMs>0 时排队超时改为放行（超发）。 */
    acquire(signal, opts = {}) {
      if (signal?.aborted) return Promise.reject(abortError());
      const maxWaitMs = Math.max(0, Math.trunc(Number(opts?.maxWaitMs) || 0));
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, signal, onAbort: null, timer: null };
        if (signal?.addEventListener) {
          entry.onAbort = () => {
            const i = queue.indexOf(entry);
            if (i >= 0) queue.splice(i, 1);
            if (entry.timer) clearTimeout(entry.timer);
            stats.aborted += 1;
            syncStats();
            reject(abortError());
          };
          signal.addEventListener("abort", entry.onAbort, { once: true });
        }
        queue.push(entry);
        syncStats();
        pump();
        // 还排在队里（没被 grant / abort）才挂超时放行
        if (maxWaitMs > 0 && queue.includes(entry)) {
          entry.timer = setTimeout(() => {
            if (queue.includes(entry)) overCommit(entry);
          }, maxWaitMs);
          // 别让这个定时器把宿主的事件循环吊着（Node 的 test runner 会等它）
          entry.timer?.unref?.();
        }
      });
    },
    /** 运行时调整上限（≥1）；调大后会把排队中的请求放进去。 */
    setLimit(next) {
      limit = clamp(next);
      syncStats();
      pump();
    },
  };
}

/**
 * 把 release 挂到响应流结束（读完 / 出错 / 被取消）——
 * 流式响应会占着槽位直到最后一个 chunk，这才是上游真正的在途时长。
 * maxHoldMs>0：兜底安全闸——宿主若丢掉 Response 既不读也不取消（弃读），
 * pull/cancel 永不触发，槽位会永久泄漏；到点强制 finish() 并取消上游 reader。
 * @template T
 * @param {T} body ReadableStream（或 null）
 * @param {() => void} release
 * @param {number} [maxHoldMs=0] 占槽上限（0=不设兜底）
 * @returns {T|ReadableStream}
 */
export function releaseOnEnd(body, release, maxHoldMs = 0) {
  if (!body || typeof body.getReader !== "function") {
    // 没有 body（204 / HEAD / 已被消费）：立刻释放，绝不让槽位泄漏
    try {
      release();
    } catch {
      /* ignore */
    }
    return body;
  }
  const reader = body.getReader();
  let done = false;
  let holdTimer = null;
  const finish = () => {
    if (done) return;
    done = true;
    if (holdTimer) clearTimeout(holdTimer);
    try {
      release();
    } catch {
      /* ignore */
    }
  };
  if (maxHoldMs > 0) {
    holdTimer = setTimeout(() => {
      // 弃读兜底：到点还没读完 → 释放槽位并取消上游（幂等；正常读完会先 clearTimeout）
      finish();
      try {
        reader.cancel("slot hold timeout");
      } catch {
        /* ignore */
      }
    }, maxHoldMs);
    holdTimer?.unref?.();
  }
  return new ReadableStream({
    async pull(controller) {
      try {
        const step = await reader.read();
        if (step.done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(step.value);
      } catch (e) {
        finish();
        controller.error(e);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
}
