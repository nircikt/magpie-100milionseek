// Round 19 regressions. ASCII only. Run: node --experimental-vm-modules --test tests/round19.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUsage, resetUsageCache, usageStats } from '../src/usage.mjs';
import { createKeyHealth } from '../src/key-health.mjs';
import { createFetch } from '../src/relay.mjs';
import { isAbort, maskKey, apiFetch } from '../src/http.mjs';
import { createTtlCache } from '../src/cache.mjs';
import { HundredMillionSeekPlugin } from '../index.mjs';

const KEY = 'hms-' + 'round19fixture';
const auth = () => ({ key: KEY });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const CHAT = 'https://100milionseek.top/v1/chat/completions';
const post = { method: 'POST', body: JSON.stringify({ model: 'x', messages: [] }) };
const quotaRes = (used, withHeaders = true) => new Response(JSON.stringify({ object: 'list', data: [] }), {
  status: 200,
  headers: withHeaders
    ? { 'content-type': 'application/json', 'x-quota-limit': '100', 'x-quota-used': String(used), 'x-quota-remaining': String(100 - used) }
    : { 'content-type': 'application/json' },
});
const relayOpts = { keyFailover: false, sessionRetry: 0, busyRetry: 0 };

// ---- P2-51 (S7): an upstream timeout is not a host cancellation
test('P2-51 isAbort rejects undici TimeoutError text', () => {
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  assert.equal(isAbort(timeout), false);
  assert.equal(isAbort(Object.assign(new Error('x'), { name: 'AbortError' })), true);
  assert.equal(isAbort(Object.assign(new Error('x'), { code: 'ABORT_ERR' })), true);
  assert.equal(isAbort(new Error('aborted by user')), false);
});

test('P2-51 timeout keeps the negative cache alive', async () => {
  resetUsageCache();
  let calls = 0;
  const hang = (_u, init) => new Promise((_res, rej) => {
    calls++;
    init?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })));
  });
  const u = createUsage(auth, { timeoutMs: 60, fetchImpl: hang });
  const r1 = await u({});
  const r2 = await u({});
  assert.ok(r1.error);
  assert.ok(r2.error);
  assert.equal(calls, 1, 'second call must be served from the negative cache');
  resetUsageCache();
});

// ---- P2-52 (S1): asked / printOnly force a real upstream read
test('P2-52 asked bypasses the TTL cache', async () => {
  resetUsageCache();
  let used = 10, calls = 0;
  const u = createUsage(auth, { ttlMs: 300000, fetchImpl: async () => { calls++; return quotaRes(used); } });
  const r1 = await u({});
  used = 90;
  const r2 = await u({ asked: true });
  assert.equal(r1.windows[0].used, 10);
  assert.equal(r2.windows[0].used, 90);
  assert.equal(calls, 2);
  const r3 = await u({ printOnly: true });
  assert.equal(calls, 3);
  assert.equal(r3.windows[0].used, 90);
  resetUsageCache();
});

test('P2-52 asked bypasses the negative cache', async () => {
  resetUsageCache();
  let mode = 'fail', calls = 0;
  const u = createUsage(auth, { fetchImpl: async () => { calls++; if (mode === 'fail') throw new Error('upstream down'); return quotaRes(7); } });
  const r1 = await u({});
  assert.ok(r1.error);
  mode = 'good';
  const r2 = await u({ asked: true });
  assert.equal(r2.error, undefined);
  assert.equal(r2.windows[0].used, 7);
  assert.equal(calls, 2);
  resetUsageCache();
});

// ---- P3-53 (S5): cached usage is handed out as a copy
test('P3-53 usage windows are not aliased across callers', async () => {
  resetUsageCache();
  const u = createUsage(auth, { ttlMs: 300000, fetchImpl: async () => quotaRes(10) });
  const r1 = await u({});
  const r2 = await u({});
  assert.notEqual(r1.windows, r2.windows);
  assert.notEqual(r1.windows[0], r2.windows[0]);
  r1.windows[0].limit = 1;
  r1.windows.push({ name: 'junk' });
  const r3 = await u({});
  assert.equal(r3.windows[0].limit, 100);
  assert.equal(r3.windows.length, 1);
  resetUsageCache();
});

// ---- P3-55 (S3): retry-after coercion
test('P3-55 non-numeric retry_after_s never becomes a retry-after header', async () => {
  // naive coercion used to emit "1" for true and "45" for [45]; a quota default is fine
  const naive = new Map([[true, '1'], ['soon', 'NaN']]);
  for (const bad of [true, [45], {}, 'soon']) {
    const f = createFetch(auth, { ...relayOpts, fetchImpl: async () => new Response(
      JSON.stringify({ error: { message: 'daily quota exceeded', code: 'daily_quota_exceeded', retry_after_s: bad } }),
      { status: 429, headers: { 'content-type': 'application/json' } }) });
    const r = await f(CHAT, post);
    await r.text();
    const got = r.headers.get('retry-after');
    const label = `retry_after_s=${JSON.stringify(bad)}`;
    if (got == null) continue;
    assert.ok(Number.isFinite(Number(got)) && Number(got) > 0, `${label} -> ${got}`);
    assert.notEqual(got, naive.get(bad), label);
    assert.notEqual(got, '45', label);
    assert.notEqual(got, '[object Object]', label);
  }
});

test('P3-55 HTTP-date retry-after becomes seconds', async () => {
  const f = createFetch(auth, { ...relayOpts, fetchImpl: async () => new Response(
    JSON.stringify({ error: { message: 'daily quota exceeded', code: 'daily_quota_exceeded' } }),
    { status: 429, headers: { 'content-type': 'application/json', 'retry-after': new Date(Date.now() + 120000).toUTCString() } }) });
  const r = await f(CHAT, post);
  await r.text();
  const sec = Number(r.headers.get('retry-after'));
  assert.ok(Number.isFinite(sec) && sec > 100 && sec <= 120, `got ${sec}`);
});

// ---- P3-57 (S4): a 200 JSON error envelope on chat is an error, not a success
test('P3-57 chat 200 error envelope is translated and never marks success', async () => {
  const ledger = [];
  const f = createFetch(auth, { ...relayOpts,
    health: { markSuccess: () => ledger.push('success'), markFailure: () => ledger.push('failure'), candidates: () => [] },
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Session expired. Please sign in again.', code: 'session_expired', type: 'auth' } }),
      { status: 200, headers: { 'content-type': 'application/json' } }) });
  const r = await f(CHAT, post);
  const text = await r.text();
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('x-magpie-sign-in'), 'expired');
  assert.ok(text.includes('session_expired'));
  assert.ok(!ledger.includes('success'), 'ledger must not record a success');
});

test('P3-57 chat 200 quota envelope becomes 429', async () => {
  const f = createFetch(auth, { ...relayOpts, fetchImpl: async () => new Response(
    JSON.stringify({ error: { message: 'daily quota exceeded', code: 'daily_quota_exceeded' } }),
    { status: 200, headers: { 'content-type': 'application/json' } }) });
  const r = await f(CHAT, post);
  await r.text();
  assert.equal(r.status, 429);
});

test('P3-57 a normal chat 200 body passes through untouched', async () => {
  const payload = { choices: [{ message: { content: 'hello' } }] };
  const f = createFetch(auth, { ...relayOpts, fetchImpl: async () => new Response(JSON.stringify(payload),
    { status: 200, headers: { 'content-type': 'application/json' } }) });
  const r = await f(CHAT, post);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), payload);
});

// ---- P3-56 (S2): CR-only SSE line endings
for (const [label, sep] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']]) {
  test(`P3-56 SSE ${label} frames are all delivered`, async () => {
    const body = new ReadableStream({
      start(c) {
        const enc = new TextEncoder();
        let n = 0, closed = false;
        const t = setInterval(() => {
          if (closed) { clearInterval(t); return; }
          n++;
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"x"}}]}' + sep + sep));
          if (n >= 12) { clearInterval(t); c.enqueue(enc.encode('data: [DONE]' + sep + sep)); closed = true; c.close(); }
        }, 10);
      },
    });
    const f = createFetch(auth, { ...relayOpts, streamIdleMs: 400,
      fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
    const r = await f(CHAT, { ...post, body: JSON.stringify({ model: 'x', messages: [], stream: true }) });
    const text = await r.text();
    assert.equal((text.match(/data:/g) || []).length, 13, label);
    assert.ok(text.includes('[DONE]'), label);
  });
}

// ---- P3-54 (S6): one site-wide gate, not one per provider instance
test('P3-54 concurrent plugin instances share one site gate', async () => {
  let inflight = 0, peak = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    inflight++; peak = Math.max(peak, inflight);
    await wait(60);
    inflight--;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const p1 = await HundredMillionSeekPlugin({}, { maxInflight: 2, keyFailover: false });
    const p2 = await HundredMillionSeekPlugin({}, { maxInflight: 4, keyFailover: false });
    const f1 = (await p1.auth.loader(auth)).fetch;
    const f2 = (await p2.auth.loader(auth)).fetch;
    const fire = (f) => f(CHAT, post).then((r) => r.text());
    peak = 0; inflight = 0;
    await Promise.all([fire(f1), fire(f1), fire(f1), fire(f2), fire(f2), fire(f2)]);
    assert.ok(peak <= 4, `site-wide peak ${peak} must not exceed the configured limit 4`);
  } finally { globalThis.fetch = realFetch; }
});

// ---- P2-59 (B2): a joiner is not poisoned by the first caller's cancellation
test('P2-59 usage joiner survives the first caller aborting', async () => {
  resetUsageCache();
  let calls = 0;
  const ac = new AbortController();
  const slow = (_u, init) => new Promise((res, rej) => {
    calls++;
    const t = setTimeout(() => res(quotaRes(5)), 120);
    init?.signal?.addEventListener('abort', () => { clearTimeout(t); rej(Object.assign(new Error('cancelled'), { name: 'AbortError' })); });
  });
  const u = createUsage(auth, { fetchImpl: slow });
  const pA = u({ signal: ac.signal });
  await wait(20);
  const pB = u({});
  ac.abort();
  const [A, B] = await Promise.all([pA, pB]);
  assert.ok(A.error, 'the aborted caller still reports cancellation');
  assert.equal(B.error, undefined, 'the joiner must not inherit the cancellation');
  assert.equal(B.windows.length, 1);
  assert.equal(usageStats.coalesced >= 1, true);
  resetUsageCache();
});

// ---- P2-62 (B3): a cross-instance clear is not resurrected
test('P2-62 another instance clearing a cooldown stays cleared', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hms-r19-health-'));
  try {
    const file = join(dir, 'health.json');
    const X = 'hms-' + 'victimkey19';
    const Y = 'hms-' + 'otherkey19';
    const A = createKeyHealth({ file });
    const B = createKeyHealth({ file });
    A.markFailure(X, 'auth');
    const fpX = Object.keys(JSON.parse(readFileSync(file, 'utf8')))[0];
    B.markSuccess(X);
    assert.equal(Object.keys(JSON.parse(readFileSync(file, 'utf8'))).length, 0);
    A.markFailure(Y, 'busy');
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(disk, fpX), false, 'cleared cooldown must not come back');
    assert.equal(createKeyHealth({ file }).isCooling(X), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- P2-58 (B4): a 200 without quota headers must not destroy last-good
test('P2-58 empty quota response never overwrites the last good value', async () => {
  resetUsageCache();
  let mode = 'good';
  const u = createUsage(auth, { ttlMs: 30, fetchImpl: async () => {
    if (mode === 'good') return quotaRes(10);
    if (mode === 'noheaders') return quotaRes(0, false);
    throw new Error('upstream down');
  } });
  const r1 = await u({});
  assert.equal(r1.windows[0].limit, 100);
  mode = 'noheaders';
  await wait(60);
  const r2 = await u({});
  assert.equal(r2.windows[0].limit, 100, 'stale last-good must survive an empty 200');
  mode = 'fail';
  await wait(60);
  const r3 = await u({});
  assert.equal(r3.windows[0].limit, 100, 'last-good must survive a later outage');
  resetUsageCache();
});

// ---- P3-61 (B9): the stale window uses the injected clock
test('P3-61 stale fallback respects the injected clock', async () => {
  resetUsageCache();
  let fake = 1000000, mode = 'good';
  const u = createUsage(auth, { ttlMs: 60000, staleMs: 1800000, now: () => fake, fetchImpl: async () => {
    if (mode === 'good') return quotaRes(10);
    throw new Error('upstream down');
  } });
  await u({});
  mode = 'fail';
  fake += 31 * 60000;
  const r2 = await u({});
  assert.ok(r2.error, 'beyond the stale window an error must surface');
  assert.equal(r2.windows.length, 0);
  resetUsageCache();
});

test('P3-61 cache getStale accepts an explicit clock', () => {
  let fake = 1000;
  const c = createTtlCache({ ttlMs: 100, staleMs: 500, now: () => fake });
  c.set('k', 'v');
  fake += 400;
  assert.equal(c.getStale('k'), 'v');
  assert.equal(c.getStale('k', 1000 + 900), null);
});

// ---- P2-61 (B6): short keys are fully masked
test('P2-61 maskKey hides at least three characters', () => {
  assert.equal(maskKey('hms-' + 'abcd1234'), '************');
  assert.equal(maskKey('hms-' + 'abc123'), '**********');
  const long = 'hms-' + 'abcdefghijklmnop';
  const masked = maskKey(long);
  assert.ok(masked.includes('\u2026'));
  assert.ok(!masked.includes(long));
  assert.ok(long.length - (masked.length - 1) >= 3);
});

// ---- P2-60 (B5): --proxy is honoured on Node, with or without undici present
// The target host is deliberately unresolvable: any success proves the traffic
// went through the proxy. undici's ProxyAgent always CONNECT-tunnels (even for
// http origins), the node:http fallback uses absolute-form forwarding, so the
// fixture proxy speaks both.
test('P2-60 apiFetch routes traffic through the proxy on Node', async () => {
  let targetHits = 0, connects = 0, forwards = 0;
  const HOST = 'hms-proxy-fixture.invalid';
  const target = http.createServer((_req, res) => { targetHits++; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"from":"target"}'); });
  const proxy = http.createServer((req, res) => {
    forwards++;
    const u = new URL(req.url);
    const up = http.request({ host: '127.0.0.1', port: target.address().port, path: u.pathname + u.search, method: req.method, headers: { host: u.host } }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  proxy.on('connect', (req, socket) => {
    connects++;
    const up = net.connect(target.address().port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    const tport = target.address().port, pport = proxy.address().port;
    const url = `http://${HOST}:${tport}/v1/models`;
    // control: without the proxy the unresolvable host must fail
    await assert.rejects(apiFetch(url, { timeoutMs: 4000 }));
    assert.equal(targetHits, 0);
    const out = await apiFetch(url, { proxy: `http://127.0.0.1:${pport}`, timeoutMs: 4000 });
    assert.equal(connects + forwards, 1, 'the proxy must see the request exactly once');
    assert.equal(targetHits, 1);
    assert.equal(out.data.from, 'target');
  } finally { target.close(); proxy.close(); }
});

test('P2-60 apiFetch opens a CONNECT tunnel for https through the proxy', async () => {
  let connects = 0;
  const proxy = http.createServer((_req, res) => { res.writeHead(400); res.end(); });
  proxy.on('connect', (req, socket) => { connects++; socket.destroy(); });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    const pport = proxy.address().port;
    await assert.rejects(apiFetch('https://fixture.invalid/v1/models', { proxy: `http://127.0.0.1:${pport}`, timeoutMs: 4000 }));
    assert.equal(connects, 1, 'https must go through a CONNECT tunnel, never direct');
  } finally { proxy.close(); }
});

// ---- P2-63: a busy account must not cost the user a backoff sleep while spares idle
const busyRes = () => new Response(JSON.stringify({ error: { message: 'upstream busy', code: 'upstream_busy' } }),
  { status: 503, headers: { 'content-type': 'application/json' } });
const okRes = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
  { status: 200, headers: { 'content-type': 'application/json' } });

test('P2-63 busy 503 fails over before any backoff sleep', async () => {
  const A = 'hms-' + 'busyaccountA';
  const B = 'hms-' + 'healthyaccountB';
  const stamps = [];
  const f = createFetch(() => ({ key: A }), {
    sessionRetry: 0, busyRetry: 3, busyRetryBaseMs: 2000,
    fallbackKeys: () => [A, B],
    fetchImpl: async (_u, init) => {
      const auth = String(init.headers?.get?.('authorization') ?? '');
      stamps.push({ at: Date.now(), key: auth.includes(B) ? 'B' : 'A' });
      return auth.includes(B) ? okRes() : busyRes();
    },
  });
  const r = await f(CHAT, post);
  await r.text();
  assert.equal(r.status, 200);
  assert.deepEqual(stamps.map((s) => s.key), ['A', 'B']);
  const gap = stamps[1].at - stamps[0].at;
  assert.ok(gap < 800, `switched after ${gap}ms; must not sleep the 2s backoff first`);
});

test('P2-63 busy 503 with no spare account still backs off', async () => {
  const A = 'hms-' + 'lonelybusyA';
  const stamps = [];
  const f = createFetch(() => ({ key: A }), {
    sessionRetry: 0, busyRetry: 1, busyRetryBaseMs: 300,
    fallbackKeys: () => [A],
    fetchImpl: async () => {
      stamps.push(Date.now());
      return stamps.length >= 2 ? okRes() : busyRes();
    },
  });
  const r = await f(CHAT, post);
  await r.text();
  assert.equal(r.status, 200);
  assert.equal(stamps.length, 2);
  const gap = stamps[1] - stamps[0];
  assert.ok(gap >= 240, `expected the 300ms backoff, got ${gap}ms`);
});
