import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCacheCalls() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/inject/cacheCalls.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('cacheCalls.addAll handles empty iterable, Set ordering, and non-ok responses', async () => {
	const { cacheCalls } = await loadCacheCalls();
	const fetched = [];
	const puts = [];
	const ctx = cacheCalls({
		global: {
			fetch: async (req) => {
				fetched.push(req.url);
				if (req.url.endsWith('/bad')) {
					return new Response('nope', { status: 500 });
				}
				return new Response(`body:${req.url}`, { status: 200 });
			},
		},
		asRequest: (input) =>
			input instanceof Request ? input : new Request(String(input)),
		put(req, res) {
			puts.push({ cache: this, url: req.url, res });
		},
		keys: async () => [],
		open: async () => {
			throw new Error('unused');
		},
		has: async () => false,
		client: { nativeKey: 'k1' },
		scoped: (name, key) => `${name}@${key}`,
	});

	const cache = { id: 'c' };

	await ctx.addAll(cache, []);
	assert.equal(fetched.length, 0);
	assert.equal(puts.length, 0);

	await ctx.addAll(
		cache,
		new Set(['https://a.test/one', 'https://a.test/two']),
	);
	assert.deepEqual(fetched, ['https://a.test/one', 'https://a.test/two']);
	assert.equal(puts.length, 2);
	assert.equal(puts[0].cache, cache);
	assert.equal(puts[0].url, 'https://a.test/one');
	assert.equal(await puts[0].res.text(), 'body:https://a.test/one');
	assert.equal(puts[1].url, 'https://a.test/two');

	puts.length = 0;
	await assert.rejects(
		() => ctx.addAll(cache, ['https://a.test/ok', 'https://a.test/bad']),
		(err) =>
			err instanceof TypeError &&
			err.message === "Failed to execute 'addAll' on 'Cache': Request failed",
	);
	assert.equal(puts.length, 1);
	assert.equal(puts[0].url, 'https://a.test/ok');
});

test('cacheCalls.match respects named cache shortcut, creation order, and undefined request', async () => {
	const { cacheCalls } = await loadCacheCalls();
	const opened = [];
	let keysCalls = 0;
	let asRequestCalls = 0;

	const store = new Map([
		['other@otherKey', new Map([['https://a.test/x', 'wrong-site']])],
		['first@k1', new Map([['https://a.test/x', 'from-first']])],
		['second@k1', new Map([['https://a.test/x', 'from-second']])],
		['named@k1', new Map([['https://a.test/y', 'from-named']])],
	]);

	const ctx = cacheCalls({
		global: { fetch: async () => new Response('') },
		asRequest: (input) => {
			asRequestCalls++;
			return input instanceof Request ? input : new Request(String(input));
		},
		put: async () => {},
		keys: async () => {
			keysCalls++;
			return [...store.keys()];
		},
		has: async (name) => store.has(name),
		open: async (name) => {
			opened.push(name);
			const entries = store.get(name);
			return {
				async match(req) {
					return req ? entries?.get(req.url) : undefined;
				},
			};
		},
		client: { nativeKey: 'k1' },
		scoped: (name, key) => `${name}@${key}`,
	});

	// Named cache hit never calls keys().
	const namedHit = await ctx.match({}, [
		'https://a.test/y',
		{ cacheName: 'named' },
	]);
	assert.equal(namedHit, 'from-named');
	assert.equal(keysCalls, 0);
	assert.deepEqual(opened, ['named@k1']);

	// Named cache miss returns undefined without calling keys().
	opened.length = 0;
	const namedMiss = await ctx.match({}, [
		'https://a.test/missing',
		{ cacheName: 'named' },
	]);
	assert.equal(namedMiss, undefined);
	assert.equal(keysCalls, 0);
	assert.deepEqual(opened, ['named@k1']);

	// Unscoped match skips foreign site and stops at first matching scoped cache.
	opened.length = 0;
	const orderedHit = await ctx.match({}, ['https://a.test/x']);
	assert.equal(orderedHit, 'from-first');
	assert.equal(keysCalls, 1);
	assert.deepEqual(opened, ['first@k1']);

	// Undefined request skips asRequest().
	const beforeAsRequest = asRequestCalls;
	assert.equal(await ctx.match({}, []), undefined);
	assert.equal(await ctx.match({}, [undefined]), undefined);
	assert.equal(asRequestCalls, beforeAsRequest);
});
