import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w352-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const idb = await import(pathToFileURL(out).href);
	return {
		idb,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualNavigation navigate, back/forward, traverseTo, reload, and events', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const nav = new idb.VirtualNavigation('https://nav.example/start');
		assert.equal(nav.currentEntry.url, 'https://nav.example/start');
		assert.equal(nav.canGoBack, false);
		assert.equal(nav.canGoForward, false);
		assert.equal(nav.entries().length, 1);

		const changes = [];
		nav.addEventListener('currententrychange', (ev) => {
			changes.push([ev.navigationType, ev.from?.url, nav.currentEntry.url]);
		});

		const r1 = nav.navigate('/page-1', { state: { n: 1 } });
		await r1.committed;
		await r1.finished;
		assert.equal(nav.currentEntry.url, 'https://nav.example/page-1');
		assert.deepEqual(nav.currentEntry.getState(), { n: 1 });
		assert.equal(nav.canGoBack, true);
		assert.equal(nav.canGoForward, false);

		const r2 = nav.navigate('/page-2', { state: { n: 2 } });
		await r2.finished;
		assert.equal(nav.entries().length, 3);

		const b = nav.back();
		await b.finished;
		assert.equal(nav.currentEntry.url, 'https://nav.example/page-1');
		assert.equal(nav.canGoBack, true);
		assert.equal(nav.canGoForward, true);

		const f = nav.forward();
		await f.finished;
		assert.equal(nav.currentEntry.url, 'https://nav.example/page-2');

		const startKey = nav.entries()[0].key;
		const t = nav.traverseTo(startKey);
		await t.finished;
		assert.equal(nav.currentEntry.url, 'https://nav.example/start');

		// unknown key rejects
		const bad = nav.traverseTo('no-such-key');
		await assert.rejects(() => bad.committed);

		// replace history option keeps entry count
		const rep = nav.navigate('/replaced', { history: 'replace' });
		await rep.finished;
		assert.equal(nav.entries().length, 3);
		assert.equal(nav.currentEntry.url, 'https://nav.example/replaced');

		// reload keeps URL and updates state
		const rel = nav.reload({ state: { reloaded: true } });
		await rel.finished;
		assert.deepEqual(nav.currentEntry.getState(), { reloaded: true });
		assert.equal(changes.length >= 5, true);
	} finally {
		await cleanup();
	}
});

test('VirtualNavigation navigate event preventDefault cancels navigation', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const nav = new idb.VirtualNavigation('https://nav.example/home');
		nav.addEventListener('navigate', (ev) => {
			if (ev.destination.url.endsWith('/blocked')) {
				ev.preventDefault();
			}
		});

		const blocked = nav.navigate('/blocked');
		await assert.rejects(() => blocked.committed);
		assert.equal(nav.currentEntry.url, 'https://nav.example/home');
		assert.equal(nav.entries().length, 1);
	} finally {
		await cleanup();
	}
});
