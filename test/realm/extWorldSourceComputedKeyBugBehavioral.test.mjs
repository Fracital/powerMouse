import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadWorldSource() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/server/extensions/worldSource.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const { worldModule } = loadWorldSource();

function exportedNames(src) {
	const out = worldModule(src, 'https://test.invalid/m.js');
	const m = /\$world\$export\(\{([^}]*)\}\)/.exec(out);
	if (!m) return [];
	return Array.from(m[1].matchAll(/"([^"]+)":/g), (x) => x[1]);
}

test('worldModule skips computed property keys in object destructuring while keeping bound names', () => {
	assert.deepEqual(
		exportedNames('const k = "foo"; export const { [k]: val } = { foo: 1 };'),
		['val'],
	);
	assert.deepEqual(exportedNames('export const { [a + b]: val } = obj;'), [
		'val',
	]);
	assert.deepEqual(
		exportedNames(
			'export const { first, [k]: second = fallback, arr: [x, y] } = obj;',
		),
		['first', 'second', 'x', 'y'],
	);
	assert.deepEqual(
		exportedNames(
			'export const { [outer]: { [inner]: leaf, pair: [p, q] } } = obj;',
		),
		['leaf', 'p', 'q'],
	);
});
