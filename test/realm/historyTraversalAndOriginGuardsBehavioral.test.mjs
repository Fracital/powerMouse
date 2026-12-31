import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w421-beh-'));
	const out = path.join(dir, 'web.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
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

test('VirtualHistory handles push/replace cloning, traversal, truncation, and cross-origin SecurityError', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const navs = [];
		const pops = [];
		const h = new mod.VirtualHistory({
			url: 'https://app.example/start',
			onNavigate: (url, state) => navs.push({ url, state }),
			onPopState: (state, url) => pops.push({ url, state }),
		});

		assert.equal(h.length, 1);
		assert.equal(h.currentUrl, 'https://app.example/start');
		assert.equal(h.scrollRestoration, 'auto');
		h.scrollRestoration = 'bogus';
		assert.equal(h.scrollRestoration, 'auto');
		h.scrollRestoration = 'manual';
		assert.equal(h.scrollRestoration, 'manual');

		const payload = { page: 1 };
		h.pushState(payload, '', '/one');
		payload.page = 999;
		assert.deepEqual(h.state, { page: 1 });
		assert.equal(h.length, 2);

		h.pushState({ page: 2 }, '', '/two');
		assert.equal(h.length, 3);

		assert.throws(
			() => h.pushState({}, '', 'https://evil.example/steal'),
			(err) => err.name === 'SecurityError',
		);

		h.back();
		assert.equal(h.currentUrl, 'https://app.example/one');
		assert.deepEqual(h.state, { page: 1 });
		assert.equal(pops.length, 1);

		// Pushing after back truncates forward history.
		h.pushState({ page: 3 }, '', '/three');
		assert.equal(h.length, 3);
		h.forward();
		assert.equal(h.currentUrl, 'https://app.example/three');
		assert.equal(pops.length, 1);

		// go(0) triggers onNavigate without popstate.
		const beforeNavs = navs.length;
		h.go(0);
		assert.equal(navs.length, beforeNavs + 1);
		assert.equal(pops.length, 1);

		h.replaceState({ page: 30 }, '', '/three-replaced');
		assert.equal(h.length, 3);
		assert.equal(h.currentUrl, 'https://app.example/three-replaced');
		assert.deepEqual(h.state, { page: 30 });
	} finally {
		await cleanup();
	}
});
