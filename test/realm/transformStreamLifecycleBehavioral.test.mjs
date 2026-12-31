import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w402-beh-'));
	const out = path.join(dir, 'streams.mjs');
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

test('VirtualTransformStream supports identity mode, transform, and flush', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const id = new mod.VirtualTransformStream();
		const idWriter = id.writable.getWriter();
		const idReader = id.readable.getReader();
		const idRead = (async () => {
			const out = [];
			for (;;) {
				const r = await idReader.read();
				if (r.done) break;
				out.push(r.value);
			}
			return out;
		})();
		await idWriter.write('a');
		await idWriter.write('b');
		await idWriter.close();
		assert.deepEqual(await idRead, ['a', 'b']);

		const ts = new mod.VirtualTransformStream({
			start(controller) {
				controller.enqueue('HEAD');
			},
			transform(chunk, controller) {
				controller.enqueue(String(chunk).toUpperCase());
			},
			flush(controller) {
				controller.enqueue('TAIL');
			},
		});
		const w = ts.writable.getWriter();
		const r = ts.readable.getReader();
		const readAll = (async () => {
			const out = [];
			for (;;) {
				const res = await r.read();
				if (res.done) break;
				out.push(res.value);
			}
			return out;
		})();
		await w.write('x');
		await w.write('y');
		await w.close();
		assert.deepEqual(await readAll, ['HEAD', 'X', 'Y', 'TAIL']);
	} finally {
		await cleanup();
	}
});

test('VirtualTransformStream propagates transform, flush, start, abort, and cancel errors', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const boomTransform = new mod.VirtualTransformStream({
			transform() {
				throw new Error('transform-boom');
			},
		});
		const tw = boomTransform.writable.getWriter();
		const tr = boomTransform.readable.getReader();
		await Promise.all([
			assert.rejects(() => tw.write(1), /transform-boom/),
			assert.rejects(() => tr.read(), /transform-boom/),
		]);

		const boomFlush = new mod.VirtualTransformStream({
			flush() {
				throw new Error('flush-boom');
			},
		});
		const fw = boomFlush.writable.getWriter();
		const fr = boomFlush.readable.getReader();
		await Promise.all([
			assert.rejects(() => fw.close(), /flush-boom/),
			assert.rejects(() => fr.read(), /flush-boom/),
		]);

		const boomStart = new mod.VirtualTransformStream({
			start() {
				throw new Error('start-boom');
			},
		});
		await Promise.all([
			assert.rejects(() => boomStart.readable.getReader().read(), /start-boom/),
			assert.rejects(
				() => boomStart.writable.getWriter().write(1),
				/start-boom/,
			),
		]);

		const abortTs = new mod.VirtualTransformStream();
		const abReader = abortTs.readable.getReader();
		await Promise.all([
			abortTs.writable.getWriter().abort(new Error('abort-why')),
			assert.rejects(() => abReader.read(), /abort-why/),
		]);

		const cancelTs = new mod.VirtualTransformStream();
		const cw = cancelTs.writable.getWriter();
		await cancelTs.readable.getReader().cancel(new Error('cancel-why'));
		await assert.rejects(() => cw.write(1), /cancel-why/);
	} finally {
		await cleanup();
	}
});
