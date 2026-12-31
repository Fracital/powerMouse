import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w502-beh-'));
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

test('VirtualTransformStream supports identity passthrough and start/transform/flush', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const id = new mod.VirtualTransformStream();
		const w = id.writable.getWriter();
		const r = id.readable.getReader();
		await w.write('a');
		await w.write('b');
		await w.close();
		assert.deepEqual(await r.read(), { value: 'a', done: false });
		assert.deepEqual(await r.read(), { value: 'b', done: false });
		assert.deepEqual(await r.read(), { value: undefined, done: true });

		const custom = new mod.VirtualTransformStream({
			start(controller) {
				controller.enqueue('head');
			},
			transform(chunk, controller) {
				controller.enqueue(chunk.toUpperCase());
			},
			flush(controller) {
				controller.enqueue('tail');
			},
		});
		const cw = custom.writable.getWriter();
		const cr = custom.readable.getReader();
		await cw.write('mid');
		await cw.close();
		const out = [];
		for (;;) {
			const res = await cr.read();
			if (res.done) break;
			out.push(res.value);
		}
		assert.deepEqual(out, ['head', 'MID', 'tail']);
	} finally {
		await cleanup();
	}
});

test('VirtualTransformStream propagates transform, flush, and abort errors to readable side', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const boom = new Error('transform-boom');
		const badTransform = new mod.VirtualTransformStream({
			transform() {
				throw boom;
			},
		});
		const tw = badTransform.writable.getWriter();
		const tr = badTransform.readable.getReader();
		await assert.rejects(
			() => tw.write('x'),
			(e) => e === boom,
		);
		await assert.rejects(
			() => tr.read(),
			(e) => e === boom,
		);

		const flushErr = new Error('flush-boom');
		const badFlush = new mod.VirtualTransformStream({
			flush() {
				throw flushErr;
			},
		});
		const fw = badFlush.writable.getWriter();
		const fr = badFlush.readable.getReader();
		await assert.rejects(
			() => fw.close(),
			(e) => e === flushErr,
		);
		await assert.rejects(
			() => fr.read(),
			(e) => e === flushErr,
		);

		const abortErr = new Error('abort-boom');
		const aborted = new mod.VirtualTransformStream();
		const ar = aborted.readable.getReader();
		await aborted.writable.abort(abortErr);
		await assert.rejects(
			() => ar.read(),
			(e) => e === abortErr,
		);
	} finally {
		await cleanup();
	}
});
