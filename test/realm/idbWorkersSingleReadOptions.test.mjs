import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModule() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-idb-single-read-'));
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

test('mdnIndexedDbAndWorkers option dictionaries are read once', async () => {
	const { mod, cleanup } = await loadModule();
	try {
		// VirtualCookieStore.set: domain getter read once
		const store = new mod.VirtualCookieStore('https://example.com/');
		let domainReads = 0;
		const cookieOpts = {
			name: 'sid',
			value: 'abc',
			get domain() {
				domainReads += 1;
				return 'example.com';
			},
		};
		await store.set(cookieOpts);
		assert.equal(domainReads, 1);

		// VirtualPermissions constructor: initialStates getter read once
		let initialStatesReads = 0;
		const permsOpts = {
			get initialStates() {
				initialStatesReads += 1;
				return { notifications: 'granted' };
			},
		};
		const perms = new mod.VirtualPermissions('https://example.com', permsOpts);
		assert.equal(initialStatesReads, 1);
		const status = await perms.query({ name: 'notifications' });
		assert.equal(status.state, 'granted');

		// VirtualNavigationCurrentEntryChangeEvent: from getter read once
		let fromReads = 0;
		const fakeEntry = { url: 'https://example.com/a' };
		const eventInit = {
			navigationType: 'push',
			get from() {
				fromReads += 1;
				return fakeEntry;
			},
		};
		const evt = new mod.VirtualNavigationCurrentEntryChangeEvent(
			'currententrychange',
			eventInit,
		);
		assert.equal(fromReads, 1);
		assert.equal(evt.from, fakeEntry);

		// VirtualNavigateEvent.intercept: handler getter read once
		let handlerReads = 0;
		const handlerFn = () => {};
		const navEvent = new mod.VirtualNavigateEvent({
			navigationType: 'push',
			destination: {
				url: 'https://example.com/b',
				key: null,
				id: null,
				index: 1,
				sameDocument: true,
				getState: () => undefined,
			},
		});
		navEvent.intercept({
			get handler() {
				handlerReads += 1;
				return handlerFn;
			},
		});
		assert.equal(handlerReads, 1);
		assert.deepEqual(navEvent._getHandlers(), [handlerFn]);

		// VirtualWorker constructor: resolveBlobUrl and executor getters read once
		let resolveReads = 0;
		let executorReads = 0;
		const workerOpts = {
			get resolveBlobUrl() {
				resolveReads += 1;
				return () => new Blob(['self.postMessage(1);']);
			},
			get executor() {
				executorReads += 1;
				return () => {};
			},
		};
		const worker = new mod.VirtualWorker(
			'blob:https://example.com/11111111-1111-1111-1111-111111111111',
			workerOpts,
			'https://example.com',
		);
		assert.equal(resolveReads, 1);
		assert.equal(executorReads, 1);
		worker.terminate();
	} finally {
		await cleanup();
	}
});
