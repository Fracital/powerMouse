import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w569-beh-'));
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

test('VirtualCookieStore enforces origin/name guards, path boundaries, and frozen change events', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const store = new mod.VirtualCookieStore('https://app.example/app/home');

		await assert.rejects(() => store.set('', 'v'), TypeError);
		await assert.rejects(
			() => store.get({ url: 'https://other.example/' }),
			TypeError,
		);
		assert.equal(await store.get('missing'), null);

		const events = [];
		store.onchange = (ev) => {
			assert.equal(Object.isFrozen(ev.changed), true);
			assert.equal(Object.isFrozen(ev.deleted), true);
			events.push({
				changed: ev.changed.map((c) => [c.name, c.value, c.path]),
				deleted: ev.deleted.map((c) => [c.name, c.value, c.path]),
			});
		};

		await store.set({ name: 'tok', value: '1', path: '/app' });
		assert.equal((await store.get('tok')).value, '1');
		assert.equal(
			(await store.get({ name: 'tok', url: '/app/sub' })).value,
			'1',
		);
		// /app must not match /app2.
		assert.equal(await store.get({ name: 'tok', url: '/app2' }), null);

		await store.delete({ name: 'tok', path: '/app' });
		assert.equal(await store.get('tok'), null);

		assert.equal(events.length, 2);
		assert.deepEqual(events[0].changed, [['tok', '1', '/app']]);
		assert.deepEqual(events[0].deleted, []);
		assert.deepEqual(events[1].changed, []);
		assert.deepEqual(events[1].deleted[0][0], 'tok');
	} finally {
		await cleanup();
	}
});
