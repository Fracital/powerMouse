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
		`stomp-eb-nav-test-${process.pid}-${Date.now()}`,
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

const emptyCookies = {
	get: async () => ({ header: () => '' }),
	set: async () => {},
};

test('SwEdgeBundleManager: fetchNavigation guards, 404/503/throw backoff, resetBackoff, and empty lookups', async () => {
	const { mod, cleanup } = await loadEdgeBundleModule();
	try {
		let calls = 0;
		let nextBehavior = () => new Response('missing', { status: 404 });
		const manager = new mod.SwEdgeBundleManager({
			endpoint: 'https://proxy.test/_pb',
			backoffMs: 60_000,
			fetchImpl: async () => {
				calls++;
				return nextBehavior();
			},
		});

		const baseOpts = {
			url: new URL('https://site.example/'),
			method: 'GET',
			requestHeaders: new Headers({ accept: 'text/html' }),
			cookies: emptyCookies,
			cookieContext: {},
			allowCookies: true,
		};

		// non-GET and non-http(s) bypass fetchImpl completely
		assert.equal(
			await manager.fetchNavigation({ ...baseOpts, method: 'POST' }),
			null,
		);
		assert.equal(
			await manager.fetchNavigation({
				...baseOpts,
				url: new URL('data:text/html,hi'),
			}),
			null,
		);
		assert.equal(calls, 0);

		// empty cache helpers
		assert.equal(
			await manager.matchSubresource('https://site.example/a.js'),
			null,
		);
		assert.equal(manager.takeRedirectHtml('https://site.example/redir'), null);
		assert.equal(manager.consumeWsHandoff('wss://site.example/ws'), null);

		// 404 triggers negative backoff
		assert.equal(await manager.fetchNavigation(baseOpts), null);
		assert.equal(calls, 1);
		assert.equal(manager.isBackedOff(), true);
		assert.equal(await manager.fetchNavigation(baseOpts), null);
		assert.equal(calls, 1);

		// resetBackoff clears backoff; 503 triggers transient backoff
		manager.resetBackoff();
		assert.equal(manager.isBackedOff(), false);
		nextBehavior = () => new Response('busy', { status: 503 });
		assert.equal(await manager.fetchNavigation(baseOpts), null);
		assert.equal(calls, 2);
		assert.equal(manager.isBackedOff(), true);

		// network throw triggers backoff
		manager.resetBackoff();
		nextBehavior = () => {
			throw new TypeError('offline');
		};
		assert.equal(await manager.fetchNavigation(baseOpts), null);
		assert.equal(calls, 3);
		assert.equal(manager.isBackedOff(), true);
	} finally {
		cleanup();
	}
});
