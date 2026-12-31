import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w457-beh-'));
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

test('VirtualNavigationHistoryEntry clones state, updates index, and disposes', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(() => new mod.VirtualNavigationHistoryEntry(null), TypeError);

		const initial = { step: 1, nested: { ok: true } };
		const entry = new mod.VirtualNavigationHistoryEntry({
			id: 'id-1',
			key: 'key-1',
			url: 'https://app.example/a',
			index: 0,
			sameDocument: true,
			state: initial,
		});
		initial.nested.ok = false;
		assert.deepEqual(entry.getState(), { step: 1, nested: { ok: true } });

		const readState = entry.getState();
		readState.step = 99;
		assert.equal(entry.getState().step, 1);

		const next = { step: 2 };
		entry._setState(next);
		next.step = 50;
		assert.deepEqual(entry.getState(), { step: 2 });

		entry._setIndex(3);
		assert.equal(entry.index, 3);

		let disposed = 0;
		entry.addEventListener('dispose', () => {
			disposed += 1;
		});
		entry._dispose();
		assert.equal(entry.index, -1);
		assert.equal(disposed, 1);
	} finally {
		await cleanup();
	}
});

test('VirtualNavigationCurrentEntryChangeEvent and VirtualNavigateEvent guards and intercept', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const from = new mod.VirtualNavigationHistoryEntry({
			id: 'id-f',
			key: 'key-f',
			url: 'https://app.example/from',
			index: 0,
			sameDocument: true,
			state: null,
		});

		assert.throws(
			() =>
				new mod.VirtualNavigationCurrentEntryChangeEvent('currententrychange', {
					navigationType: 'push',
				}),
			TypeError,
		);

		const changeEv = new mod.VirtualNavigationCurrentEntryChangeEvent(
			'currententrychange',
			{ navigationType: 'push', from },
		);
		assert.equal(changeEv.type, 'currententrychange');
		assert.equal(changeEv.navigationType, 'push');
		assert.equal(changeEv.from, from);

		assert.throws(() => new mod.VirtualNavigateEvent(null), TypeError);

		const destination = {
			url: 'https://app.example/to',
			key: null,
			id: null,
			index: -1,
			sameDocument: true,
			getState: () => null,
		};
		const ev = new mod.VirtualNavigateEvent({
			navigationType: 'push',
			destination,
			info: { src: 'test' },
		});
		assert.equal(ev.type, 'navigate');
		assert.equal(ev.cancelable, true);
		assert.equal(ev.canIntercept, true);
		assert.equal(ev.userInitiated, false);
		assert.equal(ev.hashChange, false);

		const h1 = () => {};
		ev.intercept({ handler: h1 });
		ev.intercept({});
		assert.deepEqual(ev._getHandlers(), [h1]);

		const locked = new mod.VirtualNavigateEvent({
			navigationType: 'replace',
			destination,
			canIntercept: false,
			hashChange: true,
		});
		assert.equal(locked.hashChange, true);
		assert.throws(
			() => locked.intercept({ handler: h1 }),
			(err) => err && err.name === 'SecurityError',
		);
	} finally {
		await cleanup();
	}
});
