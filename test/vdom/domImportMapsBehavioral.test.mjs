import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleCombined() {
	const entry = `
		export { routedImportMap } from './src/inject/dom/importMaps.ts';
		export { IMPORT_MAP_ROUTE } from './src/sri.ts';
		export { default as StompURL } from './src/StompURL.ts';
	`;
	const result = await esbuild.build({
		stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeClient(
	StompURL,
	{ bridgeCalls = [], throwBridge = false, hasBridge = true } = {},
) {
	const codec = {
		encode: (s) => encodeURIComponent(s),
		decode: (s) => decodeURIComponent(s),
	};
	const baseURL = new StompURL(
		'https://app.test/app/page.html',
		codec,
		'/stomp/k1/',
	);
	return {
		baseHref: 'https://app.test/app/page.html',
		baseURL,
		directory: '/stomp/k1/',
		config: {},
		syncBridge: hasBridge
			? {
					jsonAPI(url, payload) {
						if (throwBridge) throw new Error('bridge down');
						bridgeCalls.push({ url, payload });
					},
				}
			: null,
	};
}

test('routedImportMap sends resolved integrity entries and rewrites module targets', async () => {
	const { routedImportMap, IMPORT_MAP_ROUTE, StompURL } =
		await bundleCombined();
	const bridgeCalls = [];
	const client = makeClient(StompURL, { bridgeCalls });

	const mapText = JSON.stringify({
		imports: {
			pkg: './pkg.js',
		},
		integrity: {
			'./pkg.js#frag': 'sha384-abc',
			'https://cdn.test/lib.js': 'sha256-def',
			'./skip-non-string.js': 123,
			'http://[': 'sha256-bad',
		},
	});

	const out = routedImportMap(client, mapText);
	assert.equal(bridgeCalls.length, 1);
	assert.equal(bridgeCalls[0].url, `/stomp/k1/${IMPORT_MAP_ROUTE}`);
	assert.deepEqual(bridgeCalls[0].payload, [
		['https://app.test/app/pkg.js', 'sha384-abc'],
		['https://cdn.test/lib.js', 'sha256-def'],
	]);

	const parsed = JSON.parse(out);
	assert.ok(parsed.imports.pkg.startsWith('/stomp/k1/'));
});

test('routedImportMap skips malformed/empty integrity and survives bridge errors', async () => {
	const { routedImportMap, StompURL } = await bundleCombined();

	// No integrity key -> bridge untouched.
	{
		const bridgeCalls = [];
		const out = routedImportMap(
			makeClient(StompURL, { bridgeCalls }),
			JSON.stringify({ imports: { a: './a.js' } }),
		);
		assert.equal(bridgeCalls.length, 0);
		assert.ok(JSON.parse(out).imports.a.startsWith('/stomp/k1/'));
	}

	// Non-object / array integrity -> bridge untouched.
	{
		const bridgeCalls = [];
		routedImportMap(
			makeClient(StompURL, { bridgeCalls }),
			JSON.stringify({ integrity: ['bad'] }),
		);
		assert.equal(bridgeCalls.length, 0);
	}

	// Throwing bridge still returns rewritten map.
	{
		const out = routedImportMap(
			makeClient(StompURL, { throwBridge: true }),
			JSON.stringify({
				imports: { a: './a.js' },
				integrity: { './a.js': 'sha256-xyz' },
			}),
		);
		assert.ok(JSON.parse(out).imports.a.startsWith('/stomp/k1/'));
	}
});
