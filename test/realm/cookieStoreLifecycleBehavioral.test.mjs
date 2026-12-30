import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w356-beh-'));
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

test('VirtualCookieStore set/get/getAll/delete, origin guard, and change events', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const store = new idb.VirtualCookieStore('https://cs.example/app/page');
		const events = [];
		store.addEventListener('change', (ev) => {
			events.push({
				changed: ev.changed.map((c) => [c.name, c.value]),
				deleted: ev.deleted.map((c) => [c.name, c.path]),
			});
		});

		await assert.rejects(() => store.set('', 'val'), TypeError);
		await assert.rejects(
			() => store.getAll({ url: 'https://other.example/' }),
			TypeError,
		);

		await store.set('session', 'abc');
		await store.set({
			name: 'scoped',
			value: 'xyz',
			path: '/app',
			sameSite: 'strict',
		});

		assert.equal((await store.get('session')).value, 'abc');
		assert.equal(await store.get('missing'), null);
		assert.equal((await store.getAll()).length, 2);
		assert.equal(
			(await store.getAll({ url: 'https://cs.example/other' })).length,
			1,
		);

		await store.delete('session');
		assert.equal(await store.get('session'), null);
		assert.equal((await store.getAll()).length, 1);

		assert.deepEqual(events, [
			{ changed: [['session', 'abc']], deleted: [] },
			{ changed: [['scoped', 'xyz']], deleted: [] },
			{ changed: [], deleted: [['session', '/']] },
		]);
	} finally {
		await cleanup();
	}
});
