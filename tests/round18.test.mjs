import test from 'node:test';
import assert from 'node:assert/strict';
import { apiFetch, readBodyLimited } from '../src/http.mjs';
import { createTiming, tapStream } from '../src/timing.mjs';
import { createUsage, resetUsageCache } from '../src/usage.mjs';
import { modelEntry, mergeModelTables, staticModelTable, parseModelList } from '../src/models.mjs';
import { MODEL_CONTEXT, MODEL_OUTPUT } from '../src/config.mjs';
import { _internal } from '../index.mjs';
const key = 'hms-' + 'round18fixture';
const enc = new TextEncoder();
const wait = ms => new Promise(r => setTimeout(r, ms));

for (const external of [true, false]) test(`body deadline cancels reader: external=${external}`, async () => {
  let cancelled = false;
  const body = new ReadableStream({ start(c) { c.enqueue(enc.encode('{')); }, cancel() { cancelled = true; } });
  const ac = new AbortController();
  const keep = setInterval(() => {}, 1000);
  try {
    const p = apiFetch('https://fixture.invalid', { timeoutMs: 40, signal: external ? ac.signal : undefined,
      fetchImpl: async () => new Response(body) });
    if (external) setTimeout(() => ac.abort(new Error('custom reason')), 10);
    const result = await Promise.race([p.then(() => 'resolved', e => e), wait(300).then(() => 'HUNG')]);
    assert.notEqual(result, 'HUNG');
    assert.equal(result.name, external ? 'AbortError' : 'ApiError');
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  } finally { clearInterval(keep); }
});

test('bounded reader releases lock and reports locked body', async () => {
  const good = new Response('hello');
  assert.equal((await readBodyLimited(good)).text, 'hello');
  assert.equal(good.body.locked, false);
  const locked = new Response('hello');
  const reader = locked.body.getReader();
  assert.ok((await readBodyLimited(locked)).readError);
  reader.releaseLock();
});

test('relay cancellation cancels locked error reader', async () => {
  let cancelled = false;
  const ac = new AbortController();
  const f = _internal.createFetch(() => ({ key }), { sessionRetry: 0,
    fetchImpl: async () => new Response(new ReadableStream({
      start(c) { c.enqueue(enc.encode('{')); setTimeout(() => ac.abort(), 15); },
      cancel() { cancelled = true; }
    }), { status: 500 }) });
  const r = await Promise.race([f('https://fixture.invalid/v1/chat/completions', {
    method: 'POST', body: '{}', signal: ac.signal }), wait(500).then(() => null)]);
  assert.ok(r);
  assert.equal(cancelled, true);
});

test('throwing or rejecting timing sink preserves response text', async () => {
  for (const sink of [() => { throw Error('sink'); }, () => Promise.reject(Error('sink'))]) {
    const timing = createTiming({ enabled: true, sink });
    assert.doesNotThrow(() => timing.finish('/', 200));
    assert.equal(await new Response(tapStream(new Response('hello').body, timing)).text(), 'hello');
  }
});

test('usage cancellation never poisons subsequent negative cache', async () => {
  resetUsageCache(); let calls = 0;
  const usage = createUsage(() => ({ key }), { fetchImpl: async (_, init) => {
    calls++; await wait(30);
    if (init.signal.aborted) throw Object.assign(Error('aborted'), { name: 'AbortError' });
    return new Response('{}', { headers: { 'x-quota-limit': '100' } });
  } });
  const ac = new AbortController();
  const p = usage({ signal: ac.signal }); setTimeout(() => ac.abort(), 5);
  assert.equal((await p).signIn, 'kept');
  assert.equal((await usage()).windows[0].limit, 100);
  assert.equal(calls, 2);
  resetUsageCache();
});

test('model merged nested fields never alias live or previous tables', () => {
  const id = 'deepseek-v4.1-flash-free';
  const live = parseModelList({ data: [{ id }] });
  const m = mergeModelTables(staticModelTable(), live);
  m[id].capabilities.input.text = false; m[id].modalities.input.push('audio'); m[id].cost.input = 99;
  assert.equal(live[id].capabilities.input.text, true);
  assert.deepEqual(live[id].modalities.input, ['text', 'image']);
  assert.equal(live[id].cost.input, 0);
  const previous = { [id]: { cost: { input: 1 } } };
  mergeModelTables(staticModelTable(), live, previous)[id].cost.input = 5;
  assert.equal(previous[id].cost.input, 1);
});

test('legacy model map rejects prototype keys', () => {
  const m = mergeModelTables({}, {}, JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1}}'));
  assert.equal(m.polluted, undefined);
  assert.equal(Object.getPrototypeOf(m), Object.prototype);
  assert.deepEqual(Object.keys(m), []);
});

test('model numeric values reject invalid shapes, keep valid numeric strings', () => {
  for (const v of [-5, true, [7], {}, '', Infinity, NaN]) {
    const m = modelEntry('x', { context_length: v, max_output_tokens: v, cost: { input: v } });
    assert.equal(m.limit.context, MODEL_CONTEXT);
    assert.equal(m.limit.output, MODEL_OUTPUT);
    assert.equal(m.cost.input, 0);
  }
  assert.deepEqual(modelEntry('x', { context_length: '32000', max_output_tokens: '123' }).limit,
    { context: 32000, output: 123 });
});

test('usage freshness uses injected clock', async () => {
  resetUsageCache(); let t = Date.now(), calls = 0;
  const usage = createUsage(() => ({ key }), { ttlMs: 1000, now: () => t,
    fetchImpl: async () => { calls++; return new Response('{}', { headers: { 'x-quota-limit': '100' } }); } });
  await usage(); t += 60000; await usage(); assert.equal(calls, 2);
  resetUsageCache();
});
