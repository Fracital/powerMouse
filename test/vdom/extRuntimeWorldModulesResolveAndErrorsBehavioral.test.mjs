import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModuleLoader() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ModuleLoader } from './src/extensions/runtime/world/modules.ts';
				export { CONTENT_SCRIPT_ROUTE } from './src/extensions/types.ts';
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
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('ModuleLoader resolve, meta, cross-extension rejection, HTTP failure, and namespace caching', async () => {
	const { CONTENT_SCRIPT_ROUTE, ModuleLoader, useNatives } =
		await loadModuleLoader();
	const id = 'a'.repeat(32);
	const otherId = 'b'.repeat(32);
	const fetched = [];
	const responses = new Map([
		[
			`chan/${CONTENT_SCRIPT_ROUTE}/${id}/3/m/mod.js`,
			{
				ok: true,
				text: async () =>
					JSON.stringify({ i: [], b: [], r: [], marker: 'mod' }),
			},
		],
		[
			`chan/${CONTENT_SCRIPT_ROUTE}/${id}/3/m/missing.js`,
			{ ok: false, text: async () => '' },
		],
	]);

	useNatives({
		URL,
		Promise,
		TypeError,
		async fetch(url) {
			fetched.push(url);
			return responses.get(url) ?? { ok: false, text: async () => '' };
		},
	});

	const loader = new ModuleLoader(
		id,
		3,
		'chan/',
		() => [],
		(text) => {
			const parsed = JSON.parse(text);
			return {
				i: parsed.i,
				b: parsed.b,
				r: parsed.r,
				f: () =>
					async function* () {
						yield { value: () => parsed.marker };
					},
			};
		},
	);

	// resolve normalizes emulated extension URLs to chrome-extension://.
	assert.equal(
		loader.resolve('./sub.js', `https://${id}.invalid/dir/entry.js`),
		`chrome-extension://${id}/dir/sub.js`,
	);

	// meta returns a null-prototype object with url and resolve().
	const meta = loader.meta(`chrome-extension://${id}/dir/entry.js`);
	assert.equal(Object.getPrototypeOf(meta), null);
	assert.equal(meta.url, `chrome-extension://${id}/dir/entry.js`);
	assert.equal(meta.resolve('./x.js'), `chrome-extension://${id}/dir/x.js`);

	// Importing from another extension's origin never fetches and rejects with TypeError.
	await assert.rejects(
		loader.import(
			`chrome-extension://${otherId}/x.js`,
			`chrome-extension://${id}/`,
		),
		new RegExp(
			`Failed to fetch dynamically imported module: chrome-extension://${otherId}/x\\.js`,
		),
	);
	assert.equal(fetched.length, 0);

	// Non-ok fetch rejects with TypeError.
	await assert.rejects(
		loader.import('./missing.js', `chrome-extension://${id}/`),
		/Failed to fetch dynamically imported module: .*\/missing\.js/,
	);

	// Repeated imports return cached module namespace and fetch route once.
	const fetchesBefore = fetched.length;
	const ns1 = await loader.import('./mod.js', `chrome-extension://${id}/`);
	const ns2 = await loader.import('./mod.js', `chrome-extension://${id}/`);
	assert.equal(ns1, ns2);
	assert.equal(Object.getPrototypeOf(ns1), null);
	assert.equal(ns1[Symbol.toStringTag], 'Module');
	assert.equal(fetched.length - fetchesBefore, 1);
});
