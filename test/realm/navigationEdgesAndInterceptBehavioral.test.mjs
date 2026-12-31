import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w570-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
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

test('VirtualNavigation handles onUrlChange, cross-origin, hashChange, disposal, and boundary errors', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const urlCalls = [];
		const nav = new mod.VirtualNavigation(
			'https://nav.example/start',
			(url, opts) => {
				urlCalls.push([url, Boolean(opts?.replace)]);
				if (url.endsWith('/throw-cb')) {
					throw new Error('host callback boom');
				}
			},
		);

		await assert.rejects(
			() => nav.back().committed,
			(err) => err.name === 'InvalidStateError',
		);
		await assert.rejects(
			() => nav.forward().committed,
			(err) => err.name === 'InvalidStateError',
		);

		let seenNav = null;
		nav.addEventListener('navigate', (ev) => {
			seenNav = ev;
		});

		// same-origin hash change
		const h = nav.navigate('/start#sec1');
		await h.finished;
		assert.equal(seenNav.hashChange, true);
		assert.equal(seenNav.canIntercept, true);
		assert.deepEqual(urlCalls[0], ['https://nav.example/start#sec1', false]);

		// cross-origin navigation fails with SecurityError and fires navigateerror
		let navErrors = 0;
		nav.addEventListener('navigateerror', () => {
			navErrors += 1;
		});
		const cross = nav.navigate('https://other.example/x');
		await assert.rejects(
			() => cross.committed,
			(err) => err.name === 'SecurityError',
		);
		assert.equal(seenNav.canIntercept, false);
		assert.equal(seenNav.destination.sameDocument, false);
		assert.equal(navErrors, 1);

		// replace preserves key, disposes previous entry, passes replace: true
		const beforeReplace = nav.currentEntry;
		const beforeKey = beforeReplace.key;
		let replacedDisposed = 0;
		beforeReplace.addEventListener('dispose', () => {
			replacedDisposed += 1;
		});
		const rep = nav.navigate('/throw-cb', { history: 'replace' });
		await rep.finished;
		assert.equal(replacedDisposed, 1);
		assert.equal(beforeReplace.index, -1);
		assert.equal(nav.currentEntry.key, beforeKey);
		assert.deepEqual(urlCalls[1], ['https://nav.example/throw-cb', true]);

		// reload does not invoke onUrlChange
		const callsBeforeReload = urlCalls.length;
		await nav.reload().finished;
		assert.equal(urlCalls.length, callsBeforeReload);

		// push after back disposes forward entries
		const forwardEntry = nav.currentEntry;
		let forwardDisposed = 0;
		forwardEntry.addEventListener('dispose', () => {
			forwardDisposed += 1;
		});
		await nav.back().finished;
		const pushed = nav.navigate('/branch');
		await pushed.finished;
		assert.equal(forwardDisposed, 1);
		assert.equal(forwardEntry.index, -1);
		assert.equal(nav.entries().length, 2);

		// traverseTo current key resolves immediately without firing navigate
		const currentKey = nav.currentEntry.key;
		const beforeSeen = seenNav;
		const sameEntry = await nav.traverseTo(currentKey).finished;
		assert.equal(sameEntry, nav.currentEntry);
		assert.equal(seenNav, beforeSeen);

		// updateCurrentEntry fires currententrychange with navigationType null
		let changeEv = null;
		nav.addEventListener('currententrychange', (ev) => {
			changeEv = ev;
		});
		nav.updateCurrentEntry({ state: { updated: 1 } });
		assert.equal(changeEv.navigationType, null);
		assert.deepEqual(nav.currentEntry.getState(), { updated: 1 });
	} finally {
		await cleanup();
	}
});

test('VirtualNavigation intercept updates transition and propagates handler rejection', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const nav = new mod.VirtualNavigation('https://nav.example/a');
		let releaseHandler = null;
		let successCount = 0;
		let errorCount = 0;

		nav.addEventListener('navigatesuccess', () => {
			successCount += 1;
		});
		nav.addEventListener('navigateerror', () => {
			errorCount += 1;
		});
		nav.addEventListener('navigate', (ev) => {
			if (ev.destination.url.endsWith('/slow')) {
				ev.intercept({
					handler: () =>
						new Promise((resolve) => {
							releaseHandler = resolve;
						}),
				});
			} else if (ev.destination.url.endsWith('/fail')) {
				ev.intercept({
					handler: async () => {
						throw new Error('intercept failed');
					},
				});
			}
		});

		const slow = nav.navigate('/slow');
		await slow.committed;
		assert.ok(nav.transition);
		assert.equal(nav.transition.navigationType, 'push');
		releaseHandler();
		await slow.finished;
		assert.equal(nav.transition, null);
		assert.equal(successCount, 1);
		assert.equal(errorCount, 0);

		const fail = nav.navigate('/fail');
		await fail.committed;
		await assert.rejects(() => fail.finished, /intercept failed/);
		assert.equal(nav.transition, null);
		assert.equal(errorCount, 1);
	} finally {
		await cleanup();
	}
});
