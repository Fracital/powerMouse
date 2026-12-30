import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadEdgeBundleModule() {
	const outDir = join(
		tmpdir(),
		`stomp-edge-bundle-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'edgeBundle.mjs');
	await esbuild.build({
		entryPoints: ['src/server/edgeBundle.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('edgeBundle: applyBundledEntrySetCookies and buildBareResponseFromEntry', async () => {
	const { mod, cleanup } = await loadEdgeBundleModule();
	try {
		const recorded = [];
		const cookies = {
			get: async () => '',
			set: async (header, url, source, partitionKey, isCrossSite) => {
				recorded.push({
					header,
					url: url.href,
					source,
					partitionKey,
					isCrossSite,
				});
			},
		};
		const suffix = (host) => {
			const parts = host.split('.');
			return parts.length >= 2 ? parts.slice(-1).join('.') : null;
		};

		// cross-site entry partitions cookies by top site
		const rest = await mod.applyBundledEntrySetCookies(
			{
				entryType: 1,
				status: 200,
				finalUrl: 'https://cdn.other.example/app.js',
				contentType: 'application/javascript',
				headers: [
					['Set-Cookie', 'a=1; Path=/'],
					['set-cookie', 'b=2; HttpOnly'],
					['x-keep', 'yes'],
				],
				payload: new Uint8Array(),
			},
			new URL('https://app.top.example/'),
			cookies,
			suffix,
			true,
		);
		assert.deepEqual(rest, [['x-keep', 'yes']]);
		assert.equal(recorded.length, 2);
		assert.equal(recorded[0].url, 'https://cdn.other.example/app.js');
		assert.equal(recorded[0].source, 'http');
		assert.equal(recorded[0].isCrossSite, true);
		assert.equal(recorded[0].partitionKey, 'top.example');

		// allowCookies=false strips Set-Cookie without writing to jar
		recorded.length = 0;
		const stripped = await mod.applyBundledEntrySetCookies(
			{
				entryType: 1,
				status: 200,
				finalUrl: 'https://app.top.example/page',
				contentType: 'text/html',
				headers: [
					['Set-Cookie', 'skip=1'],
					['cache-control', 'no-store'],
				],
				payload: new Uint8Array(),
			},
			new URL('https://app.top.example/'),
			cookies,
			suffix,
			false,
		);
		assert.deepEqual(stripped, [['cache-control', 'no-store']]);
		assert.equal(recorded.length, 0);

		// buildBareResponseFromEntry clamps invalid status, preserves content-type, empties HEAD/204
		const res = mod.buildBareResponseFromEntry({
			entryType: 1,
			status: 999,
			finalUrl: 'https://app.top.example/data',
			origin: 'https://app.top.example',
			contentType: 'application/json',
			headers: [['x-test', '1']],
			payload: new TextEncoder().encode('{"ok":true}'),
			storedAt: Date.now(),
		});
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('content-type'), 'application/json');
		assert.equal(res.headers.get('x-test'), '1');
		assert.equal(res.url, 'https://app.top.example/data');
		assert.equal(await res.text(), '{"ok":true}');

		const headRes = mod.buildBareResponseFromEntry(
			{
				entryType: 1,
				status: 200,
				finalUrl: 'https://app.top.example/data',
				origin: 'https://app.top.example',
				contentType: 'text/plain',
				headers: [],
				payload: new TextEncoder().encode('body'),
				storedAt: Date.now(),
			},
			'HEAD',
		);
		assert.equal(await headRes.text(), '');

		const noContentRes = mod.buildBareResponseFromEntry({
			entryType: 1,
			status: 204,
			finalUrl: 'https://app.top.example/empty',
			origin: 'https://app.top.example',
			contentType: '',
			headers: [],
			payload: new TextEncoder().encode('ignored'),
			storedAt: Date.now(),
		});
		assert.equal(noContentRes.status, 204);
		assert.equal(noContentRes.body, null);
	} finally {
		cleanup();
	}
});

test('edgeBundle: swCanHydrateSsrState, injectSwSsrHydrationBootstrap, and SwEdgeBundleManager basics', async () => {
	const { mod, cleanup } = await loadEdgeBundleModule();
	try {
		assert.equal(mod.swCanHydrateSsrState(null), true);
		assert.equal(
			mod.swCanHydrateSsrState({
				globals: { a: 1 },
				storage: { localStorage: {}, sessionStorage: {} },
				cookies: [],
			}),
			true,
		);
		assert.equal(
			mod.swCanHydrateSsrState({ pendingTimers: [{ id: 1 }] }),
			false,
		);
		assert.equal(
			mod.swCanHydrateSsrState({ heap: { domListeners: [{}] } }),
			false,
		);
		assert.equal(mod.swCanHydrateSsrState({ heap: { timers: [{}] } }), false);
		assert.equal(
			mod.swCanHydrateSsrState({ heap: { fnSources: { f: '() => {}' } } }),
			false,
		);
		assert.equal(
			mod.swCanHydrateSsrState({ heap: { objects: [{ k: 'closure' }] } }),
			false,
		);
		assert.equal(
			mod.swCanHydrateSsrState({
				globals: { known: 1 },
				heap: { globals: { extra: 2 } },
			}),
			false,
		);

		const html =
			'<html><head><script src="/app.js"></script><script>window.GLOBAL_ENV = {x:1};</script></head><body>ok</body></html>';
		const hydrated = mod.injectSwSsrHydrationBootstrap(
			html,
			{
				globals: { tag: '</script>&\u2028\u2029' },
				storage: {
					localStorage: { theme: 'dark' },
					sessionStorage: { tab: '1' },
				},
				cookies: ['a=1'],
				executedScripts: ['url:https://app.example/app.js'],
			},
			'https://app.example/',
			'abc"<>123',
		);
		assert.ok(hydrated.includes('data-stomp-ssr-bootstrap="1"'));
		assert.ok(hydrated.includes('nonce="abc123"'));
		assert.ok(hydrated.includes('\\u003c/script\\u003e\\u0026\\u2028\\u2029'));
		assert.ok(hydrated.includes('type="x-stomp-executed" src="/app.js"'));
		assert.ok(hydrated.includes('<script>window.GLOBAL_ENV = {x:1};</script>'));

		// non-hydratable state leaves HTML untouched
		const untouched = mod.injectSwSsrHydrationBootstrap(html, {
			pendingTimers: [1],
			globals: { x: 1 },
		});
		assert.equal(untouched, html);

		const manager = new mod.SwEdgeBundleManager({
			endpoint: '/_pb_custom',
			readyState: false,
		});
		assert.equal(manager.endpoint, '/_pb_custom');
		assert.equal(manager.isReadyStateEnabled(), false);
		manager.setReadyState(true);
		assert.equal(manager.isReadyStateEnabled(), true);
		assert.equal(manager.isBackedOff(), false);
		assert.equal(manager.subresourceCacheSize, 0);
		assert.equal(manager.subresourceCacheBytes, 0);
		manager.recordCachedUrl('https://app.example/bundle.js#hash');
		assert.equal(manager.peekWsHandoff('wss://app.example/ws'), null);
		manager.clear();
		manager.resetBackoff();
	} finally {
		cleanup();
	}
});
