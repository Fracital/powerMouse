import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w592-beh-'));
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

test('VirtualMessageChannel queues until onmessage/start, clones data, and disentangles on close', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ch = new mod.VirtualMessageChannel();
		const extra = new mod.VirtualMessageChannel();

		const payload = { seq: 1, nested: { ok: true } };
		const ports = [extra.port1];
		ch.port1.postMessage(payload, ports);
		ch.port1.postMessage({ seq: 2 });
		payload.nested.ok = false;
		ports.length = 0;

		const received = [];
		// assigning non-function clears handler safely
		ch.port2.onmessage = 'not-a-fn';
		assert.equal(ch.port2.onmessage, null);

		// assigning onmessage implicitly calls start() and flushes FIFO queue
		ch.port2.onmessage = (ev) => {
			received.push([ev.data, ev.ports.length]);
		};
		await new Promise((r) => queueMicrotask(r));
		assert.deepEqual(received, [
			[{ seq: 1, nested: { ok: true } }, 1],
			[{ seq: 2 }, 0],
		]);

		// close() prevents pending microtask delivery and disentangles peer
		ch.port1.postMessage({ seq: 3 });
		ch.port2.close();
		ch.port2.close();
		ch.port1.postMessage({ seq: 4 });
		ch.port2.postMessage({ seq: 5 });
		await new Promise((r) => queueMicrotask(r));
		assert.equal(received.length, 2);
	} finally {
		await cleanup();
	}
});
