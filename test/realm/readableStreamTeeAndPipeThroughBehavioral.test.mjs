import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w507-beh-'));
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

test('VirtualReadableStream tee splits chunks independently and pipeThrough transforms stream', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const src = new mod.VirtualReadableStream({
			start(controller) {
				controller.enqueue(1);
				controller.enqueue(2);
				controller.enqueue(3);
				controller.close();
			},
		});

		const [b1, b2] = src.tee();
		assert.equal(src.locked, true);

		const r1 = b1.getReader();
		const r2 = b2.getReader();
		const out1 = [];
		const out2 = [];
		for (;;) {
			const res = await r1.read();
			if (res.done) break;
			out1.push(res.value);
		}
		for (;;) {
			const res = await r2.read();
			if (res.done) break;
			out2.push(res.value);
		}
		assert.deepEqual(out1, [1, 2, 3]);
		assert.deepEqual(out2, [1, 2, 3]);

		const src2 = new mod.VirtualReadableStream({
			start(controller) {
				controller.enqueue('a');
				controller.enqueue('b');
				controller.close();
			},
		});
		const upper = new mod.VirtualTransformStream({
			transform(chunk, controller) {
				controller.enqueue(chunk.toUpperCase());
			},
		});
		const piped = src2.pipeThrough(upper);
		const pr = piped.getReader();
		const pout = [];
		for (;;) {
			const res = await pr.read();
			if (res.done) break;
			pout.push(res.value);
		}
		assert.deepEqual(pout, ['A', 'B']);
	} finally {
		await cleanup();
	}
});
