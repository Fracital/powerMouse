import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w453-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

test('transformWorkerEsmToAsyncBody handles fast paths, nestedOnly, and skips non-code', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const fn = mod.transformWorkerEsmToAsyncBody;
		assert.equal(fn(''), '');
		assert.equal(fn('const x = 1;'), 'const x = 1;');
		assert.equal(fn('export const a = 1;', true), 'export const a = 1;');

		const nested = fn(
			[
				'const url = import.meta.url;',
				'const lazy = import("./lazy.js");',
				'export const untouched = 1;',
			].join('\n'),
			true,
		);
		assert.ok(nested.includes('__importMeta.url'));
		assert.ok(nested.includes('__import("./lazy.js")'));
		assert.ok(nested.includes('export const untouched = 1;'));

		const skipped = fn(
			[
				'const s = "import x from \'a\'; export const z = 1;";',
				'// import y from "b";',
				'/* export default 2; */',
				'const re = /export default/;',
				'const m = obj.import("./m.js");',
				'const n = obj.export;',
			].join('\n'),
		);
		assert.ok(skipped.includes('"import x from \'a\'; export const z = 1;"'));
		assert.ok(skipped.includes('// import y from "b";'));
		assert.ok(skipped.includes('/* export default 2; */'));
		assert.ok(skipped.includes('/export default/'));
		assert.ok(skipped.includes('obj.import("./m.js")'));
		assert.ok(skipped.includes('obj.export'));
	} finally {
		await cleanup();
	}
});

test('transformWorkerEsmToAsyncBody emits executable async body for imports and exports', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const source = [
			"import './side.js';",
			"import def, { foo as bar } from './dep.js';",
			"import * as depNs from './ns.js';",
			"export * from './reexp.js';",
			"export * as nsOut from './ns.js';",
			"export { picked as renamed } from './reexp.js';",
			'export const { a, b } = { a: 1, b: 2 };',
			'export function greet(name) { return def + ":" + bar + ":" + name; }',
			'export default class Box { url() { return import.meta.url; } }',
			'const local = depNs.val;',
			'export { local as val };',
		].join('\n');

		const body = mod.transformWorkerEsmToAsyncBody(source);
		const sideEffects = [];
		const modules = {
			'./side.js': {},
			'./dep.js': { default: 'D', foo: 'F' },
			'./ns.js': { val: 42 },
			'./reexp.js': { default: 'skip', extra: 'E', picked: 'P' },
		};
		const exports = {};
		const runner = new AsyncFunction(
			'__import',
			'__importMeta',
			'exports',
			body,
		);
		await runner(
			async (spec) => {
				sideEffects.push(spec);
				return modules[spec];
			},
			{ url: 'https://example.test/worker.js' },
			exports,
		);

		assert.deepEqual(sideEffects, [
			'./side.js',
			'./dep.js',
			'./ns.js',
			'./reexp.js',
			'./ns.js',
			'./reexp.js',
		]);
		assert.equal(exports.extra, 'E');
		assert.equal('default' in exports && exports.default === 'skip', false);
		assert.deepEqual(exports.nsOut, { val: 42 });
		assert.equal(exports.renamed, 'P');
		assert.equal(exports.a, 1);
		assert.equal(exports.b, 2);
		assert.equal(exports.val, 42);
		assert.equal(exports.greet('ok'), 'D:F:ok');
		assert.equal(new exports.default().url(), 'https://example.test/worker.js');
	} finally {
		await cleanup();
	}
});
