import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadWindowArrays() {
	const stubPlugin = {
		name: 'reflection-stub',
		setup(build) {
			build.onResolve({ filter: /^\.\/modules\/Reflection$/ }, () => ({
				path: 'reflection-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
				contents: `
					export const SPREADABLE = Symbol.isConcatSpreadable;
					export const READERS = { forEach: 2, map: 2, slice: 0, sort: 0 };
					export function readerOf(fn) {
						return fn === Array.prototype.forEach
							? 'forEach'
							: fn === Array.prototype.map
								? 'map'
								: fn === Array.prototype.slice
									? 'slice'
									: fn === Array.prototype.sort
										? 'sort'
										: null;
					}
				`,
				loader: 'js',
			}));
		},
	};
	const entry = path.join(ROOT, 'src/inject/windowArrays.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins: [stubPlugin],
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/windowArrays.ts wraps window views, childrenOf, sort, callbacks, and routerOf', async () => {
	const { windowArrays } = await loadWindowArrays();

	const getCalls = [];
	const fakeWindow = {
		0: 'c0',
		1: 'c1',
		length: 2,
		extra: 'ok',
	};
	const wa = windowArrays({
		get: (value, key, container) => {
			getCalls.push([value, key, container === fakeWindow]);
			return `wrapped:${String(value)}`;
		},
		isWindow: (value) => value === fakeWindow,
		proxyModule: {
			wrapFunction: (fn, handler) =>
				function (...args) {
					return handler(fn, this, args);
				},
		},
	});

	// viewOf memoizes per window, maps indices through get(), exposes SPREADABLE
	const v1 = wa.viewOf(fakeWindow);
	const v2 = wa.viewOf(fakeWindow);
	assert.equal(v1, v2);
	assert.equal(v1[Symbol.isConcatSpreadable], true);
	assert.equal(v1.length, 2);
	assert.equal(v1.extra, 'ok');
	assert.equal('extra' in v1, true);
	assert.equal('missing' in v1, false);
	assert.equal(v1[0], 'wrapped:c0');
	assert.equal(v1[1], 'wrapped:c1');
	assert.deepEqual(getCalls, [
		['c0', 0, true],
		['c1', 1, true],
	]);

	// childrenOf reads 0..length-1 via get()
	assert.deepEqual(wa.childrenOf(fakeWindow), ['wrapped:c0', 'wrapped:c1']);

	// route('map') passes wrapped items and replaces the 3rd callback arg (array) with fakeWindow
	const seenArrays = [];
	const mapped = wa.route(Array.prototype.map, 'map', fakeWindow, [
		(item, idx, arr) => {
			seenArrays.push(arr);
			return `${idx}:${item}`;
		},
	]);
	assert.deepEqual(mapped, ['0:wrapped:c0', '1:wrapped:c1']);
	assert.deepEqual(seenArrays, [fakeWindow, fakeWindow]);

	// route('sort') passes wrapped values to custom comparator
	const comparisons = [];
	const sortTarget = { 0: 'b', 1: 'a', length: 2 };
	wa.route(
		function (cmp) {
			comparisons.push(cmp(this[0], this[1]));
			return this;
		},
		'sort',
		sortTarget,
		[
			(a, b) => {
				assert.match(a, /^wrapped:/);
				assert.match(b, /^wrapped:/);
				return a < b ? -1 : a > b ? 1 : 0;
			},
		],
	);
	assert.deepEqual(comparisons, [1]);

	// routerOf memoizes per native fn and routes only for windows
	const r1 = wa.routerOf(Array.prototype.slice);
	const r2 = wa.routerOf(Array.prototype.slice);
	assert.equal(r1, r2);
	assert.deepEqual(Reflect.apply(r1, fakeWindow, []), [
		'wrapped:c0',
		'wrapped:c1',
	]);
	assert.deepEqual(Reflect.apply(r1, [10, 20, 30], [1]), [20, 30]);
});
