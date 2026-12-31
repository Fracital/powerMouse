import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w500-beh-'));
	const out = path.join(dir, 'sc.mjs');
	await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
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

test('VirtualMessageChannel queues before start, clones payloads, transfers ports, and closes cleanly', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ch = new mod.VirtualMessageChannel();
		const extra = new mod.VirtualMessageChannel();

		const payload = { seq: 1 };
		const transferList = [extra.port1];
		ch.port1.postMessage(payload, transferList);
		payload.seq = 999;
		transferList.length = 0;
		ch.port1.postMessage({ seq: 2 });

		const received = [];
		ch.port2.onmessage = (ev) => {
			received.push({ data: ev.data, portCount: ev.ports.length });
		};
		await Promise.resolve();
		assert.deepEqual(received, [
			{ data: { seq: 1 }, portCount: 1 },
			{ data: { seq: 2 }, portCount: 0 },
		]);

		let errorSeen = false;
		ch.port2.onmessageerror = () => {
			errorSeen = true;
		};
		ch.port2._receive(
			new mod.VirtualMessageEvent('messageerror', { data: null }),
		);
		await Promise.resolve();
		assert.equal(errorSeen, true);

		ch.port1.close();
		ch.port1.close();
		ch.port1.postMessage({ seq: 3 });
		ch.port2.postMessage({ seq: 4 });
		await Promise.resolve();
		assert.equal(received.length, 2);
	} finally {
		await cleanup();
	}
});
