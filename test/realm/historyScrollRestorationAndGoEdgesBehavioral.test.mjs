import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w486-beh-'));
	const out = path.join(dir, 'wp.mjs');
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

test('VirtualHistory manages scrollRestoration, forward truncation, replaceState, and go edge cases', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualHistory(null);
		assert.equal(def.currentUrl, 'https://example.invalid/');
		assert.equal(def.length, 1);
		assert.equal(def.state, null);
		assert.equal(def.scrollRestoration, 'auto');

		def.scrollRestoration = 'manual';
		assert.equal(def.scrollRestoration, 'manual');
		def.scrollRestoration = 'invalid';
		assert.equal(def.scrollRestoration, 'manual');

		const navs = [];
		const pops = [];
		const h = new mod.VirtualHistory({
			url: 'https://app.example/start',
			onNavigate: (url, state) => navs.push([url, state]),
			onPopState: (state, url) => pops.push([url, state]),
		});

		const s1 = { n: 1 };
		h.pushState(s1, '', '/one');
		s1.n = 99;
		assert.deepEqual(h.state, { n: 1 });
		assert.equal(h.currentUrl, 'https://app.example/one');

		h.pushState({ n: 2 }, '', '/two');
		assert.equal(h.length, 3);

		h.go(-1);
		assert.equal(h.currentUrl, 'https://app.example/one');
		assert.equal(pops.length, 1);

		h.pushState({ n: 3 }, '', '/branch');
		assert.equal(h.length, 3);
		assert.equal(h.currentUrl, 'https://app.example/branch');

		h.replaceState({ n: 4 }, '', '/replaced');
		assert.equal(h.length, 3);
		assert.equal(h.currentUrl, 'https://app.example/replaced');
		assert.deepEqual(h.state, { n: 4 });

		const navBefore = navs.length;
		const popBefore = pops.length;
		h.go(0);
		h.go(NaN);
		assert.equal(navs.length, navBefore + 2);
		assert.equal(pops.length, popBefore);

		h.go(-99);
		h.go(99);
		assert.equal(h.currentUrl, 'https://app.example/replaced');
	} finally {
		await cleanup();
	}
});
