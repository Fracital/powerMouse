import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w534-beh-'));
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

test('VirtualHistory clones state, truncates forward stack, validates origin, and handles go edges', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const nav = [];
		const pops = [];
		const hist = new mod.VirtualHistory({
			url: 'https://app.example/start',
			onNavigate: (url, state) => nav.push([url, state]),
			onPopState: (state, url) => pops.push([url, state]),
		});

		assert.equal(hist.scrollRestoration, 'auto');
		hist.scrollRestoration = 'manual';
		hist.scrollRestoration = 'invalid';
		assert.equal(hist.scrollRestoration, 'manual');

		const s1 = { step: 1 };
		hist.pushState(s1, '', '/one');
		s1.step = 999;
		assert.deepEqual(hist.state, { step: 1 });
		assert.equal(hist.currentUrl, 'https://app.example/one');
		assert.equal(hist.length, 2);

		// Empty / null / undefined URL keeps currentUrl.
		hist.pushState({ step: 2 }, '', '');
		assert.equal(hist.currentUrl, 'https://app.example/one');
		assert.equal(hist.length, 3);

		// Cross-origin URL throws SecurityError without mutating history.
		assert.throws(
			() => hist.pushState({ bad: true }, '', 'https://evil.example/x'),
			(err) =>
				err instanceof mod.VirtualDOMException && err.name === 'SecurityError',
		);
		assert.equal(hist.length, 3);

		// back() + pushState() truncates forward entries.
		hist.back();
		assert.equal(hist.state.step, 1);
		assert.equal(pops.length, 1);
		hist.replaceState(
			{ step: 10 },
			'',
			new mod.VirtualURL('/one-r', hist.currentUrl),
		);
		assert.equal(hist.currentUrl, 'https://app.example/one-r');
		assert.equal(hist.length, 3);
		hist.pushState({ step: 3 }, '', new URL('https://app.example/three'));
		assert.equal(hist.length, 3);
		assert.equal(hist.currentUrl, 'https://app.example/three');

		// Out-of-bounds go() is a no-op.
		const navBefore = nav.length;
		const popBefore = pops.length;
		hist.forward();
		hist.go(-10);
		assert.equal(nav.length, navBefore);
		assert.equal(pops.length, popBefore);

		// go(0), go(NaN), go(Infinity) fire onNavigate only, not onPopState.
		for (const d of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
			const n0 = nav.length;
			const p0 = pops.length;
			hist.go(d);
			assert.equal(nav.length, n0 + 1);
			assert.equal(pops.length, p0);
		}
	} finally {
		await cleanup();
	}
});
