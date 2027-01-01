import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					navigationRefusal,
					precommitRedirect,
				} from './src/inject/dom/navigationRefusal.ts';
				export { routedImportMap } from './src/inject/dom/importMaps.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'nav-importmap-stubs',
				setup(build) {
					build.onResolve({ filter: /nativeErrors$/ }, () => ({
						path: 'nativeErrors',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /importMap$/ }, () => ({
						path: 'importMap',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /sri$/ }, () => ({
						path: 'sri',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'nativeErrors') {
							return {
								loader: 'js',
								contents: `export const withStack = (err) => err;`,
							};
						}
						if (args.path === 'importMap') {
							return {
								loader: 'js',
								contents: `export const rewriteImportMap = (text, base, cfg) => ({ text, base, cfg });`,
							};
						}
						if (args.path === 'sri') {
							return {
								loader: 'js',
								contents: `export const IMPORT_MAP_ROUTE = 'import-map';`,
							};
						}
						return null;
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('navigationRefusal and precommitRedirect handle opaque origins, coercion, rewritable and refused URLs', async () => {
	const { navigationRefusal, precommitRedirect } = await loadModules();
	const client = {
		opaqueRequests: false,
		url: { url: new URL('https://app.example/page') },
		baseHref: 'https://app.example/dir/',
		global: { DOMException },
	};

	const interceptErr = navigationRefusal(
		client,
		false,
		'https://other.example/x',
	);
	assert.equal(interceptErr.name, 'SecurityError');
	assert.match(interceptErr.message, /intercept/);
	assert.match(interceptErr.message, /origin 'https:\/\/app\.example'/);

	const opaqueClient = { ...client, opaqueRequests: true };
	const redirectErr = navigationRefusal(
		opaqueClient,
		true,
		'https://other.example/y',
	);
	assert.equal(redirectErr.name, 'SecurityError');
	assert.match(redirectErr.message, /redirect/);
	assert.match(redirectErr.message, /origin 'null'/);

	// 0 args forwards directly to target.
	let seenArgs = null;
	const target = function (...a) {
		seenArgs = a;
		return 'ok';
	};
	assert.equal(
		precommitRedirect(
			client,
			[target, null, []],
			() => true,
			(u) => `routed:${u.href}`,
		),
		'ok',
	);
	assert.deepEqual(seenArgs, []);

	// Rewritable relative URL resolves against baseHref and preserves extra args.
	precommitRedirect(
		client,
		[target, null, [{ toString: () => 'next' }, { history: 'replace' }]],
		(u) => u.origin === 'https://app.example',
		(u) => `routed:${u.href}`,
	);
	assert.deepEqual(seenArgs, [
		'routed:https://app.example/dir/next',
		{ history: 'replace' },
	]);

	// Non-rewritable URL probes state with 'http://['; non-SyntaxError is rethrown.
	assert.throws(
		() =>
			precommitRedirect(
				client,
				[
					() => {
						throw new DOMException('gone', 'InvalidStateError');
					},
					null,
					['https://evil.example/'],
				],
				() => false,
				(u) => u.href,
			),
		(err) => err.name === 'InvalidStateError',
	);

	// SyntaxError from probe falls through to navigationRefusal SecurityError.
	assert.throws(
		() =>
			precommitRedirect(
				client,
				[
					(u) => {
						assert.equal(u, 'http://[');
						throw new DOMException('bad url', 'SyntaxError');
					},
					null,
					['https://evil.example/'],
				],
				() => false,
				(u) => u.href,
			),
		(err) => err.name === 'SecurityError',
	);
});

test('routedImportMap sends resolved fragment-stripped integrity entries and tolerates bad maps', async () => {
	const { routedImportMap } = await loadModules();
	const sent = [];
	const client = {
		directory: '/stomp/id/',
		baseHref: 'https://app.example/sub/',
		baseURL: 'https://app.example/sub/',
		config: { c: 1 },
		syncBridge: {
			jsonAPI(url, entries) {
				sent.push({ url, entries });
			},
		},
	};

	// Map without integrity or unicode escapes skips the bridge.
	routedImportMap(client, '{"imports":{"a":"./a.js"}}');
	assert.equal(sent.length, 0);

	// Malformed JSON and non-object/empty integrity are ignored.
	routedImportMap(client, '{integrity');
	routedImportMap(client, '{"integrity":[]}');
	routedImportMap(client, '{"integrity":{}}');
	assert.equal(sent.length, 0);

	// Valid integrity strips fragments, skips non-string values, and forwards entries.
	const out = routedImportMap(
		client,
		JSON.stringify({
			imports: { m: './m.js' },
			integrity: {
				'./m.js#frag': 'sha384-abc',
				'http://[': 'sha384-bad',
				'./n.js': 123,
			},
		}),
	);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].url, '/stomp/id/import-map');
	assert.deepEqual(sent[0].entries, [
		['https://app.example/sub/m.js', 'sha384-abc'],
	]);
	assert.equal(out.base, 'https://app.example/sub/');

	// Throwing syncBridge does not prevent returning the rewritten import map.
	const throwingClient = {
		...client,
		syncBridge: {
			jsonAPI() {
				throw new Error('bridge down');
			},
		},
	};
	const fallbackOut = routedImportMap(
		throwingClient,
		JSON.stringify({ integrity: { './x.js': 'sha256-xyz' } }),
	);
	assert.equal(fallbackOut.cfg, client.config);
});
