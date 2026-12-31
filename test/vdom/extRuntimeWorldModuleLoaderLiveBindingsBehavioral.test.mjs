import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ModuleLoader } from './src/extensions/runtime/world/modules.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('ModuleLoader preserves live bindings, namespace imports/re-exports, export * default skip, and single evaluation', async () => {
	const { ModuleLoader, useNatives } = await loadModules();
	const extId = 'e'.repeat(32);
	const base = `chrome-extension://${extId}/`;
	let depEvalCount = 0;

	const modules = {
		[`/stomp/c1/extcs/${extId}/1/m/dep.js`]: {
			i: [],
			b: [],
			r: [],
			f: (_meta, exports) =>
				async function* () {
					let count = 1;
					exports({
						count: () => count,
						inc: () => () => {
							count++;
						},
						default: () => 'dep-default',
					});
					yield;
					depEvalCount++;
				},
		},
		[`/stomp/c1/extcs/${extId}/1/m/barrel.js`]: {
			i: ['./dep.js'],
			b: [[0, '*', 'depNs']],
			r: [
				[0, '*', 'ns'],
				[0, '*', null],
			],
			f: (_meta, exports, scope) =>
				async function* () {
					exports({
						readViaNs: () => () => scope.depNs.count,
						default: () => 'barrel-default',
					});
					yield;
				},
		},
	};

	useNatives({
		URL,
		Promise,
		TypeError,
		fetch: async (route) => {
			const hit = modules[route];
			if (!hit) return { ok: false, text: async () => '' };
			return { ok: true, text: async () => route };
		},
	});

	const loader = new ModuleLoader(
		extId,
		1,
		'/stomp/c1/',
		() => [],
		(route) => modules[route],
	);

	const ns1 = await loader.import('./barrel.js', base);
	const ns2 = await loader.import('./barrel.js', base);
	assert.equal(ns1, ns2);
	assert.equal(Object.getPrototypeOf(ns1), null);
	assert.equal(ns1[Symbol.toStringTag], 'Module');

	// export * skips dep's default so barrel's default wins.
	assert.equal(ns1.default, 'barrel-default');
	// Namespace re-export exposes dep's default.
	assert.equal(ns1.ns.default, 'dep-default');

	// Live binding update propagates through both export * and namespace import.
	assert.equal(ns1.count, 1);
	assert.equal(ns1.readViaNs(), 1);
	ns1.inc();
	assert.equal(ns1.count, 2);
	assert.equal(ns1.readViaNs(), 2);

	// Body evaluated once.
	assert.equal(depEvalCount, 1);
});
