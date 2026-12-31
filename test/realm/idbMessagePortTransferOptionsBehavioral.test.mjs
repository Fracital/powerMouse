import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w567-beh-'));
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

test('createVirtualMessageChannel supports array and options transfer, queueing until onmessage, and close()', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const { port1, port2 } = mod.createVirtualMessageChannel();
		const extra = mod.createVirtualMessageChannel();

		const payload = { a: 1 };
		// Queue message before port2 is started, using { transfer } options bag.
		port1.postMessage(payload, { transfer: [extra.port1, {}, 'skip'] });
		payload.a = 999;

		// Queue second message using array transfer form.
		port1.postMessage({ b: 2 }, [extra.port2]);

		await new Promise((r) => setTimeout(r, 15));

		const received = [];
		port2.onmessage = (ev) => {
			assert.equal(Object.isFrozen(ev.ports), true);
			received.push({ data: ev.data, ports: ev.ports });
		};

		assert.equal(received.length, 2);
		assert.deepEqual(received[0].data, { a: 1 });
		assert.deepEqual(received[0].ports, [extra.port1]);
		assert.deepEqual(received[1].data, { b: 2 });
		assert.deepEqual(received[1].ports, [extra.port2]);

		// close() suppresses further deliveries.
		port1.close();
		port1.postMessage({ c: 3 });
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(received.length, 2);
	} finally {
		await cleanup();
	}
});
