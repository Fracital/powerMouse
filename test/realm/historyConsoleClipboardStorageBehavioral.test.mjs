import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWebPlatform() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w339-beh-'));
	const wpOut = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: wpOut,
		logLevel: 'silent',
	});
	const wp = await import(pathToFileURL(wpOut).href);
	return {
		wp,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualHistory pushState, replaceState, go/back/forward, cloning, and SecurityError', async () => {
	const { wp, cleanup } = await loadWebPlatform();
	try {
		const navs = [];
		const pops = [];
		const hist = new wp.VirtualHistory({
			url: 'https://app.example/start',
			onNavigate: (url, state) => navs.push({ url, state }),
			onPopState: (state, url) => pops.push({ url, state }),
		});

		assert.equal(hist.length, 1);
		assert.equal(hist.currentUrl, 'https://app.example/start');
		assert.equal(hist.state, null);
		assert.equal(hist.scrollRestoration, 'auto');
		hist.scrollRestoration = 'manual';
		assert.equal(hist.scrollRestoration, 'manual');
		hist.scrollRestoration = 'ignored';
		assert.equal(hist.scrollRestoration, 'manual');

		// pushState clones state and resolves relative URL
		const s1 = { step: 1 };
		hist.pushState(s1, '', '/page-1');
		s1.step = 999;
		assert.equal(hist.length, 2);
		assert.equal(hist.currentUrl, 'https://app.example/page-1');
		assert.deepEqual(hist.state, { step: 1 });

		hist.pushState({ step: 2 }, '', '/page-2');
		assert.equal(hist.length, 3);

		hist.back();
		assert.equal(hist.currentUrl, 'https://app.example/page-1');
		assert.equal(pops.length, 1);

		// out-of-bounds go() is a no-op
		const popsBefore = pops.length;
		hist.go(10);
		hist.go(-10);
		assert.equal(pops.length, popsBefore);
		assert.equal(hist.currentUrl, 'https://app.example/page-1');

		// go(0) navigates without firing popstate
		const navsBefore = navs.length;
		hist.go(0);
		assert.equal(navs.length, navsBefore + 1);
		assert.equal(pops.length, popsBefore);

		// forward() and branching pushState truncates forward history
		hist.forward();
		assert.equal(hist.currentUrl, 'https://app.example/page-2');
		hist.back();
		hist.pushState({ branch: true }, '', '/branch');
		assert.equal(hist.length, 3);
		assert.equal(hist.currentUrl, 'https://app.example/branch');

		// replaceState preserves length
		hist.replaceState({ replaced: true }, '', '');
		assert.equal(hist.length, 3);
		assert.equal(hist.currentUrl, 'https://app.example/branch');
		assert.deepEqual(hist.state, { replaced: true });

		// cross-origin URL throws SecurityError
		assert.throws(
			() => hist.pushState(null, '', 'https://evil.example/steal'),
			(err) => err.name === 'SecurityError',
		);
		assert.throws(
			() => hist.replaceState(null, '', 'https://evil.example/steal'),
			(err) => err.name === 'SecurityError',
		);
	} finally {
		await cleanup();
	}
});

test('VirtualConsole groups, timers, counters, assert, and warning paths', async () => {
	const { wp, cleanup } = await loadWebPlatform();
	try {
		let now = 100;
		const entries = [];
		const c = new wp.VirtualConsole({
			now: () => now,
			onEntry: (e) => entries.push(e),
		});

		c.group('outer');
		c.groupCollapsed('inner');
		c.log('msg');
		c.groupEnd();
		c.groupEnd();
		c.groupEnd(); // clamps at 0
		assert.equal(entries[0].groupDepth, 0);
		assert.equal(entries[1].groupDepth, 1);
		assert.equal(entries[2].groupDepth, 2);
		assert.equal(entries[3].groupDepth, 1);
		assert.equal(entries[4].groupDepth, 0);
		assert.equal(entries[5].groupDepth, 0);

		entries.length = 0;
		c.time('job');
		c.time('job'); // duplicate timer warns
		now = 145;
		c.timeLog('job', 'half');
		now = 210;
		c.timeEnd('job');
		c.timeEnd('job'); // missing timer warns
		c.timeLog('missing'); // missing timer warns
		assert.equal(entries[0].method, 'time');
		assert.equal(entries[1].method, 'warn');
		assert.equal(entries[2].durationMs, 45);
		assert.deepEqual(entries[2].args, ['half']);
		assert.equal(entries[3].durationMs, 110);
		assert.equal(entries[4].method, 'warn');
		assert.equal(entries[5].method, 'warn');

		entries.length = 0;
		c.count('hit');
		c.count('hit');
		c.countReset('hit');
		c.countReset('hit'); // missing count warns
		assert.equal(entries[0].count, 1);
		assert.equal(entries[1].count, 2);
		assert.equal(entries[2].method, 'countReset');
		assert.equal(entries[3].method, 'warn');

		entries.length = 0;
		c.assert(true, 'ignored');
		c.assert(false);
		c.assert(false, 'boom', 42);
		c.assert(false, { detail: 1 });
		assert.equal(entries.length, 3);
		assert.deepEqual(entries[0].args, ['Assertion failed']);
		assert.deepEqual(entries[1].args, ['Assertion failed: boom', 42]);
		assert.deepEqual(entries[2].args, ['Assertion failed:', { detail: 1 }]);
	} finally {
		await cleanup();
	}
});

test('VirtualClipboard and VirtualStorageManager round-trips and persistence', async () => {
	const { wp, cleanup } = await loadWebPlatform();
	try {
		const clip = new wp.VirtualClipboard();
		assert.equal(await clip.readText(), '');
		assert.deepEqual(await clip.read(), []);

		await clip.writeText('alpha');
		assert.equal(await clip.readText(), 'alpha');
		const blobs = await clip.read();
		assert.equal(blobs.length, 1);
		assert.equal(await blobs[0].text(), 'alpha');

		await clip.write([new wp.VirtualBlob(['hello ']), 'world']);
		assert.equal(await clip.readText(), 'hello world');

		let usage = 128;
		const denied = new wp.VirtualStorageManager({
			quota: 4096,
			usage: () => usage,
			persisted: false,
			allowPersist: false,
		});
		assert.deepEqual(await denied.estimate(), { quota: 4096, usage: 128 });
		usage = 512;
		assert.deepEqual(await denied.estimate(), { quota: 4096, usage: 512 });
		assert.equal(await denied.persisted(), false);
		assert.equal(await denied.persist(), false);

		const allowed = new wp.VirtualStorageManager({
			allowPersist: true,
		});
		assert.equal(await allowed.persisted(), false);
		assert.equal(await allowed.persist(), true);
		assert.equal(await allowed.persisted(), true);
	} finally {
		await cleanup();
	}
});
