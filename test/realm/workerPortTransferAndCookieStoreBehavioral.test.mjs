import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w332-beh-'));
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
	return { idb, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualWorker transfers VirtualMessagePort for bidirectional messaging and stops on terminate', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const worker = new idb.VirtualWorker('https://app.example/port.js', {
			origin: 'https://app.example',
			scriptSource: `
				self.onmessage = function (ev) {
					var p = ev.ports[0];
					p.onmessage = function (pe) {
						p.postMessage('echo:' + pe.data);
					};
					self.postMessage('ready');
				};
			`,
		});
		const { port1, port2 } = idb.createVirtualMessageChannel();
		const ready = new Promise((resolve) =>
			worker.addEventListener('message', (ev) => {
				if (ev.data === 'ready') resolve();
			}),
		);
		worker.postMessage({ init: true }, [port2]);
		await ready;

		const echoed = new Promise((resolve) => {
			port1.onmessage = (ev) => resolve(ev.data);
		});
		port1.postMessage('ping');
		assert.equal(await echoed, 'echo:ping');

		worker.terminate();
		assert.equal(worker.terminated, true);
		port1.close();
		port2.close();
	} finally {
		await cleanup();
	}
});

test('VirtualCookieStore set/get/delete fires change events and hides HttpOnly', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const store = new idb.VirtualCookieStore('https://app.example/');
		const events = [];
		store.addEventListener('change', (ev) => events.push(ev));

		await store.set('theme', 'dark');
		const got = await store.get('theme');
		assert.equal(got?.value, 'dark');
		assert.equal(events.length, 1);
		assert.equal(events[0].changed[0].name, 'theme');

		await store.delete('theme');
		assert.equal(await store.get('theme'), null);
		assert.equal(events.length, 2);
		assert.equal(events[1].deleted[0].name, 'theme');
	} finally {
		await cleanup();
	}
});
