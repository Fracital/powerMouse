import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWindowArrays() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/windowArrays.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-reflection',
				setup(build) {
					build.onResolve({ filter: /^\.\/modules\/Reflection$/ }, () => ({
						path: 'stub:reflection',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export const SPREADABLE = Symbol('spreadable');
							export const READERS = { map: 2, sort: 0 };
							export function readerOf(fn) { return fn.name; }
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('windowArrays routes indexed reads, childrenOf, sort, map callback window arg, and caches proxies/routers', async () => {
	const { windowArrays } = await loadWindowArrays();
	const gets = [];
	const win = { 0: 'c', 1: 'a', 2: 'b', length: 3, tag: 'win' };

	const api = windowArrays({
		get: (value, key, container) => {
			gets.push([value, key, container]);
			return `proxied:${value}`;
		},
		isWindow: (v) => v === win,
		proxyModule: {
			wrapFunction: (fn, hook) =>
				function (...args) {
					return hook(fn, this, args);
				},
		},
	});

	// viewOf caches Proxy per window, routes numeric indices, exposes length/other props.
	const v1 = api.viewOf(win);
	const v2 = api.viewOf(win);
	assert.equal(v1, v2);
	assert.equal(v1[0], 'proxied:c');
	assert.equal(v1.length, 3);
	assert.equal(v1.tag, 'win');
	assert.equal(0 in v1, true);
	assert.equal('tag' in v1, true);

	// childrenOf reads all indices through get().
	assert.deepEqual(api.childrenOf(win), [
		'proxied:c',
		'proxied:a',
		'proxied:b',
	]);

	// routerOf caches wrapper per native function and handles map callback array arg.
	const mapFn = Array.prototype.map;
	const r1 = api.routerOf(mapFn);
	const r2 = api.routerOf(mapFn);
	assert.equal(r1, r2);

	const seenThirdArgs = [];
	const mapped = r1.call(win, (item, _idx, arr) => {
		seenThirdArgs.push(arr);
		return item.toUpperCase();
	});
	assert.deepEqual(mapped, ['PROXIED:C', 'PROXIED:A', 'PROXIED:B']);
	assert.deepEqual(seenThirdArgs, [win, win, win]);

	// Non-window receiver delegates straight to native.
	assert.deepEqual(
		r1.call([1, 2], (x) => x * 10),
		[10, 20],
	);

	// sort passes comparator values through get().
	let sortResult = null;
	const fakeSort = function (compare) {
		sortResult = [compare('x', 'y'), compare('z', 'a')];
		return this;
	};
	api.route(fakeSort, 'sort', win, []);
	assert.deepEqual(sortResult, [-1, 1]);

	const customSeen = [];
	api.route(fakeSort, 'sort', win, [
		(a, b) => {
			customSeen.push([a, b]);
			return 0;
		},
	]);
	assert.deepEqual(customSeen, [
		['proxied:x', 'proxied:y'],
		['proxied:z', 'proxied:a'],
	]);
});
