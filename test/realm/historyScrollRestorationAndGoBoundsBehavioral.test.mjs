import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w602-beh-'));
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

test('VirtualHistory validates scrollRestoration, cross-origin URLs, go(0)/OOB, and forward truncation', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const navs = [];
		const pops = [];
		const h = new mod.VirtualHistory({
			url: 'https://hist.example/start',
			onNavigate: (url, state) => navs.push([url, state]),
			onPopState: (state, url) => pops.push([url, state]),
		});

		assert.equal(h.scrollRestoration, 'auto');
		h.scrollRestoration = 'manual';
		assert.equal(h.scrollRestoration, 'manual');
		h.scrollRestoration = 'invalid';
		assert.equal(h.scrollRestoration, 'manual');

		assert.throws(
			() => h.pushState({}, '', 'https://other.example/x'),
			(err) => err.name === 'SecurityError',
		);
		assert.throws(
			() => h.replaceState({}, '', 'https://other.example/x'),
			(err) => err.name === 'SecurityError',
		);

		h.pushState({ step: 1 }, '', null);
		assert.equal(h.currentUrl, 'https://hist.example/start');
		h.pushState({ step: 2 }, '', '/two');
		assert.equal(h.length, 3);

		// OOB go() is a silent no-op
		const navCount = navs.length;
		h.go(5);
		h.go(-10);
		assert.equal(navs.length, navCount);
		assert.equal(pops.length, 0);

		// go(0), go(NaN), go(Infinity) invoke onNavigate without onPopState
		h.go(0);
		h.go(NaN);
		h.go(Infinity);
		assert.equal(navs.length, navCount + 3);
		assert.equal(pops.length, 0);

		// back + push truncates forward entry
		h.back();
		assert.deepEqual(h.state, { step: 1 });
		assert.equal(pops.length, 1);
		h.pushState({ step: 3 }, '', '/branch');
		assert.equal(h.length, 3);
		assert.equal(h.currentUrl, 'https://hist.example/branch');
	} finally {
		await cleanup();
	}
});
