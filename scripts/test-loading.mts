import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const source = await readFile(new URL('../src/discussion.js', import.meta.url), 'utf8');
const start = source.indexOf('  function withTimeout(');
const end = source.indexOf('  const trackerConf', start);
let resolvePeek: ((result: { miss: boolean }) => void) | undefined;
let requests = 0;
let current = true;
let skeletons = 0;
let renders = 0;
const context = { setTimeout, clearTimeout, console, browser: { runtime: {
  sendMessage: () => { requests++; return new Promise<{ miss: boolean }>(resolve => { resolvePeek = resolve; }); },
} } };
vm.runInNewContext(await readFile(new URL('../src/state-machines.js', import.meta.url), 'utf8'), context);
const swr: (message: { type: string }, apply: () => void, onMiss: () => void, isCurrent: () => boolean) => Promise<void> = vm.runInNewContext(source.slice(start, end) + '\nswr', context);
const pending = swr({ type: 'test' }, () => { renders++; }, () => { skeletons++; }, () => current);
current = false;
assert.ok(resolvePeek);
resolvePeek({ miss: true });
await pending;
assert.equal(skeletons, 0, 'stale cache miss must not restore a loading skeleton');
assert.equal(renders, 0);
assert.equal(requests, 1, 'stale lookup must not start another request');
assert.ok(!source.includes("'auto-matched'"), 'auto-matched badge must be absent');

const bg = await readFile(new URL('../src/background.js', import.meta.url), 'utf8');
const cacheStart = bg.indexOf('const memo = new Map();');
const cacheEnd = bg.indexOf('\nconst MIN =', cacheStart);
let finishFetch: ((result: string) => void) | undefined;
let fetches = 0;
const cacheContext = { Date, Promise, Map, cacheSet: () => {}, cacheGet: async () => null };
const cached: (key: string, ttl: number, fresh: boolean, fetch: () => Promise<string>) => Promise<string> = vm.runInNewContext(bg.slice(cacheStart, cacheEnd) + '\ncached', cacheContext);
const fetch = () => { fetches++; return new Promise<string>(resolve => { finishFetch = resolve; }); };
const first = cached('ml|series', 60000, true, fetch);
const second = cached('ml|series', 60000, true, fetch);
await Promise.resolve();
assert.equal(fetches, 1, 'concurrent fresh views should share an in-flight lookup');
assert.ok(finishFetch);
finishFetch('result');
assert.deepEqual(await Promise.all([first, second]), ['result', 'result']);
console.log('Tracker/discussion race regression checks passed.');
