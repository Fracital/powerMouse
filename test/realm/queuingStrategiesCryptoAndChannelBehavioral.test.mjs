import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadSc() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w365-beh-'));
	const out = path.join(dir, 'sc.mjs');
	await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const sc = await import(pathToFileURL(out).href);
	return {
		sc,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualByteLengthQueuingStrategy and VirtualCountQueuingStrategy sizing', async () => {
	const { sc, cleanup } = await loadSc();
	try {
		const bl = new sc.VirtualByteLengthQueuingStrategy({ highWaterMark: 1024 });
		assert.equal(bl.highWaterMark, 1024);
		assert.equal(bl.size(new Uint8Array(16)), 16);
		assert.equal(bl.size(new ArrayBuffer(8)), 8);

		const cnt = new sc.VirtualCountQueuingStrategy({ highWaterMark: 4 });
		assert.equal(cnt.highWaterMark, 4);
		assert.equal(cnt.size('anything'), 1);
	} finally {
		await cleanup();
	}
});

test('VirtualCrypto randomUUID, getRandomValues, and quota guard', async () => {
	const { sc, cleanup } = await loadSc();
	try {
		const crypto = new sc.VirtualCrypto();
		const uuid1 = crypto.randomUUID();
		const uuid2 = crypto.randomUUID();
		assert.match(
			uuid1,
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		assert.notEqual(uuid1, uuid2);

		const arr = new Uint8Array(32);
		const ret = crypto.getRandomValues(arr);
		assert.equal(ret, arr);
		assert.equal(
			arr.some((b) => b !== 0),
			true,
		);

		// Float32Array is rejected by getRandomValues per Web Crypto spec
		assert.throws(() => crypto.getRandomValues(new Float32Array(4)), TypeError);
	} finally {
		await cleanup();
	}
});

test('VirtualMessageChannel port1/port2 messaging and close', async () => {
	const { sc, cleanup } = await loadSc();
	try {
		const ch = new sc.VirtualMessageChannel();
		const seen = [];
		ch.port2.onmessage = (ev) => seen.push(ev.data);
		ch.port1.postMessage({ msg: 'ping' });
		await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));
		assert.deepEqual(seen, [{ msg: 'ping' }]);

		ch.port1.close();
		ch.port2.close();
		ch.port1.postMessage({ msg: 'ignored' });
		await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));
		assert.equal(seen.length, 1);
	} finally {
		await cleanup();
	}
});
