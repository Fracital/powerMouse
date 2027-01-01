import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadImportScripts() {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export { default as ImportScriptsModule } from './src/inject/worker/modules/ImportScripts';
				export { default as StompURL } from './src/StompURL';
				export { AWAY_MARKER } from './src/inject/modules/ResourceTiming';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeHarness({
	workerUrl = 'https://app.test/sw.js',
	serviceWorkerVersion = '',
	blockedHosts = new Set(),
	onImport = () => {},
	awayUrls = new Set(),
} = {}) {
	const calls = [];
	const verdictCalls = [];
	const config = {
		scope: '/stomp/',
		directory: '/stomp/tab1/',
		codec: 'plain',
	};
	const proto = {
		importScripts(...urls) {
			calls.push(urls);
			for (const u of urls) onImport(u);
		},
	};
	const global = Object.create(proto);
	global.DOMException = DOMException;
	global.URL = URL;
	global.SyntaxError = SyntaxError;
	global.location = { href: workerUrl };
	global.performance = {
		getEntriesByName(name) {
			return awayUrls.has(name) ? [{ nextHopProtocol: 'http/1.1' }] : [];
		},
	};

	const proxyModule = {
		wrapFunction(fn, handler) {
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};

	return {
		calls,
		verdictCalls,
		proto,
		global,
		config,
		buildClient(StompURL) {
			const codec = {
				encode: (s) => encodeURIComponent(s),
				decode: (s) => decodeURIComponent(s),
				encodeStable: (s) => encodeURIComponent(s),
			};
			return {
				global,
				config,
				serviceWorkerVersion,
				baseHref: workerUrl,
				url: new StompURL(workerUrl, codec, config.directory),
				getModule() {
					return proxyModule;
				},
				requestVerdict(directive, url, count) {
					verdictCalls.push({ directive, href: url.href, count });
					return blockedHosts.has(url.hostname);
				},
			};
		},
	};
}

test('ImportScriptsModule forwards unparseable args without partial load, enforces CSP, and uses sw-import route', async () => {
	const { ImportScriptsModule, StompURL } = await loadImportScripts();
	const h = makeHarness({
		serviceWorkerVersion: 'v7',
		blockedHosts: new Set(['blocked.test']),
	});
	new ImportScriptsModule(h.buildClient(StompURL)).apply();

	// Unparseable URL passes raw args directly to native importScripts.
	h.global.importScripts('https://app.test/a.js', 'http://[::1');
	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.calls[0], ['https://app.test/a.js', 'http://[::1']);
	assert.equal(h.verdictCalls.length, 0);

	// Allowed URL runs via sw-import:v7; blocked URL routes to refused/.
	h.calls.length = 0;
	h.global.importScripts(
		'https://app.test/ok.js',
		'https://blocked.test/nope.js',
	);
	assert.equal(h.calls[0].length, 0);
	assert.equal(h.calls.length, 3);
	assert.match(h.calls[1][0], /swimport:v7/);
	assert.match(h.calls[2][0], /refused/);
	assert.equal(h.verdictCalls.length, 2);
	assert.equal(h.verdictCalls[0].directive, 'script-src-elem');
	assert.equal(h.verdictCalls[0].count, 2);
});

test('ImportScriptsModule masks cross-origin errors as NetworkError and preserves same-origin errors', async () => {
	const { ImportScriptsModule, StompURL } = await loadImportScripts();
	const hCross = makeHarness({
		onImport: () => {
			throw new SyntaxError('cross-origin secret');
		},
	});
	new ImportScriptsModule(hCross.buildClient(StompURL)).apply();

	assert.throws(
		() => hCross.global.importScripts('https://cdn.other.test/lib.js'),
		(err) =>
			err instanceof DOMException &&
			err.name === 'NetworkError' &&
			err.message.includes('https://cdn.other.test/lib.js'),
	);

	// Same-origin non-redirected error is NOT masked.
	const boom = new ReferenceError('local bug');
	const hSame = makeHarness({
		onImport: (u) => {
			if (u) throw boom;
		},
	});
	new ImportScriptsModule(hSame.buildClient(StompURL)).apply();
	assert.throws(
		() => hSame.global.importScripts('https://app.test/local.js'),
		(err) => err === boom,
	);
});
