import assert from 'node:assert/strict';
import test from 'node:test';
import { ownIteration } from '../../scripts/ownIteration.mjs';

test('ownIteration rewrites for-of, spreads, calls, constructors, and tuple patterns', () => {
	const src = `
		function run(map, value, xs) {
			for (const name of ['src', 'href']) {
				void name;
			}
			for (const [k, v] of map) {
				void k;
				void v;
			}
			const copy = [...value];
			const arr = Array.from(xs);
			const obj = Object.fromEntries(xs);
			const all = Promise.all(xs);
			const m = new Map(xs);
			const s = new Set(xs);
			return [copy, arr, obj, all, m, s];
		}
		function pick([a, , b]) {
			return [a, b];
		}
	`;
	const out = ownIteration(src, 'sample.ts');
	assert.ok(out !== null);
	assert.ok(out.includes("/* @__PURE__ */ ownItems('src', 'href')"));
	assert.ok(out.includes('/* @__PURE__ */ ownIterable(map, 2)'));
	assert.ok(out.includes('/* @__PURE__ */ ownIterable(value, 1)'));
	assert.ok(out.includes('Array.from(/* @__PURE__ */ ownIterable(xs))'));
	assert.ok(
		out.includes('Object.fromEntries(/* @__PURE__ */ ownIterable(xs))'),
	);
	assert.ok(out.includes('Promise.all(/* @__PURE__ */ ownIterable(xs))'));
	assert.ok(out.includes('new Map(/* @__PURE__ */ ownIterable(xs))'));
	assert.ok(out.includes('new Set(/* @__PURE__ */ ownIterable(xs))'));
	assert.ok(out.includes('function pick({0: a, 2: b})'));
});

test('ownIteration respects as-written comment, topLevel flag, and returns null when unchanged', () => {
	assert.equal(ownIteration('const x = 1 + 2;', 'plain.ts'), null);

	const asWritten = `
		// own-iteration: as written
		const untouched = [...items];
	`;
	assert.equal(ownIteration(asWritten, 'probe.ts'), null);

	const topSrc = `
		const top = new Set(seed);
		function later(xs) {
			return new Set(xs);
		}
	`;
	const out = ownIteration(topSrc, 'mod.ts', { topLevel: false });
	assert.ok(out.includes('const top = new Set(seed);'));
	assert.ok(out.includes('return new Set(/* @__PURE__ */ ownIterable(xs));'));
});

test('ownIteration rejects rest elements in array patterns and value-used array destructuring', () => {
	assert.throws(
		() =>
			ownIteration(
				'function f([a, ...rest]) { return a + rest.length; }',
				'bad.ts',
			),
		/rest element in an array pattern/,
	);
	assert.throws(
		() =>
			ownIteration(
				'function f(src) { let a; const x = ([a] = src); return x; }',
				'bad.ts',
			),
		/value of an array destructuring is used/,
	);
});
