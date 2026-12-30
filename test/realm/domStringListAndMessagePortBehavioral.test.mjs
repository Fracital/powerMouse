import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w345-beh-'));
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

test('VirtualDOMStringList sorts, indexes, bounds-checks, and iterates', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const list = new idb.VirtualDOMStringList(['zeta', 'alpha', 'mid']);
		assert.equal(list.length, 3);
		assert.equal(list.item(0), 'alpha');
		assert.equal(list.item(1), 'mid');
		assert.equal(list.item(2), 'zeta');
		assert.equal(list.item(-1), null);
		assert.equal(list.item(3), null);
		assert.equal(list.contains('mid'), true);
		assert.equal(list.contains('nope'), false);
		assert.deepEqual(Array.from(list), ['alpha', 'mid', 'zeta']);
	} finally {
		await cleanup();
	}
});

test('VirtualMessagePort queues until start(), transfers ports, and stops on close()', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const { port1, port2 } = idb.createVirtualMessageChannel();
		const { port1: extra1 } = idb.createVirtualMessageChannel();

		// send before port2 is started -> queued
		port1.postMessage({ seq: 1 });
		port1.postMessage({ seq: 2 }, { transfer: [extra1] });
		await new Promise((r) => setTimeout(r, 20));

		const received = [];
		port2.addEventListener('message', (ev) => {
			received.push({ data: ev.data, portsLen: ev.ports.length });
		});
		assert.equal(received.length, 0);

		port2.start();
		assert.deepEqual(received, [
			{ data: { seq: 1 }, portsLen: 0 },
			{ data: { seq: 2 }, portsLen: 1 },
		]);

		// close inside first queued message stops delivering second message
		const { port1: p1, port2: p2 } = idb.createVirtualMessageChannel();
		p1.postMessage('first');
		p1.postMessage('second');
		await new Promise((r) => setTimeout(r, 20));

		const afterClose = [];
		p2.onmessage = (ev) => {
			afterClose.push(ev.data);
			p2.close();
		};
		assert.deepEqual(afterClose, ['first']);

		// postMessage after close is a safe no-op
		p1.close();
		p1.postMessage('ignored');
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(afterClose, ['first']);
	} finally {
		await cleanup();
	}
});
