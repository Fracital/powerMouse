import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadScannerWithCapturedRoute() {
	let captured = null;
	let routeBinaryCalls = 0;
	let routeCssCalls = 0;
	globalThis.__captureScannerRoute = (fn) => {
		captured = fn;
	};
	globalThis.__onRouteBinary = () => {
		routeBinaryCalls++;
	};
	globalThis.__onRouteCss = () => {
		routeCssCalls++;
	};

	const interceptPlugin = {
		name: 'intercept-scanner-deps',
		setup(build) {
			build.onResolve({ filter: /^\.\/thread$/ }, (args) => {
				if (args.importer.endsWith(path.join('src', 'wasm', 'scanner.ts'))) {
					return { path: 'mock-thread', namespace: 'mock' };
				}
				return null;
			});
			build.onLoad({ filter: /^mock-thread$/, namespace: 'mock' }, () => ({
				contents: `
					export function hasModule() { return true; }
					export function heldModules() { return Promise.resolve(); }
					export function withInstance(_name, _fn, route) {
						globalThis.__captureScannerRoute(route);
						return { status: 7 };
					}
				`,
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\.\/routeURL$/ }, (args) => {
				if (args.importer.endsWith(path.join('src', 'wasm', 'scanner.ts'))) {
					return { path: 'mock-route-url', namespace: 'mock' };
				}
				return null;
			});
			build.onLoad({ filter: /^mock-route-url$/, namespace: 'mock' }, () => ({
				contents: `
					export function routeBinary(resolved) {
						globalThis.__onRouteBinary();
						return resolved.directory + 'binary/' + encodeURIComponent(resolved.toString());
					}
				`,
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\.\/cssURLs$/ }, (args) => {
				if (args.importer.endsWith(path.join('src', 'wasm', 'scanner.ts'))) {
					return { path: 'mock-css-urls', namespace: 'mock' };
				}
				return null;
			});
			build.onLoad({ filter: /^mock-css-urls$/, namespace: 'mock' }, () => ({
				contents: `
					export function routeCSS(resolved) {
						globalThis.__onRouteCss();
						return resolved.directory + 'css/' + encodeURIComponent(resolved.toString());
					}
				`,
				loader: 'js',
			}));
		},
	};

	const result = await esbuild.build({
		stdin: {
			contents: `
				export { rewriteStyles, rewriteValueURLs, rewritingStyles } from './src/wasm/scanner.ts';
				export { default as StompURL } from './src/StompURL.ts';
				export { Base64Codec } from './src/Codecs.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [interceptPlugin],
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	const mod = await import(url);
	return {
		...mod,
		getRoute: () => captured,
		counts: () => ({ routeBinaryCalls, routeCssCalls }),
		resetCounts: () => {
			routeBinaryCalls = 0;
			routeCssCalls = 0;
		},
	};
}

test('styleRoute memoizes ROUTE_QUIET and ROUTE_STYLE duplicates and handles fragments, data:, routed, and malformed URLs', async () => {
	const { rewriteStyles, StompURL, Base64Codec, getRoute, counts } =
		await loadScannerWithCapturedRoute();
	const codec = new Base64Codec();
	const base = new StompURL(
		'https://example.test/static/app.css',
		codec,
		'/stomp/abc/',
	);

	// Unknown context returns null without calling withInstance.
	assert.equal(rewriteStyles('a{}', base, 'unknown'), null);

	// Trigger withInstance to capture styleRoute(base).
	assert.equal(rewriteStyles('a{}', base, 'stylesheet'), 'a{}');
	const route = getRoute();
	assert.equal(typeof route, 'function');

	const ROUTE_QUIET = 1;
	const ROUTE_STYLE = 3;
	const ROUTE_IMPORT = 4;

	// Duplicate ROUTE_QUIET binary URL calls routeBinary once.
	const bin1 = route(ROUTE_QUIET, '/img/logo.png');
	const bin2 = route(ROUTE_QUIET, '/img/logo.png');
	assert.equal(bin1, bin2);
	assert.ok(bin1?.startsWith('/stomp/abc/binary/'));
	assert.equal(counts().routeBinaryCalls, 1);

	// Local #fragment, data:, and already-routed URLs return null (and memoize).
	assert.equal(route(ROUTE_QUIET, '#clip'), null);
	assert.equal(route(ROUTE_QUIET, '#clip'), null);
	assert.equal(route(ROUTE_QUIET, 'data:image/png;base64,AAAA'), null);
	assert.equal(route(ROUTE_QUIET, 'data:image/png;base64,AAAA'), null);
	assert.equal(route(ROUTE_QUIET, '/stomp/abc/binary/already'), null);
	assert.equal(route(ROUTE_QUIET, '/stomp/abc/binary/already'), null);
	assert.equal(counts().routeBinaryCalls, 1);

	// Duplicate ROUTE_STYLE calls routeCSS once.
	const css1 = route(ROUTE_STYLE, '/static/theme.css');
	const css2 = route(ROUTE_STYLE, '/static/theme.css');
	assert.equal(css1, css2);
	assert.ok(css1?.startsWith('/stomp/abc/css/'));
	assert.equal(counts().routeCssCalls, 1);

	// ROUTE_STYLE skips already-routed URLs.
	assert.equal(route(ROUTE_STYLE, '/stomp/abc/css/already'), null);
	assert.equal(counts().routeCssCalls, 1);

	// ROUTE_IMPORT skips empty and already-routed /css/ URLs, allows data: stylesheets.
	assert.equal(route(ROUTE_IMPORT, ''), null);
	assert.equal(route(ROUTE_IMPORT, '/stomp/abc/css/existing'), null);
	const imp = route(ROUTE_IMPORT, '/static/extra.css');
	assert.ok(imp?.startsWith('/stomp/abc/css/'));
	const impData = route(ROUTE_IMPORT, 'data:text/css,body{color:red}');
	assert.ok(impData?.startsWith('/stomp/abc/css/'));

	// Malformed URL returns null without throwing.
	assert.equal(route(ROUTE_QUIET, 'http://[invalid'), null);
});
