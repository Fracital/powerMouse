import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModule() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-cs-sw-single-read-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualCookieStore.getAll reads opts.name once', async () => {
	const { mod, cleanup } = await loadModule();
	try {
		const store = new mod.VirtualCookieStore('https://example.com/');
		await store.set('session', '123');
		let nameReads = 0;
		const items = await store.getAll({
			get name() {
				nameReads += 1;
				return 'session';
			},
		});
		assert.equal(nameReads, 1);
		assert.equal(items.length, 1);
		assert.equal(items[0].value, '123');
	} finally {
		await cleanup();
	}
});

test('VirtualSharedWorker reads resolveBlobUrl and executor once', async () => {
	const { mod, cleanup } = await loadModule();
	try {
		let resolveReads = 0;
		let executorReads = 0;
		const sw = new mod.VirtualSharedWorker(
			'blob:https://example.com/22222222-2222-2222-2222-222222222222',
			{
				get resolveBlobUrl() {
					resolveReads += 1;
					return () => new Blob(['onconnect = () => {};']);
				},
				get executor() {
					executorReads += 1;
					return () => {};
				},
			},
			'https://example.com',
		);
		assert.equal(resolveReads, 1);
		assert.equal(executorReads, 1);
		sw.port.close();
	} finally {
		await cleanup();
	}
});

test('VirtualWorker reads scriptSource/realmOptions/fetchFn/navigatorSnapshot once', async () => {
	const { mod, cleanup } = await loadModule();
	try {
		let sourceReads = 0;
		let realmOptsReads = 0;
		let fetchReads = 0;
		let navReads = 0;
		const worker = new mod.VirtualWorker('https://example.com/w.js', {
			origin: 'https://example.com',
			get scriptSource() {
				sourceReads += 1;
				return 'self.postMessage("ok");';
			},
			get realmOptions() {
				realmOptsReads += 1;
				return {};
			},
			get fetchFn() {
				fetchReads += 1;
				return async () => new Response('');
			},
			get navigatorSnapshot() {
				navReads += 1;
				return { userAgent: 'test' };
			},
		});
		await new Promise((resolve) => {
			worker.addEventListener('message', () => resolve());
		});
		assert.equal(sourceReads, 1);
		assert.equal(realmOptsReads, 1);
		assert.equal(fetchReads, 1);
		assert.equal(navReads, 1);
		worker.terminate();
	} finally {
		await cleanup();
	}
});
