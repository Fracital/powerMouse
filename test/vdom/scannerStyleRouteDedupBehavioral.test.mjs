import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadScannerHarness() {
	const plugin = {
		name: 'scanner-stubs',
		setup(build) {
			build.onResolve({ filter: /^\.\/thread$/ }, () => ({
				path: 'stub:thread',
				namespace: 'stub',
			}));
			build.onResolve({ filter: /^\.\.\/routeURL$/ }, () => ({
				path: 'stub:routeURL',
				namespace: 'stub',
			}));
			build.onResolve({ filter: /^\.\.\/cssURLs$/ }, () => ({
				path: 'stub:cssURLs',
				namespace: 'stub',
			}));
			build.onResolve({ filter: /^\.\.\/StompURL$/ }, () => ({
				path: 'stub:StompURL',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
				if (args.path === 'stub:thread') {
					return {
						contents: `
							let _handler = () => ({ status: 7 });
							let _hasModule = true;
							let _heldPromise = undefined;
							export function __setHandler(fn) { _handler = fn; }
							export function __setHasModule(v) { _hasModule = v; }
							export function __setHeld(p) { _heldPromise = p; }
							export function hasModule() { return _hasModule; }
							export function heldModules() { return _heldPromise; }
							export function withInstance(member, run, route) {
								return _handler(member, run, route);
							}
						`,
						loader: 'js',
					};
				}
				if (args.path === 'stub:routeURL') {
					return {
						contents: `
							export const binaryCalls = [];
							let _throwNext = null;
							export function __throwNext(err) { _throwNext = err; }
							export function routeBinary(resolved) {
								if (_throwNext) {
									const err = _throwNext;
									_throwNext = null;
									throw err;
								}
								const href = resolved.toString();
								binaryCalls.push(href);
								return '/stomp/binary/' + encodeURIComponent(href);
							}
						`,
						loader: 'js',
					};
				}
				if (args.path === 'stub:cssURLs') {
					return {
						contents: `
							export const cssCalls = [];
							export function routeCSS(resolved, base) {
								const href = resolved.toString();
								cssCalls.push({ href, dir: base.directory });
								return '/stomp/css/' + encodeURIComponent(href);
							}
						`,
						loader: 'js',
					};
				}
				if (args.path === 'stub:StompURL') {
					return {
						contents: `
							export default class StompURL {
								constructor(href, directory) {
									this.href = href;
									this.directory = directory;
								}
								toString() {
									return this.href;
								}
								static from(parsed, base) {
									return new StompURL(parsed.href, base.directory);
								}
							}
						`,
						loader: 'js',
					};
				}
				return null;
			});
		},
	};

	const entry = `
		export * from ${JSON.stringify(path.resolve('src/wasm/scanner.ts'))};
		export { __setHandler, __setHasModule, __setHeld } from './thread';
		export { binaryCalls, __throwNext } from '../routeURL';
		export { cssCalls } from '../cssURLs';
		export { default as StompURL } from '../StompURL';
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: path.resolve('src/wasm'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [plugin],
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('styleRoute deduplicates duplicate binary URLs and avoids ROUTE_STYLE/ROUTE_IMPORT collisions', async () => {
	const mod = await loadScannerHarness();
	const docUrl = new mod.StompURL(
		'https://example.com/assets/app.css',
		'https://proxy.test/stomp/',
	);

	let results = [];
	mod.__setHandler((member, _run, route) => {
		assert.equal(member, mod.SCANNER);
		assert.equal(mod.rewritingStyles(), true);
		results = [
			// Single-slot fast path hit
			route(1, 'bg.png'),
			route(1, 'bg.png'),
			// Second distinct URL promotes to seenBinary Map
			route(1, 'icon.svg'),
			// Repeat of first URL across different binary kind (1 vs 2) still hits cache
			route(2, 'bg.png'),
			route(1, 'icon.svg'),
			// ROUTE_STYLE (3) with same text must not collide with binary cache
			route(3, 'bg.png'),
			// Repeated ROUTE_STYLE hits single-slot cache
			route(3, 'bg.png'),
			// ROUTE_IMPORT (4) with same text routes via routeCSS, not binary cache
			route(4, 'bg.png'),
		];
		return { output: 'ok' };
	});

	const out = mod.rewriteStyles('body{}', docUrl, 'stylesheet');
	assert.equal(out, 'ok');
	assert.equal(mod.rewritingStyles(), false);

	assert.equal(results[0], results[1]);
	assert.equal(results[0], results[3]);
	assert.equal(results[2], results[4]);
	assert.match(results[0], /^\/stomp\/binary\//);
	assert.match(results[2], /^\/stomp\/binary\//);
	assert.match(results[5], /^\/stomp\/css\//);
	assert.equal(results[5], results[6]);
	assert.match(results[7], /^\/stomp\/css\//);

	assert.deepEqual(mod.binaryCalls, [
		'https://example.com/assets/bg.png',
		'https://example.com/assets/icon.svg',
	]);
	assert.equal(mod.cssCalls.length, 2);
	assert.equal(mod.cssCalls[0].href, 'https://example.com/assets/bg.png');
	assert.equal(mod.cssCalls[1].href, 'https://example.com/assets/bg.png');
});

test('styleRoute skips data:, #local, already-routed, and empty/routed @import URLs', async () => {
	const mod = await loadScannerHarness();
	const dir = 'https://proxy.test/stomp/';
	const docUrl = new mod.StompURL('https://example.com/assets/app.css', dir);

	let results = [];
	mod.__setHandler((_member, _run, route) => {
		results = [
			// data: URLs with mixed case and ASCII whitespace
			route(1, 'data:image/png;base64,AA=='),
			route(1, ' \t\n\r\fDaTa:image/svg+xml,<svg/>'),
			route(2, 'DATA:font/woff2;base64,BB=='),
			// #local fragment
			route(1, '#gradient'),
			// already routed
			route(1, `${dir}binary/already`),
			// ROUTE_IMPORT empty and already-routed css/
			route(4, ''),
			route(4, `${dir}css/already`),
			// ROUTE_STYLE with data: still routes via routeCSS
			route(3, 'data:text/css,a{}'),
		];
		return { output: 'ok' };
	});

	mod.rewriteStyles('a{}', docUrl, 'stylesheet');
	assert.deepEqual(results.slice(0, 7), [
		null,
		null,
		null,
		null,
		null,
		null,
		null,
	]);
	assert.match(results[7], /^\/stomp\/css\//);
	assert.equal(mod.binaryCalls.length, 0);
	assert.equal(mod.cssCalls.length, 1);
});

test('styleRoute suppresses errors for ROUTE_QUIET and logs non-TypeError for kind 2', async () => {
	const mod = await loadScannerHarness();
	const docUrl = new mod.StompURL(
		'https://example.com/assets/app.css',
		'https://proxy.test/stomp/',
	);

	const logged = [];
	const origError = console.error;
	console.error = (...args) => logged.push(args);
	try {
		mod.__setHandler((_member, _run, route) => {
			// Invalid URL with ROUTE_QUIET (1) returns null silently
			assert.equal(route(1, 'http://[invalid'), null);
			// Non-TypeError with ROUTE_QUIET (1) returns null silently
			mod.__throwNext(new Error('quiet boom'));
			assert.equal(route(1, 'quiet.png'), null);
			// Non-TypeError with kind 2 logs error and returns null
			mod.__throwNext(new Error('loud boom'));
			assert.equal(route(2, 'loud.png'), null);
			return { output: 'done' };
		});
		assert.equal(mod.rewriteValueURLs('url(x)', docUrl), 'done');
	} finally {
		console.error = origError;
	}

	assert.equal(logged.length, 1);
	assert.equal(logged[0][0].message, 'loud boom');
});

test('rewriteStyles handles UNCHANGED, STUCK, and unknown contexts', async () => {
	const mod = await loadScannerHarness();
	const docUrl = new mod.StompURL(
		'https://example.com/assets/app.css',
		'https://proxy.test/stomp/',
	);

	let called = false;
	mod.__setHandler(() => {
		called = true;
		return { status: 7 };
	});
	assert.equal(mod.rewriteStyles('a{}', docUrl, 'unknown'), null);
	assert.equal(called, false);

	assert.equal(
		mod.rewriteStyles('a{color:red}', docUrl, 'declarationList'),
		'a{color:red}',
	);
	assert.equal(called, true);

	mod.__setHandler(() => ({ status: 8 }));
	assert.throws(
		() => mod.rewriteStyles('a{', docUrl, 'stylesheet'),
		SyntaxError,
	);
	assert.equal(mod.rewritingStyles(), false);
});
